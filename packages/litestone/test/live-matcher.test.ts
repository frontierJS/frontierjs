// live-matcher.test.ts — random filters, asked of SQLite and of the live-list matcher.
//
// A pushed row is kept in a live list or dropped by `@frontierjs/toolbelt/match`,
// which copies SQLite's comparison rules by hand. A wrong answer throws nothing:
// the list is short a row, or holds one the server would not return. The kit's
// own spec holds the cases somebody thought of, and it cannot import Litestone
// (`FJS-D26`), so the comparison with a real client is here. So is the order a
// pushed row is placed in, which `/query` copies the same way. The first run of
// this found `FJS-4811`, `FJS-4812` and `FJS-4813`.
//
// The seed is fixed. A failure prints the filter and the row to reproduce it.

import { describe, test, expect } from 'bun:test'
import { createClient, generateJsonSchema, parse } from '../src/index.js'
import { fieldShapes } from '@frontierjs/toolbelt/jsonschema'
import { compileQuery } from '@frontierjs/toolbelt/match'
import { comparatorFor } from '@frontierjs/toolbelt/query'

const SCHEMA = `
model Row {
  id     Int       @id
  name   String?
  nocase String?   @collate(nocase)
  rtrim  String?   @collate(rtrim)
  big    Int?      @big
  num    Int?
  real   Float?
  flag   Boolean?
  at     DateTime?
  tags   String[]
}
`

// What a column may hold. Each list has values a wrong fold, a text comparison
// of numbers or an unescaped LIKE would confuse.
const TEXT = ['100', '5', '', ' 7', 'Abc', 'abc', 'ABC ', 'abc  ', 'a%b', 'a_b', 'É', 'é', 'z']
const HOLDS: Record<string, unknown[]> = {
  name:   TEXT,
  nocase: TEXT,
  rtrim:  TEXT,
  big:    ['9', '10', '100', '-3', '0', '9007199254740992', '9007199254740993'],
  num:    [0, 1, 5, -3, 10, 100],
  real:   [0, 0.1, 2.5, 5, -1.25],
  flag:   [true, false],
  at:     ['2026-01-01T00:00:00.000Z', '2026-06-15T12:30:00.000Z', '2026-12-31T23:59:59.999Z'],
}
const STRINGS = new Set(['name', 'nocase', 'rtrim'])
const NUMBERS = new Set(['big', 'num', 'real'])

function random(seed: number) {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return { chance: (p: number) => next() < p, pick: <T>(list: T[]): T => list[Math.floor(next() * list.length)]! }
}
type Random = ReturnType<typeof random>

/** An operand for a column, sometimes in the other type: a URL sends text for a number. */
function operand({ chance, pick }: Random, column: string): unknown {
  const value = pick(HOLDS[column]!)
  if (STRINGS.has(column) && chance(0.2)) return pick([100, 5, 0, 2.5])
  if (column === 'big' && chance(0.5))    return pick([9, 10, 10.5, 100, 2 ** 53])
  if (NUMBERS.has(column) && chance(0.3)) return String(value)
  return value
}

function leaf(r: Random): Record<string, unknown> {
  if (r.chance(0.1)) {
    const some = [r.pick(['a', 'b', 'c'])]
    return { tags: r.pick<unknown>([{ has: some[0] }, { hasSome: some }, { hasEvery: some }, { hasNone: some }, { isEmpty: true }, { hasEvery: [] }]) }
  }
  const column = r.pick(Object.keys(HOLDS))
  const one    = () => operand(r, column)
  const tests: (() => unknown)[] = [
    one, () => null, () => [one(), one()],
    () => ({ equals: one() }), () => ({ not: one() }), () => ({ not: null }),
    () => ({ in: [one(), one()] }), () => ({ in: [one(), null] }), () => ({ in: [] }),
    () => ({ notIn: [one(), one()] }), () => ({ notIn: [one(), null] }), () => ({ notIn: [] }),
  ]
  if (column !== 'flag')
    tests.push(() => ({ gt: one() }), () => ({ gte: one() }), () => ({ lt: one() }), () => ({ lte: one() }), () => ({ gte: one(), lt: one() }))
  if (STRINGS.has(column)) {
    const part = r.pick(['a', 'B', '%', '_', ' ', 'é', '0', ''])
    tests.push(() => ({ contains: part }), () => ({ startsWith: part }), () => ({ endsWith: part }))
  }
  return { [column]: r.pick(tests)() }
}

