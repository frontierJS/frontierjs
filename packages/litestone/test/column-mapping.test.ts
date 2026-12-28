// `@map` and the paths that forgot it (FJS-761's other half).
//
// A schema names its columns twice: `fullName @map("full_name")` is `fullName`
// to every caller and `full_name` in the table, and the engine has to translate
// at every boundary between the two. `@map` was ignored entirely until
// `FJS-761`; the implementation reached `ddl.js` and most of the query builder
// and left FOUR raw `"deletedAt"` literals in the read fast paths.
//
// Nothing failed. SQLite resolves a double-quoted identifier it cannot bind as
// a STRING LITERAL rather than raising, so `WHERE "deletedAt" IS NULL` became
// `'deletedAt' IS NULL` — false for every row. Measured: every `findMany` and
// every `findUnique` by primary key on a mapped soft-delete model answered
// nothing, with a 200 and no error, while `count`, `findFirst` and `orderBy`
// answered correctly because those take the slow path where the clause IS
// mapped. A model half-visible to itself.
//
// ─── why this file is an oracle rather than a list ──────────────────────────
//
// One model is declared twice — once with every column mapped, once plain — and
// every operation is run against both and compared. A path that forgets the
// translation diverges; a path that never had it cannot be written down in
// advance, which is the whole difficulty: `@map` is not a feature with a call
// site, it is a fact every query has to carry. The two fast paths were found
// this way and the four literals were not all in the same function.
//
// The comparison is the negative control too. A fix that broke BOTH readings —
// dropping the clause, say — would agree, so the plain model is asserted to
// answer what a soft-delete model should: the row before the delete, nothing
// after it, the row again under `withDeleted`.

import { describe, it, expect } from 'bun:test'
import { Database } from 'bun:sqlite'
import { createClient } from '../src/index.js'
import { parse } from '../src/core/parser.js'
import { generateLiteSchema } from '../src/tools/introspect.js'

// One body, two spellings. `id` is mapped too: `_fastFindUniqueSql` writes the
// primary key's FIELD name into its WHERE, so an unmapped id hides that half.
const body = (m: (n: string) => string) => `
model Owner {
  id     Int     @id @default(autoincrement()) ${m('id')}
  label  String  ${m('label')}
  things Thing[]
}
model Thing {
  id        Int       @id @default(autoincrement()) ${m('id')}
  title     String    ${m('title')}
  slug      String    @unique ${m('slug')}
  qty       Int       @default(0) ${m('qty')}
  ownerId   String?   ${m('ownerId')}
  ver       Int       @version ${m('ver')}
  upd       DateTime? @updatedAt ${m('upd')}
  ownerRef  Int?      ${m('ownerRef')}
  owner     Owner?    @relation(fields: [ownerRef], references: [id])
  deletedAt DateTime? ${m('deletedAt')}
  @@softDelete
  @@index([title])
}`

const mapped = (n: string) => `@map("${n.replace(/([A-Z])/g, (c) => '_' + c.toLowerCase())}_c")`
const plain  = () => ''

const client = async (m: (n: string) => string) =>
  (await createClient({ schema: `database main { path ":memory:" }\n` + body(m) })).asSystem()

type Table = any

// Instants differ between two runs and are not what is under test.
const norm = (v: unknown) =>
  JSON.stringify(v, (k, x) => (k === 'deletedAt' || k === 'upd') && x ? 'T' : x)

