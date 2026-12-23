// in-list.test.ts — a long IN list is one bound JSON array, and answers what the bound list did.
//
// `IN (?, …, ?)` is a new statement for every length, and past 65,535 values
// Bun answers *expected 34464 values* (`FJS-620` M5). Past four values a list
// binds as one JSON array instead. The two forms disagree unless the subquery
// casts, because a json_each value takes no column affinity: `"name" IN (1)`
// matched the text `'1'` and the uncast JSON form missed it. So the oracle here
// is SQLite's own bound list, written out by hand, column type by column type —
// never `inList`'s short form, which is the code under test.

import { describe, test, expect } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createClient } from '../src/index.js'
import { inList } from '../src/core/query.js'
import { matchesQuery } from '@frontierjs/toolbelt/match'

// Six values, so every list here takes the JSON form.
const LISTS: unknown[][] = [
  [1, 2, 3, 4, 10, 99],
  ['1', '2', 'a', '10', 'x y', ''],
  [1, 'a', 2.5, '10', 0.1, 77],
  [true, false, 5, 6, 7, 8],
  [null, 1, 'a', 3, 4, 5],
  [0.30000000000000004, 1 / 3, 1e20, 2.5, 0.1, 9007199254740991],
  ['01', '1.0', '0.30000000000000004', 'a', 'b', 'c'],
]

describe('inList answers what the bound list answers', () => {
  const db = new Database(':memory:')
  db.run('CREATE TABLE t (id INTEGER PRIMARY KEY, i INTEGER, s TEXT, r REAL, a ANY) STRICT')
  db.run('CREATE INDEX t_i ON t(i)')
  db.run('CREATE INDEX t_s ON t(s)')
  const rows = [
    [1, 1, '1', 1, 1], [2, 2, 'a', 2.5, 'a'], [3, null, null, null, null], [4, 10, '10', 0.1, '1'],
    [5, 9007199254740991, 'x y', 1e20, 1.5], [6, 3, '0.30000000000000004', 0.30000000000000004, 0.30000000000000004],
    [7, 4, '01', 1 / 3, 1 / 3], [8, 5, '', 2.5, ''],
  ]
  for (const r of rows) db.query('INSERT INTO t VALUES (?, ?, ?, ?, ?)').run(...(r as any[]))
  const ids = (sql: string, params: unknown[]) => db.query(sql).all(...(params as any[])).map((r: any) => r.id).join()

  // `a` is ANY: no affinity, so the cast would turn 1 into '1' there.
  for (const [col, affinity] of [['id', true], ['i', true], ['s', true], ['r', true], ['a', false]] as const) {
    for (const not of [false, true]) {
      test(`${col} ${not ? 'NOT IN' : 'IN'}`, () => {
        for (const list of LISTS) {
          const bound = ids(`SELECT id FROM t WHERE ${col} ${not ? 'NOT IN' : 'IN'} (${list.map(() => '?').join(', ')}) ORDER BY id`, list)
          const params: unknown[] = []
          const sql = inList(col, list, params, { not, affinity })
          expect(sql).toContain('json_each')
          expect([JSON.stringify(list), ids(`SELECT id FROM t WHERE ${sql} ORDER BY id`, params)])
            .toEqual([JSON.stringify(list), bound])
        }
      })
    }
  }

  test('a big integer travels as its digits', () => {
    db.run('INSERT INTO t (id, i) VALUES (9, 9007199254740993)')
    const params: unknown[] = []
    const list = [9007199254740993n, 1n, 2n, 3n, 4n]
    const sql = inList('i', list, params)
    const bound = ids('SELECT id FROM t WHERE i IN (?, ?, ?, ?, ?) ORDER BY id', list)
    expect(bound).toContain('9')
    expect(ids(`SELECT id FROM t WHERE ${sql} ORDER BY id`, params)).toBe(bound)
  })

  test('the index still answers the lookup', () => {
    const params: unknown[] = []
    const plan = db.query(`EXPLAIN QUERY PLAN SELECT * FROM t WHERE ${inList('s', ['a', 'b', 'c', 'd', 'e'], params)}`)
      .all(...(params as any[])).map((r: any) => r.detail).join(' | ')
    expect(plan).toContain('USING INDEX t_s')
  })

  test('a value JSON cannot carry exactly keeps the bound list', () => {
    for (const odd of [new Uint8Array([1]), NaN, Infinity, new Date(0), '\ud800']) {
      const params: unknown[] = []
      expect(inList('s', ['a', 'b', 'c', 'd', odd], params)).toBe('s IN (?, ?, ?, ?, ?)')
      expect(params).toHaveLength(5)
    }
  })
})

