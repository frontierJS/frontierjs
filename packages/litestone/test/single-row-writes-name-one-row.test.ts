/**
 * A verb that writes one row and answers it is refused when its `where` does
 * not name one. It wrote every match and answered the first, so a caller told
 * of one row had changed or destroyed several.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { createClient, parse } from '../src/index.js'

const SCHEMA = `
enum Phase { open closed
  transitions { close: open -> closed } }
model Item {
  id    Int     @id
  code  String  @unique
  alias String? @unique
  k     String
  area  String
  slot  Int
  n     Int     @default(0)
  boxId Int?
  box   Box?    @relation(fields: [boxId], references: [id])
  @@unique([area, slot])
}
model Box { id Int @id
  items Item[] }
model Pair {
  a     Int
  b     Int
  tag   String @unique
  phase Phase  @default(open)
  n     Int    @default(0)
  @@id([a, b])
}
model Note { id Int @id
  slug String @unique
  k    String
  deletedAt DateTime?
  @@softDelete }
model Held { id Int @id
  spot Int
  live Boolean @default(true)
  n    Int @default(0)
  @@unique([spot], where: live == true) }
`
const NAMES_NONE = /writes one row, and this where does not name one/
let db: any

beforeEach(async () => {
  db = (await createClient({ schema: SCHEMA, db: ':memory:' }) as any).asSystem()
  await db.box.create({ data: { id: 1 } })
  await db.item.createMany({ data: [
    { id: 1, code: 'c1', alias: 'x', k: 'a', area: 'n', slot: 1, boxId: 1 },
    { id: 2, code: 'c2', k: 'a', area: 'n', slot: 2, boxId: 1 },
    { id: 3, code: 'c3', k: 'b', area: 's', slot: 1 },
  ] })
  await db.pair.createMany({ data: [{ a: 1, b: 1, tag: 't1' }, { a: 1, b: 2, tag: 't2' }] })
  await db.note.createMany({ data: [{ id: 1, slug: 's1', k: 'a' }, { id: 2, slug: 's2', k: 'a' }] })
  await db.held.createMany({ data: [{ id: 1, spot: 1 }, { id: 2, spot: 1, live: false }] })
})
afterEach(() => db.$close())

const rows = async () => JSON.stringify([
  await db.item.findMany({ orderBy: { id: 'asc' } }), await db.box.findMany({}),
  await db.pair.findMany({ orderBy: { b: 'asc' } }), await db.held.findMany({}),
  await db.note.findMany({ withDeleted: true, orderBy: { id: 'asc' } }),
])

async function refused(call: () => Promise<unknown>, message: RegExp = NAMES_NONE) {
  const before = await rows()
  await expect(call()).rejects.toThrow(message)
  expect(await rows()).toBe(before)
}

const plain = (where: any) => Object.fromEntries(Object.entries(where).filter(([, v]) => v !== null && typeof v !== 'object'))

const VERBS: Record<string, (table: any, where: any) => Promise<any>> = {
  update: (t, where) => t.update({ where, data: { n: 9 } }),
  upsert: (t, where) => t.upsert({ where, create: { id: 9, code: 'c9', k: 'z', area: 'z', slot: 9, ...plain(where) }, update: { n: 9 } }),
  remove: (t, where) => t.remove({ where }),
  delete: (t, where) => t.delete({ where }),
}

const NAMES_NO_ROW: Record<string, any> = {
  'a plain column':                      { k: 'a' },
  'a plain column that matches one row': { k: 'b' },
  'a list on the key':                   { id: { in: [1, 2] } },
  'an array on the key':                 { id: [1, 2] },
  'a range on the key':                  { id: { gt: 0 } },
  'half of a @@unique':                  { area: 'n' },
  'NULL in a nullable @unique':          { alias: null },
  'a key inside OR':                     { OR: [{ id: 1 }, { id: 2 }] },
}
const NAMES_ONE: Record<string, any> = {
  'the id':                 { id: 1 },
  'the id as { equals }':   { id: { equals: 1 } },
  'a @unique':              { code: 'c1' },
  'a nullable @unique':     { alias: 'x' },
  'a whole @@unique':       { area: 'n', slot: 1 },
  'the id beside a filter': { id: 1, k: 'a', n: { gte: 0 } },
}

describe.each(Object.keys(VERBS))('%s', verb => {
  for (const [name, where] of Object.entries(NAMES_NO_ROW))
    it(`refuses ${name}`, () => refused(() => VERBS[verb](db.item, where)))

  for (const [name, where] of Object.entries(NAMES_ONE))
    it(`takes ${name}, and writes that row alone`, async () => {
      expect((await VERBS[verb](db.item, where)).id).toBe(1)
      const left = await db.item.findMany({ orderBy: { id: 'asc' } })
      if (verb === 'update' || verb === 'upsert') expect(left.map((r: any) => r.n)).toEqual([9, 0, 0])
      else expect(left.map((r: any) => r.id)).toEqual([2, 3])
    })

  it('is refused inside a transaction', () =>
    refused(() => db.$transaction((tx: any) => VERBS[verb](tx.item, { k: 'a' }))))
})

describe('the other shapes of a key', () => {
  it('names the model, the keys and the verb for several rows', async () => {
    const e = await db.item.delete({ where: { k: 'a' } }).catch((e: any) => e)
    expect(e.name).toBe('ValidationError')
    expect(e.message).toContain('Item.delete()')
    expect(e.message).toContain('id, or code, or alias, or area + slot')
    expect(e.message).toContain('deleteMany()')
    expect((await db.item.deleteMany({ where: { k: 'a' } })).count).toBe(2)
  })

  it('a filter beside the key still narrows', async () => {
    expect(await db.item.update({ where: { id: 1, k: 'b' }, data: { n: 9 } })).toBeNull()
    expect((await db.item.findUnique({ where: { id: 1 } })).n).toBe(0)
  })

  it('half of an @@id is refused, and the whole of it writes one row', async () => {
    await refused(() => db.pair.update({ where: { a: 1 }, data: { n: 9 } }))
    await refused(() => db.pair.delete({ where: { b: 1 } }))
    expect((await db.pair.update({ where: { a: 1, b: 2 }, data: { n: 9 } })).b).toBe(2)
    expect((await db.pair.findMany({ where: { n: 9 } })).length).toBe(1)
  })

  it('a partial @@unique does not name a row, since rows outside its predicate repeat the value', async () => {
    await refused(() => db.held.update({ where: { spot: 1 }, data: { n: 9 } }))
    expect((await db.held.update({ where: { id: 2 }, data: { n: 9 } })).id).toBe(2)
  })

  it('a soft-deleted row keeps its @unique, so the value still names one row', async () => {
    await refused(() => db.note.remove({ where: { k: 'a' } }))
    expect((await db.note.remove({ where: { slug: 's1' } })).id).toBe(1)
    await refused(() => db.note.delete({ where: { k: 'a' }, withDeleted: true }))
    expect((await db.note.delete({ where: { slug: 's1' }, withDeleted: true })).id).toBe(1)
    expect((await db.note.findMany({ withDeleted: true })).map((r: any) => r.id)).toEqual([2])
  })

  it('a nested update, delete, connect and disconnect are held to it', async () => {
    for (const items of [
      { update: { where: { k: 'a' }, data: { n: 9 } } }, { delete: { k: 'a' } },
      { connect: { k: 'b' } }, { disconnect: { k: 'a' } },
    ]) await refused(() => db.box.update({ where: { id: 1 }, data: { items } }))
    await db.box.update({ where: { id: 1 }, data: { items: { update: { where: { id: 1 }, data: { n: 9 } } } } })
    expect((await db.item.findMany({ where: { n: 9 } })).map((r: any) => r.id)).toEqual([1])
  })

  it('a named scope narrows a named row and does not hide the naming', async () => {
    const scoped = await createClient({ schema: SCHEMA, db: ':memory:', scopes: { Item: { b: { where: { k: 'b' } } } } } as any) as any
    await scoped.item.createMany({ data: [
      { id: 1, code: 'c1', k: 'a', area: 'n', slot: 1 }, { id: 2, code: 'c2', k: 'b', area: 'n', slot: 2 }] })
    expect(await scoped.item.b.update({ where: { id: 1 }, data: { n: 9 } })).toBeNull()
    expect((await scoped.item.b.update({ where: { id: 2 }, data: { n: 9 } })).id).toBe(2)
    await expect(scoped.item.b.delete({ where: { area: 'n' } })).rejects.toThrow(NAMES_NONE)
    expect(await scoped.item.count()).toBe(2)
    scoped.$close()
  })
})

describe('a @unique held per tenant', () => {
  const TENANTED = `
    tenancy { strategy row
      column shopId
      claim shopId }
    model Shop { id Int @id
      @@tenant(none) }
    model Tag { id Int @id
      shopId Int
      slug String @unique
      n Int @default(0)
      @@allow(all, true) }
  `
  it('is named by its own column inside a tenant, and needs the tenant column above it', async () => {
    const root = await createClient({ schema: TENANTED, db: ':memory:' }) as any
    const sys  = root.asSystem()
    await sys.tag.createMany({ data: [{ id: 1, shopId: 1, slug: 's' }, { id: 2, shopId: 2, slug: 's' }] })
    const mine = root.$setAuth({ id: 1, shopId: 1 })
    expect((await mine.tag.update({ where: { slug: 's' }, data: { n: 1 } })).id).toBe(1)
    expect((await mine.asSystem().tag.update({ where: { slug: 's' }, data: { n: 1 } })).id).toBe(1)
    await expect(sys.tag.update({ where: { slug: 's' }, data: { n: 5 } })).rejects.toThrow(/shopId \+ slug/)
    expect((await sys.tag.update({ where: { shopId: 2, slug: 's' }, data: { n: 2 } })).id).toBe(2)
    expect((await sys.tag.findMany({ orderBy: { id: 'asc' } })).map((r: any) => r.n)).toEqual([1, 2])
    root.$close()
  })
})

describe('a move on a composite key', () => {
  const phases = async () => (await db.pair.findMany({ orderBy: { b: 'asc' } })).map((r: any) => r.phase)

  it('refuses one id, and a where naming only part of the key', async () => {
    await refused(() => db.pair.transition(1, 'close'), /keyed by a \+ b/)
    await refused(() => db.pair.transition(1, 'close', { where: { n: 0 } }), /keyed by a \+ b/)
    await refused(() => db.pair.transition(null, 'close', { where: { b: 1 } }), /keyed by a \+ b/)
  })

  it('moves the one row whose whole key the where names', async () => {
    expect((await db.pair.transition(null, 'close', { where: { a: 1, b: 2 } })).b).toBe(2)
    expect(await phases()).toEqual(['open', 'closed'])
    expect((await db.pair.transition(1, 'close', { where: { a: 1, b: 1 } })).b).toBe(1)
    expect(await phases()).toEqual(['closed', 'closed'])
  })

  it('moves the row a @unique names through by:', async () => {
    expect((await db.pair.transition('t2', 'close', { by: 'tag' })).b).toBe(2)
    expect(await phases()).toEqual(['open', 'closed'])
  })

  it('does not move a row the id contradicts', async () => {
    expect(await db.pair.transition(7, 'close', { where: { a: 1, b: 1 } })).toBeNull()
    expect(await phases()).toEqual(['open', 'open'])
  })
})

describe('@@commitment', () => {
  const PHASE = `enum Phase { open closed
    transitions { close: open -> closed } }`
  const own = (key: string) => `${PHASE}
    model Lease { a Int ${key}
      b Int
      endsAt DateTime
      phase Phase @default(open)
      ${key ? '' : '@@id([a, b])'}
      @@commitment(close, on: endsAt) }`
  const via = (key: string) => `${PHASE}
    model Lease { a Int ${key}
      b Int
      phase Phase @default(open)
      bills Bill[]
      ${key ? '' : '@@id([a, b])'} }
    model Bill { id Int @id
      a Int
      b Int
      dueAt DateTime
      lease Lease @relation(fields: [${key ? 'a' : 'a, b'}], references: [${key ? 'a' : 'a, b'}])
      @@commitment(lease.close, on: dueAt) }`

  for (const [name, schema] of Object.entries({ 'its own row': own, 'a row it reaches': via }))
    it(`is a schema error where ${name} has a composite key`, () => {
      const bad = parse(schema(''))
      expect(bad.valid).toBe(false)
      expect(bad.errors.join('\n')).toMatch(/Lease.*keyed by a \+ b/s)
      const good = parse(schema('@id'))
      expect(good.errors).toEqual([])
    })
})
