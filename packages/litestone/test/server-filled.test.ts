// Who fills a column the create omitted (FJS-1296).
//
// The create-mode JSON Schema's `required` list and `client.js`'s required
// pre-flight each kept a list of the attributes that exempt a column, and the
// schema's was shorter. `@sequence` was on one and not the other, so the
// browser — which validates against the schema — refused every create of a
// model that numbers its rows, before any request, for a value only the server
// can assign. `isServerFilled` in core/ids.js is now the one list.
//
// Each case is asserted three ways: the create schema leaves it out of
// `required`, a create that omits it succeeds against a real client, and the
// column is still OFFERED, because a caller may state one.

import { describe, it, expect } from 'bun:test'
import { parse } from '../src/core/parser.js'
import { createClient } from '../src/core/client.js'
import { generateJsonSchema } from '../src/jsonschema.js'

const createDef = (src: string, model = 'M') =>
  generateJsonSchema(parse(src).schema, { mode: 'create' }).$defs[model]

const CASES: [string, string, string][] = [
  ['`@sequence(scope:)`',       `model M { id Int @id  teamId Int  number Int @sequence(scope: teamId)  x String }`, 'number'],
  ['`@updatedAt` on any name',  `model M { id Int @id  touched DateTime @updatedAt  x String }`,                     'touched'],
  ['a literal `@default`',      `model M { id Int @id  qty Int @default(1)  x String }`,                             'qty'],
  // DDL gives every array column DEFAULT '[]', and the client's pre-flight
  // always skipped arrays — the schema did not, so a browser create that left
  // `tags` out was refused "tags is required" (FJS-1956).
  ['an array column, no attribute', `model M { id Int @id  tags String[]  x String }`,                              'tags'],
]

describe('a column the Data boundary fills is not required of the caller', () => {
  for (const [label, src, col] of CASES) {
    it(`${label}: absent from required, still offered, and a create omitting it succeeds`, async () => {
      const def = createDef(src)
      expect(def.required).not.toContain(col)
      expect(def.required).toContain('x')
      expect(Object.keys(def.properties)).toContain(col)

      const db = await createClient({ schema: src, db: ':memory:' })
      try {
        const data: Record<string, unknown> = { x: 'a' }
        if ('teamId' in def.properties) data.teamId = 7
        const row = await db.m.create({ data })
        expect(row[col]).not.toBeNull()
      } finally { await db.$close() }
    })
  }

  it('a stated sequence value is honored, so the column stays writable', async () => {
    const src = CASES[0][1]
    expect(createDef(src).properties.number.readOnly).toBeUndefined()
    const db = await createClient({ schema: src, db: ':memory:' })
    try {
      const first  = await db.m.create({ data: { teamId: 1, x: 'a' } })
      const stated = await db.m.create({ data: { teamId: 1, x: 'b', number: 40 } })
      const next   = await db.m.create({ data: { teamId: 1, x: 'c' } })
      expect(first.number).toBe(1)
      expect(stated.number).toBe(40)
      expect(next.number).toBe(41)
    } finally { await db.$close() }
  })
})

// `FJS-1737`. A principal stamp is filled only when there IS a principal, so it
// is not `isServerFilled` — an `asSystem()` create still names it — but a
// caller's value is overwritten, so the caller's schema neither requires nor
// offers it.
describe('a column the principal stamps is not required of the caller', () => {
  const SRC = `model M { id Int @id  ownerId String @createdBy  editorId String? @updatedBy  x String }`

  it('is out of required and readonly to a client, and writable to the system', () => {
    const def = createDef(SRC)
    expect(def.required).toEqual(['x'])
    expect(def.properties.ownerId.readOnly).toBe(true)
    expect(def.properties.editorId.readOnly).toBe(true)

    const sys = generateJsonSchema(parse(SRC).schema, { mode: 'create', audience: 'system' }).$defs.M
    expect(sys.required).toEqual(['x'])
    expect(sys.properties.ownerId.readOnly).toBeUndefined()
  })

  it('a create omitting it is stamped from the caller, and a system create must still state it', async () => {
    const db = await createClient({ schema: SRC, db: ':memory:' })
    try {
      const row = await db.$setAuth({ id: 'u1' }).m.create({ data: { x: 'a' } })
      expect(row.ownerId).toBe('u1')
      await expect(db.asSystem().m.create({ data: { x: 'b' } })).rejects.toThrow(/ownerId/)
    } finally { await db.$close() }
  })
})

describe('upsertMany with an explicit update: list (FJS-5018)', () => {
  const run = async (update: string[] | undefined) => {
    const db: any = await createClient({ schema: `
model Doc { id Int @id  title String  editBy Int? @updatedBy  madeBy Int? @createdBy  ver Int @version  @@gate(0) }`, db: ':memory:' } as any)
    try {
      await db.asSystem().doc.create({ data: { id: 1, title: 'a' } })
      await db.$setAuth({ id: 7 }).doc.upsertMany({ data: [{ id: 1, title: 'z' }, { id: 2, title: 'n' }], ...(update && { update }), system: ['id'] })
      return (await db.asSystem().doc.findMany({ orderBy: { id: 'asc' } })).map((r: any) => [r.title, r.editBy, r.madeBy, r.ver])
    } finally { db.$close() }
  }
  const inserted = ['n', 7, 7, 1]
  it('a changed row names who changed it, listed or not', async () => {
    for (const update of [undefined, ['title'], ['title', 'editBy']]) expect(await run(update)).toEqual([['z', 7, null, 2], inserted])
  })
  it('update: [] leaves a row that exists as it was, version included', async () => {
    expect(await run([])).toEqual([['a', null, null, 1], inserted])
  })
})