describe('through the client', () => {
  async function client() {
    const db: any = await createClient({ db: ':memory:', schema: `
      model Author { id Int @id  name String  posts Post[]  deletedAt DateTime?  @@softDelete(cascade) }
      model Post {
        id       Int      @id
        title    String
        authorId Int
        author   Author   @relation(fields: [authorId], references: [id], onDelete: Cascade)
        tags     String[]
        deletedAt DateTime?
        @@softDelete
      }
    ` })
    const sys = db.asSystem()
    await sys.author.createMany({ data: Array.from({ length: 30 }, (_, i) => ({ id: i + 1, name: String(i % 7) })) })
    await sys.post.createMany({ data: Array.from({ length: 90 }, (_, i) => ({
      id: i + 1, title: `p${i}`, authorId: (i % 30) + 1, tags: [`t${i % 5}`],
    })) })
    return { db, sys }
  }

  test('a long `in` on a String field given numbers answers what each equality answers', async () => {
    const { db, sys } = await client()
    const list = [0, 1, 2, 3, 4, 5]
    const union = new Set<number>()
    for (const v of list) for (const r of await sys.author.findMany({ where: { name: String(v) } })) union.add(r.id)
    const got = (await sys.author.findMany({ where: { name: { in: list } } })).map((r: any) => r.id)
    expect(new Set(got)).toEqual(union)
    const not = (await sys.author.findMany({ where: { name: { notIn: list } } })).map((r: any) => r.id)
    expect(new Set([...got, ...not]).size).toBe(30)
    expect(not.some((id: number) => union.has(id))).toBe(false)
    db.$close()
  })

  test('every list length past four is one statement, and 100,000 values answer', async () => {
    const { db, sys } = await client()
    const seen = new Set<string>()
    db.$tapQuery((q: any) => { if (q?.sql?.includes('json_each')) seen.add(q.sql) })
    for (let n = 5; n <= 64; n++) await sys.author.findMany({ where: { id: { in: Array.from({ length: n }, (_, i) => i + 1) } } })
    expect(seen.size).toBe(1)
    const many = Array.from({ length: 100_000 }, (_, i) => i + 1)
    expect(await sys.author.count({ where: { id: { in: many } } })).toBe(30)
    expect(await sys.post.count({ where: { tags: { hasNone: ['t0', 't1', 't2', 't3', 't4', 'zz'] } } })).toBe(0)
    db.$close()
  })

  test('an include and a cascade over thirty parents reach every child', async () => {
    const { db, sys } = await client()
    const authors = await sys.author.findMany({ include: { posts: true, _count: { select: { posts: true } } } })
    expect(authors.every((a: any) => a.posts.length === 3 && a._count.posts === 3)).toBe(true)
    const posts = await sys.post.findMany({ include: { author: true } })
    expect(posts.every((p: any) => p.author?.id === p.authorId)).toBe(true)

    await sys.author.removeMany({ where: {} })
    expect(await sys.post.count()).toBe(0)
    expect(await sys.post.count({ withDeleted: true } as any)).toBe(90)
    db.$close()
  })
})