const OPS: Array<[string, (s: Table) => Promise<unknown>]> = [
  ['owner',         s => s.owner.create({ data: { label: 'o1' } })],
  ['create',        s => s.thing.create({ data: { title: 'a', slug: 's1', qty: 1, ownerId: 'u1', ownerRef: 1 } })],
  ['create 2',      s => s.thing.create({ data: { title: 'b', slug: 's2', qty: 2 } })],
  ['findMany',      s => s.thing.findMany({})],
  ['count',         s => s.thing.count()],
  ['findUnique pk', s => s.thing.findUnique({ where: { id: 1 } })],
  ['findUnique uq', s => s.thing.findUnique({ where: { slug: 's1' } })],
  ['findFirst',     s => s.thing.findFirst({ where: { qty: { gt: 1 } } })],
  ['orderBy',       s => s.thing.findMany({ orderBy: { title: 'desc' } })],
  ['select',        s => s.thing.findMany({ select: { title: true, qty: true } })],
  ['aggregate',     s => s.thing.aggregate({ _sum: { qty: true }, _count: true })],
  ['groupBy',       s => s.thing.groupBy({ by: ['ownerId'], _count: true })],
  ['update',        s => s.thing.update({ where: { id: 1 }, data: { qty: 7 } })],
  ['updateMany',    s => s.thing.updateMany({ where: { qty: { gte: 0 } }, data: { qty: 3 } })],
  ['upsert',        s => s.thing.upsert({ where: { slug: 's3' }, create: { title: 'c', slug: 's3' }, update: { qty: 9 } })],
  ['remove',        s => s.thing.remove({ where: { id: 2 } })],
  ['after remove',  s => s.thing.findMany({})],
  ['withDeleted',   s => s.thing.findMany({ withDeleted: true })],
  ['onlyDeleted',   s => s.thing.findMany({ onlyDeleted: true })],
  ['restore',       s => s.thing.restore({ where: { id: 2 } })],
  ['after restore', s => s.thing.findMany({})],
  ['include',       s => s.owner.findMany({ include: { things: true } })],
  ['include count', s => s.owner.findMany({ include: { things: { _count: true } } })],
  ['version bump',  s => s.thing.update({ where: { id: 1 }, data: { qty: 11 } })],
  ['unique clash',  s => s.thing.create({ data: { title: 'x', slug: 's1' } })],
  ['removeMany',    s => s.thing.removeMany({ where: { qty: { gte: 0 } } })],
  ['deleteMany',    s => s.thing.deleteMany({ where: { qty: { gte: 0 } }, withDeleted: true })],
  ['final',         s => s.thing.findMany({})],
]

describe('a mapped column answers what an unmapped one does', () => {
  it('every operation, in sequence, against both spellings', async () => {
    const A = await client(mapped)
    const B = await client(plain)

    const run = async (s: Table, fn: (s: Table) => Promise<unknown>) => {
      try { return norm(await fn(s)) }
      catch (err) { return 'THREW: ' + (err as Error).message.split('\n')[0] }
    }

    const divergent: string[] = []
    for (const [label, fn] of OPS) {
      const a = await run(A, fn)
      const b = await run(B, fn)
      if (a !== b) divergent.push(`${label}\n  mapped: ${a}\n  plain : ${b}`)
    }
    expect(divergent).toEqual([])
  })

  // The control that keeps the comparison honest: two readings that are both
  // wrong agree. These pin what the PLAIN model answers, so a change that
  // silenced soft delete on both sides fails here rather than passing above.
  it('and the plain model really does hide a deleted row', async () => {
    const s = await client(plain)
    await s.thing.create({ data: { title: 'a', slug: 's1' } })
    expect((await s.thing.findMany({})).length).toBe(1)
    // `remove` is the soft one — `delete` is the purge hatch and bypasses the
    // filter by design, which is its stated contract.
    await s.thing.remove({ where: { slug: 's1' } })
    expect(await s.thing.findMany({})).toEqual([])
    expect((await s.thing.findMany({ withDeleted: true })).length).toBe(1)
    await s.thing.restore({ where: { slug: 's1' } })
    expect((await s.thing.findMany({})).length).toBe(1)
  })

  // The mapped side of the same claim, stated directly rather than by
  // comparison — the row that says the DDL and the query agree about the name.
  it('the table holds the mapped names and the caller never sees them', async () => {
    const s = await client(mapped)
    const cols = (await s.sql`SELECT name FROM pragma_table_info('thing')`).map((r: any) => r.name)
    expect(cols).toContain('title_c')
    expect(cols).toContain('deleted_at_c')
    expect(cols).not.toContain('title')
    const row = await s.thing.create({ data: { title: 'a', slug: 's1' } })
    expect(row.title).toBe('a')
    expect((row as Record<string, unknown>).title_c).toBeUndefined()
  })
})