function filter(r: Random, depth: number): Record<string, unknown> {
  if (depth === 0 || r.chance(0.35)) return r.chance(0.2) ? { ...leaf(r), ...leaf(r) } : leaf(r)
  const inner = () => filter(r, depth - 1)
  return r.pick([() => ({ AND: [inner(), inner()] }), () => ({ OR: [inner(), inner()] }), () => ({ NOT: inner() })])()
}

/** The same filter as it travels, which is the spelling the matcher reads. */
const WIRE: Record<string, string> = { AND: '$and', OR: '$or', NOT: '$not' }
const wire = (where: any): any => Object.fromEntries(Object.entries(where).map(([k, v]: [string, any]) =>
  WIRE[k] ? [WIRE[k], Array.isArray(v) ? v.map(wire) : wire(v)] : [k, v]))

/** Sixty rows, read back, since a pushed row is the row as the server answers it. */
async function stored(r: Random) {
  const db: any = await createClient({ db: ':memory:', schema: SCHEMA })
  const sys = db.asSystem()
  await sys.row.createMany({ data: Array.from({ length: 60 }, (_, i) => ({
    id: i + 1,
    ...Object.fromEntries(Object.entries(HOLDS).map(([k, values]) => [k, r.chance(0.2) ? null : r.pick(values)])),
    tags: ['a', 'b', 'c'].filter(() => r.chance(0.4)),
  })) })
  return { db, sys, rows: await sys.row.findMany({}) }
}

describe('the live-list matcher answers what SQLite answers', () => {
  test('3,000 random filters over 60 random rows', async () => {
    const r = random(4812)
    const { db, sys, rows } = await stored(r)
    // The generated schema, so a keyword that stops travelling fails here too.
    const fields = fieldShapes((generateJsonSchema(parse(SCHEMA).schema) as any).$defs.Row)

    const wrong: string[] = []
    let decided = 0
    for (let i = 0; i < 3000; i++) {
      const where  = filter(r, 3)
      const server = new Set((await sys.row.findMany({ where, select: { id: true } })).map((row: any) => row.id))
      const live   = compileQuery(fields, wire(where))
      for (const row of rows) {
        const verdict = live(row)
        // `null` asks the server, which cannot be wrong, but costs a read.
        if (verdict === null) continue
        decided++
        if (verdict !== server.has(row.id) && wrong.length < 5)
          wrong.push(`${JSON.stringify(where)} over ${JSON.stringify(row)}: server ${server.has(row.id)}, matcher ${verdict}`)
      }
    }
    expect(wrong).toEqual([])
    // Every operand above is one the matcher can decide, so none may be deferred.
    expect(decided).toBe(3000 * rows.length)
    db.$close()
  }, 60_000)
})

// Under a live list a pushed row is placed by `comparatorFor`. `@big` travels as
// a string of digits, which put 100 before 9 (`FJS-4925`).
test('a live list places a row where SQLite orders it', async () => {
  const { db, sys, rows } = await stored(random(4925))
  // The map sierra builds from the schema, as `resource.collations`.
  const collations = { nocase: 'nocase', rtrim: 'rtrim', big: 'numeric' }
  for (const column of Object.keys(HOLDS)) for (const dir of ['asc', 'desc'] as const) {
    const orderBy = [{ [column]: dir }, { id: 'asc' as const }]
    const live    = [...rows].sort(comparatorFor(orderBy, collations)!)
    const server  = await sys.row.findMany({ orderBy })
    expect({ column, dir, order: live.map((row: any) => row.id) })
      .toEqual({ column, dir, order: server.map((row: any) => row.id) })
  }
  db.$close()
})