// `IN (NULL)` is never true and `NOT IN` drops every NULL row, so a null member
// read as SQL matched nothing under `in` and only the nulls under `notIn` —
// while the JSONL driver and the live-list matcher read it as *is null*.
// Expected ids are written by hand (`FJS-597`), and every store is asked:
// a column, a key inside a typed Json column, a jsonl file and the matcher
// (`FJS-3580`).
describe('a null member is the IS NULL test', () => {
  const CASES: [string, unknown, string][] = [
    ['in [null]',                  { in: [null] },                          '3'],
    ["in [null, '']",              { in: [null, ''] },                      '3,4'],
    ["in [null, 'a']",             { in: [null, 'a'] },                     '1,3'],
    ["in [null, ''] past four",    { in: [null, '', 'x', 'y', 'z', 'w'] },  '3,4'],
    ['bare [null]',                [null],                                  '3'],
    ["bare [null, 'b']",           [null, 'b'],                             '2,3'],
    ['notIn [null]',               { notIn: [null] },                       '1,2,4'],
    ["notIn [null, '']",           { notIn: [null, ''] },                   '1,2'],
    ["notIn [null, ''] past four", { notIn: [null, '', 'x', 'y', 'z', 'w'] }, '1,2'],
    ["notIn ['a']",                { notIn: ['a'] },                        '2,3,4'],
    // Not this value keeps the null row in every spelling (`FJS-3582`).
    ["not 'a'",                    { not: 'a' },                            '2,3,4'],
    ["not ''",                     { not: '' },                             '1,2,3'],
    ["not ['a']",                  { not: ['a'] },                          '2,3,4'],
    ['not null',                   { not: null },                           '1,2,4'],
  ]
  const BODIES = ['a', 'b', null, '']
  const ids = (rows: any[]) => rows.map((r: any) => r.n).sort().join()

  for (const [name, where, want] of CASES) {
    test(name, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'lite-null-member-'))
      const db: any = await createClient({ schema: `
        database main { path ":memory:" }
        database logs { path "${join(dir, 'logs')}"  driver jsonl }
        type Box { body String? }
        model Note { n Int @id  body String?  box Json @type(Box) }
        model Line { n Int  body String?  @@db(logs) }
      ` })
      const sys = db.asSystem()
      const rows = BODIES.map((body, i) => ({ n: i + 1, body }))
      await sys.note.createMany({ data: rows.map(r => ({ ...r, box: { body: r.body } })) })
      for (const r of rows) await sys.line.create({ data: r })

      const got = {
        column: ids(await sys.note.findMany({ where: { body: where } })),
        typed:  ids(await sys.note.findMany({ where: { box: { body: where } } })),
        jsonl:  ids(await sys.line.findMany({ where: { body: where } })),
        live:   ids(rows.filter(r => matchesQuery({}, r, { body: where }))),
      }
      expect(got).toEqual({ column: want, typed: want, jsonl: want, live: want })
      db.$close()
      rmSync(dir, { recursive: true, force: true })
    })
  }
})