describe('@@softDelete needs the column it names', () => {
  const build = async (fields: string) => {
    try {
      await createClient({ schema:
        `database main { path ":memory:" }\nmodel Thing { id Int @id @default(autoincrement())  title String  ${fields}  @@softDelete }` })
      return null
    } catch (err) { return (err as Error).message }
  }

  // Without it the model is half-visible to itself and says nothing: SQLite
  // reads the unknown identifier as a string literal, so every read is filtered
  // by `'deletedAt' IS NULL` and answers nothing.
  it('a model with no deletedAt is refused, naming the field to add', async () => {
    const msg = await build('')
    expect(msg).toContain('@@softDelete needs')
    expect(msg).toContain('deletedAt DateTime?')
  })

  // A required column is stamped at create, so every row is born deleted and
  // invisible to every read — measured, not reasoned: `create` answers a row
  // carrying a `deletedAt` and `findMany` then answers nothing.
  it('a deletedAt that cannot hold NULL is refused', async () => {
    expect(await build('deletedAt DateTime @default(now())')).toContain('to be optional')
  })

  // And the type is NOT checked, which is the adoption door: litestone writes
  // every instant as ISO-8601 TEXT, `deletedAt String?` behaves identically —
  // measured, including the stamp and the restore — and `introspect` emits
  // exactly that, because a real database's TEXT column cannot say whether it
  // holds a date. A type rule here would refuse the schema litestone itself
  // generates from the database it is being adopted onto.
  it('but the type is not, because introspect reads one out of TEXT', async () => {
    expect(await build('deletedAt String?')).toBeNull()
  })

  // The controls. A check that refused every soft-delete model would satisfy
  // all three rows above.
  it('and the declarations that work are accepted', async () => {
    expect(await build('deletedAt DateTime?')).toBeNull()
    expect(await build('deletedAt DateTime? @map("deleted_at")')).toBeNull()
  })
})

// `introspect` infers `@@softDelete` from the column, so it has to infer it from
// the same fact the parser checks — otherwise the adoption door emits a schema
// litestone will not load. It inferred on the NAME alone, and the repo's own
// 188-model fixture carried the result: `DeletedRecord.deletedAt` is
// `DateTime @default(now())`, the instant a deletion was recorded, and marking
// that model soft-deleting made every row born deleted.
describe('introspect infers @@softDelete from a column that can hold NULL', () => {
  const readBack = (ddl: string) => {
    const db = new Database(':memory:')
    db.run(ddl)
    try { return generateLiteSchema(db) } finally { db.close() }
  }

  it('a nullable deleted_at is a soft-delete marker', () => {
    const out = readBack(`CREATE TABLE note (id INTEGER PRIMARY KEY, body TEXT, deletedAt TEXT)`)
    expect(out).toContain('@@softDelete')
    expect(parse(out).valid).toBe(true)
  })

  it('a NOT NULL one is a data column and is left alone', () => {
    const out = readBack(`CREATE TABLE note (id INTEGER PRIMARY KEY, body TEXT, deletedAt TEXT NOT NULL)`)
    expect(out).not.toContain('@@softDelete')
    expect(parse(out).valid).toBe(true)
  })
})

describe('upsertMany over a mapped conflict target (FJS-5009)', () => {
  for (const mapped of [false, true]) it(`a row that exists is graded as an update — ${mapped ? 'mapped' : 'unmapped'}`, async () => {
    const db: any = await createClient({ db: ':memory:', claims: [], schema: `
model Doc { id Int @id @default(autoincrement())
  slug String ${mapped ? '@map("slug_col") ' : ''}@unique
  title String
  ownerId Int
  @@allow(read, true)
  @@allow(create, ownerId == 1)
  @@allow(update, true) }` })
    await db.asSystem().doc.create({ data: { slug: 'a', title: 'x', ownerId: 2 } })
    const me = db.$setAuth({ id: 1 })
    const batch = (slug: string) => ({ data: [{ slug, title: 'y', ownerId: 2 }], conflictTarget: ['slug'], update: ['title'] })
    expect(await me.doc.upsertMany(batch('a'))).toEqual({ count: 1 })
    expect((await me.doc.upsertMany(batch('b')).catch((e: any) => e)).name).toBe('AccessDeniedError')
  })
})

// Each schema is built twice, plain and mapped, and asked the same thing. The
// plain answer is stated, so a change that broke both spellings alike still fails.
const both = async (schema: (m: (n: string) => string) => string, ask: (db: any) => Promise<any>) => {
  const out = []
  for (const m of [() => '', (n: string) => `@map("${n}_c")`]) {
    const db: any = await createClient({ schema: schema(m), db: ':memory:', claims: ['id'] } as any)
    try { out.push(await ask(db)) } finally { db.$close() }
  }
  return out
}
const idsOf = (rows: any[]) => rows.map(r => r.id)

describe('a row policy over a mapped column (FJS-5015)', () => {
  const schema = (rule: string) => (m: (n: string) => string) => `
model User { id Int @id  docs Doc[]  @@gate(0) }
model Box  { id Int @id  org Int? ${m('org')}  docs Doc[]  @@gate(0)  @@allow(read, org == 1) }
model Note { id Int @id  kind Int? ${m('kind')}  docId Int ${m('docId')}  doc Doc @relation(fields: [docId], references: [id])  @@gate(0) }
model Doc {
  id      Int   @id
  org     Int?  ${m('org')}
  tags    Int[] ${m('tags')}
  notes   Note[]
  boxId   Int?  ${m('boxId')}
  box     Box?  @relation(fields: [boxId], references: [id])
  ownerId Int?  ${m('ownerId')}
  owner   User? @relation(fields: [ownerId], references: [id])
  @@gate(0)
  ${rule}
}`
  const RULES: [string, number[]][] = [
    ['@@allow(read, org != null)',                          [2, 3]],
    ['@@allow(read, null == org)',                          [1]],
    ['@@allow(read, org in [1])',                           [2]],
    ['@@allow(read, true)  @@deny(read, org in [1])',       [3]],
    ['@@allow(read, true)  @@deny(read, org == null)',      [2, 3]],
    ['@@allow(read, box == null)',                          [1]],
    ['@@allow(read, owner == auth())',                      [1]],
    ['@@allow(read, auth().id in tags)',                    [1]],
    ['@@allow(read, check(box))',                           [1, 2]],
    ['@@allow(read, notes.some(kind == null))',             [1]],
    ['@@allow(read, notes.some(kind in [1]))',              [2]],
  ]
  for (const [rule, expected] of RULES) it(rule, async () => {
    const got = await both(schema(rule), async (db) => {
      const sys = db.asSystem()
      await sys.user.createMany({ data: [{ id: 5 }, { id: 6 }] })
      await sys.box.createMany({ data: [{ id: 1, org: 1 }, { id: 2, org: null }] })
      await sys.doc.createMany({ data: [
        { id: 1, org: null, tags: [5], boxId: null, ownerId: 5 },
        { id: 2, org: 1,    tags: [6], boxId: 1,    ownerId: 6 },
        { id: 3, org: 2,    tags: [],  boxId: 2,    ownerId: null },
      ] })
      await sys.note.createMany({ data: [{ id: 1, kind: null, docId: 1 }, { id: 2, kind: 1, docId: 2 }] })
      return idsOf(await db.$setAuth({ id: 5 }).doc.findMany({ orderBy: { id: 'asc' } }))
    })
    // An unknown answer fires a deny, so row 1 (org null) goes with the denied one.
    expect(got).toEqual([expected, expected])
  })
})

describe('a soft cascade over mapped keys and a mapped deletedAt (FJS-5017)', () => {
  for (const hard of [false, true]) it(`takes the children and gives them back${hard ? ', a @hardDelete one excepted' : ''}`, async () => {
    const got = await both(m => `
model Box { id Int @id  key Int @unique ${m('key')}  docs Doc[]  deletedAt DateTime? ${m('deletedAt')}  @@softDelete(cascade)  @@gate(0) }
model Doc { id Int @id  code Int @unique ${m('code')}  boxKey Int ${m('boxKey')}  box Box @relation(fields: [boxKey], references: [key])
  notes Note[] ${hard ? '@hardDelete' : ''}  deletedAt DateTime? ${m('deletedAt')}  @@softDelete(cascade)  @@gate(0) }
model Note { id Int @id  docCode Int ${m('docCode')}  doc Doc @relation(fields: [docCode], references: [code])
  ${hard ? '' : `deletedAt DateTime? ${m('deletedAt')}  @@softDelete`}  @@gate(0) }`, async (db) => {
      const sys = db.asSystem()
      await sys.box.createMany({ data: [{ id: 1, key: 11 }, { id: 2, key: 12 }] })
      await sys.doc.createMany({ data: [{ id: 1, code: 21, boxKey: 11 }, { id: 2, code: 22, boxKey: 11 }, { id: 3, code: 23, boxKey: 12 }] })
      await sys.note.createMany({ data: [{ id: 1, docCode: 21 }, { id: 2, docCode: 23 }] })
      const live = async () => [idsOf(await sys.doc.findMany({})), idsOf(await sys.note.findMany({}))]
      await sys.box.remove({ where: { id: 1 } })
      const gone = await live()
      await sys.box.restore({ where: { id: 1 } })
      return [gone, await live()]
    })
    const expected = [[[3], [2]], [[1, 2, 3], hard ? [2] : [1, 2]]]
    expect(got).toEqual([expected, expected])
  })
})