// An operator over an empty list that excludes nothing is TRUE, not absent. As
// the only clause it reads the same either way; dropped from an OR it took its
// branch with it, and dropped from a NOT it left the query with no WHERE, so
// `deleteMany` reached every row (`FJS-4813`).
describe('an empty list that excludes nothing is true wherever it sits', () => {
  const ROWS = [
    { n: 1, body: 'a',  tags: ['x'] },
    { n: 2, body: 'b',  tags: [] },
    { n: 3, body: null, tags: ['y'] },
  ]
  const ids = (rows: any[]) => rows.map((r: any) => r.n).sort().join()

  async function stores() {
    const dir = mkdtempSync(join(tmpdir(), 'lite-empty-list-'))
    const db: any = await createClient({ schema: `
      database main { path ":memory:" }
      database logs { path "${join(dir, 'logs')}"  driver jsonl }
      type Box { body String? }
      model Note { n Int @id  body String?  tags String[]  box Json @type(Box) }
      model Line { n Int  body String?  @@db(logs) }
    ` })
    const sys = db.asSystem()
    await sys.note.createMany({ data: ROWS.map(r => ({ ...r, box: { body: r.body } })) })
    for (const { n, body } of ROWS) await sys.line.create({ data: { n, body } })
    return { sys, close: () => { db.$close(); rmSync(dir, { recursive: true, force: true }) } }
  }

  const wheres = (leaf: unknown) => ({
    alone:  leaf,
    or:     { OR: [leaf, { n: 1 }] },
    // A scalar beside the OR is written into each branch, by its own code path.
    beside: { n: 2, OR: [leaf, { n: 1 }] },
    not:    { NOT: leaf },
  })
  const WANT = { alone: '1,2,3', or: '1,2,3', beside: '2', not: '' }

  const LEAVES: [string, unknown][] = [
    ['notIn on a column',        { body: { notIn: [] } }],
    ['not on a column',          { body: { not: [] } }],
    ['notIn on a typed path',    { box: { body: { notIn: [] } } }],
    ['not on a typed path',      { box: { body: { not: [] } } }],
    ['notIn on an array',        { tags: { notIn: [] } }],
    ['hasEvery on an array',     { tags: { hasEvery: [] } }],
    ['hasNone on an array',      { tags: { hasNone: [] } }],
  ]
  for (const [name, leaf] of LEAVES) {
    test(name, async () => {
      const { sys, close } = await stores()
      const got: Record<string, string> = {}
      for (const [at, where] of Object.entries(wheres(leaf))) got[at] = ids(await sys.note.findMany({ where }))
      expect(got).toEqual(WANT)
      close()
    })
  }

  test('a jsonl file and the live-list matcher answer the same', async () => {
    const { sys, close } = await stores()
    for (const op of ['notIn', 'not']) {
      const jsonl: Record<string, string> = {}
      const live:  Record<string, string> = {}
      for (const [at, where] of Object.entries(wheres({ body: { [op]: [] } }))) {
        jsonl[at] = ids(await sys.line.findMany({ where }))
        // The matcher reads a filter as it travels, where a combinator is `$or`.
        const wire = Object.fromEntries(Object.entries(where as any).map(([k, v]) => [k === 'OR' ? '$or' : k === 'NOT' ? '$not' : k, v]))
        live[at]  = ids(ROWS.filter(r => matchesQuery({}, r, wire)))
      }
      expect({ op, jsonl, live }).toEqual({ op, jsonl: WANT, live: WANT })
    }
    close()
  })

  test('deleteMany under NOT reaches no row', async () => {
    const { sys, close } = await stores()
    await sys.note.deleteMany({ where: { NOT: { body: { notIn: [] } } } })
    expect(await sys.note.count()).toBe(3)
    close()
  })
})