describe('@from and _count over a mapped target (FJS-5023)', () => {
  const schema = (policy: string) => (m: (n: string) => string) => `
model Box {
  id   Int @id ${m('id')}
  key  Int @unique ${m('key')}
  lim  Int ${m('lim')}
  docs Doc[]
  last Doc? @from(Doc, last: true, orderBy: rank)
  sum  Int  @from(Doc, sum: amt)
  n    Int  @from(Doc, count: true)
  over Int  @from(Doc, count: true, where: amt > this.lim)
  @@gate(0)
}
model Doc {
  id     Int  @id ${m('id')}
  boxKey Int  ${m('boxKey')}
  box    Box  @relation(fields: [boxKey], references: [key])
  boxN   Int? @from(box, n)
  amt    Int  ${m('amt')}
  rank   Int  ${m('rank')}
  wide   Int? @big ${m('wide')}
  pin    String? @guarded ${m('pin')}
  pay    Int? @allow(read, auth().id == 1) ${m('pay')}
  isT    Boolean @default(false) ${m('isT')}
  deletedAt DateTime? ${m('deletedAt')}
  @@softDelete
  @@hasTemplates(field: "isT")
  @@gate(0)
  ${policy}
}`
  // With and without a read policy: the pick is redone by other SQL under one.
  for (const [policy, last, sum, n, over] of [['', 2, 16, 3, 2], ['@@allow(read, amt != 7)', 1, 9, 2, 1]] as const)
    it(`strips what the target protects and counts what it holds${policy ? ', under a policy' : ''}`, async () => {
      const got = await both(schema(policy), async (db) => {
        const sys = db.asSystem()
        await sys.box.create({ data: { id: 1, key: 11, lim: 5 } })
        const row = (id: number, amt: number, rank: number, isT = false) => ({ id, boxKey: 11, amt, rank, isT, wide: 12345, pin: 'SECRET', pay: 9 })
        await sys.doc.createMany({ data: [row(1, 3, 9), row(2, 7, 10), row(3, 6, 1), row(4, 99, 99, true), row(5, 98, 98)] })
        await sys.doc.remove({ where: { id: 5 } })
        return db.$setAuth({ id: 2 }).box.findMany({ include: { _count: { select: { docs: { where: { amt: { gt: 5 } } } } } } })
      })
      const amt = last === 2 ? 7 : 3
      const expected = [{
        id: 1, key: 11, lim: 5, sum, n, over, _count: { docs: over },
        // No pin and no pay, under either name.
        last: { id: last, boxKey: 11, boxN: 3, amt, rank: last === 2 ? 10 : 9, wide: '12345', isT: false, deletedAt: null },
      }]
      expect(got[0]).toEqual(expected)
      expect(got[1]).toEqual(expected)
    })
})

describe('the row a write reads back is keyed by field', () => {
  it('a move to another scope takes a rank there, and one naming its own keeps it', async () => {
    const got = await both(m => `
model Doc { id Int @id  col Int ${m('col')}  pos String @rank(scope: [col]) ${m('pos')}  @@gate(0) }`, async (db) => {
      const sys = db.asSystem()
      await sys.doc.createMany({ data: [{ id: 1, col: 1 }, { id: 2, col: 1 }, { id: 3, col: 2 }] })
      const [one] = await sys.doc.findMany({ where: { id: 1 } })
      const stays = await sys.doc.update({ where: { id: 1 }, data: { col: 1 } })
      const moves = await sys.doc.update({ where: { id: 1 }, data: { col: 2 } })
      const there = await sys.doc.findUnique({ where: { id: 3 } })
      return [stays.pos === one.pos, moves.pos > there.pos]
    })
    expect(got).toEqual([[true, true], [true, true]])
  })

  it('a @@sync(field) merge reads the row it is merging against', async () => {
    const got = await both(m => `
model Doc { id Int @id  title String ${m('title')}  n Int ${m('n')}  ver Int @version ${m('ver')}  @@gate(0)  @@sync(field) }`, async (db) => {
      const sys = db.asSystem()
      await sys.doc.create({ data: { id: 1, title: 'a', n: 1 } })
      await sys.doc.update({ where: { id: 1 }, data: { title: 'theirs' }, })
      const u = db.$setAuth({ id: 2 })
      const merged = await u.doc.update({ where: { id: 1 }, data: { n: 5, ver: 1 }, base: { n: 1 } })
      const err = await u.doc.update({ where: { id: 1 }, data: { title: 'mine', ver: 1 }, base: { title: 'a' } }).catch((e: any) => e)
      return [merged, err.conflicts]
    })
    const expected = [
      { id: 1, title: 'theirs', n: 5, ver: 3 },
      [{ column: 'title', base: 'a', local: 'mine', remote: 'theirs' }],
    ]
    expect(got).toEqual([expected, expected])
  })
})