// `NOT (…)` is NULL over a NULL column, so SQL dropped a row the jsonl driver
// and the live-list matcher kept, and `deleteMany` left it behind (`FJS-4812`).
// The ids are written by hand: row 3 is the NULL one.
describe('a row is in exactly one of a filter and its NOT', () => {
  const ROWS = [{ n: 1, body: 'a' }, { n: 2, body: 'b' }, { n: 3, body: null }]
  const ids  = (rows: any[]) => rows.map((r: any) => r.n).sort().join()

  const CASES: [string, unknown, string][] = [
    ['equality',         { body: 'a' },                          '2,3'],
    ['in',               { body: { in: ['a'] } },                '2,3'],
    ['notIn',            { body: { notIn: ['a'] } },             '1'],
    ['not',              { body: { not: 'a' } },                 '1'],
    ['gt',               { body: { gt: 'a' } },                  '1,3'],
    ['lte',              { body: { lte: 'a' } },                 '2,3'],
    ['contains',         { body: { contains: 'a' } },            '2,3'],
    ['startsWith',       { body: { startsWith: 'a' } },          '2,3'],
    ['null',             { body: null },                         '1,2'],
    ['two keys',         { body: 'a', n: 1 },                    '2,3'],
    ['an OR',            { OR: [{ body: 'a' }, { n: 2 }] },      '3'],
    ['a NOT',            { NOT: { body: 'a' } },                 '1'],
  ]
  const wire = (w: any): any => Object.fromEntries(Object.entries(w).map(([k, v]: any) =>
    k === 'OR' ? ['$or', v.map(wire)] : k === 'NOT' ? ['$not', wire(v)] : [k, v]))

  test('SQL, jsonl and the matcher answer the same', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lite-not-null-'))
    const db: any = await createClient({ schema: `
      database main { path ":memory:" }
      database logs { path "${join(dir, 'logs')}"  driver jsonl }
      model Note { n Int @id  body String? }
      model Line { n Int  body String?  @@db(logs) }
    ` })
    const sys = db.asSystem()
    await sys.note.createMany({ data: ROWS })
    for (const data of ROWS) await sys.line.create({ data })

    for (const [name, leaf, want] of CASES) {
      const where = { NOT: leaf }
      expect({
        name,
        sql:   ids(await sys.note.findMany({ where })),
        jsonl: ids(await sys.line.findMany({ where })),
        live:  ids(ROWS.filter(r => matchesQuery({ body: { type: 'string' } }, r, wire(where)))),
      }).toEqual({ name, sql: want, jsonl: want, live: want })
    }
    await sys.note.deleteMany({ where: { NOT: { body: { startsWith: 'a' } } } })
    expect(ids(await sys.note.findMany({}))).toBe('1')
    db.$close()
    rmSync(dir, { recursive: true, force: true })
  })
})

// A String column turns a number operand to text before comparing, and the
// live-list matcher compared it as JavaScript does: it dropped a row the server
// returns and kept one it does not (`FJS-4811`). SQLite answers here, never a
// hand-written list. `null` is the matcher asking the server, which cannot be
// wrong but must stay rare, so the operands it may answer that for are named.
describe('the live-list matcher agrees with SQLite on a number at a String column', () => {
  const NAMES    = ['100', '100.0', '5', '-3', '0', '1', '2.5', '0.0001', '1e+21', 'Abc', '', ' 7', null]
  const DECIDED  = [100, 5, -3, 0, 2.5, 0.1, 0.0001, 1e10, 2147483648, Number.MAX_SAFE_INTEGER, 123456789.125, true, false]
  const DEFERRED = [2 ** 53, 1e21, 1.5e300, 1e-7, 0.00001, 1 / 3]
  const FIELDS   = { name: { type: 'string' } }

  test('every operator, both directions', async () => {
    const db: any = await createClient({ db: ':memory:', schema: 'model Row { id Int @id  name String? }' })
    const sys = db.asSystem()
    const rows = NAMES.map((name, i) => ({ id: i + 1, name }))
    await sys.row.createMany({ data: rows })

    const wheres = (v: unknown) => [
      v, [v], { equals: v }, { not: v }, { not: [v] }, { in: [v, 'Abc'] }, { notIn: [v] },
      { in: [v, 'q', 'w', 'e', 'r'] }, { gt: v }, { gte: v }, { lt: v }, { lte: v },
    ]
    const wrong: string[] = []
    for (const v of [...DECIDED, ...DEFERRED]) for (const name of wheres(v)) {
      const server = new Set((await sys.row.findMany({ where: { name } })).map((r: any) => r.id))
      for (const r of rows) {
        const live = matchesQuery(FIELDS, r, { name })
        if (live === null ? DECIDED.includes(v) : live !== server.has(r.id))
          wrong.push(`${JSON.stringify(name)} over ${JSON.stringify(r.name)}: server ${server.has(r.id)}, matcher ${live}`)
      }
    }
    expect(wrong).toEqual([])
    db.$close()
  })
})
