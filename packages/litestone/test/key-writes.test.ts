// A row's key does not change once the row exists, whichever verb asks and
// whoever is asking. The value already stored is accepted, because a client
// sends the row's id back in its patch body.

import { describe, test, expect, beforeEach } from 'bun:test'
import { createClient } from '../src/index.js'

const SCHEMA = `
model Person {
  id     Int     @id
  email  String  @unique
  name   String?
  notes  Note[]
}
model Note {
  id        Int     @id
  body      String?
  personId  Int?
  person    Person? @relation(fields: [personId], references: [id])
}
model Line {
  orderId    Int
  productId  Int
  qty        Int?
  @@id([orderId, productId])
}
model Token {
  id    String @id @default(uuid()) @system
  slug  String @unique
  hits  Int?
}
model Doc {
  id    String  @id @immutable
  body  String?
}
model Tag {
  key   String @id @map("tag_key")
  slug  String @unique
}
model Reading {
  at     DateTime @id
  value  Int?
}`

const REFUSED = /key does not change/
let db: any

beforeEach(async () => {
  db = (await createClient({ schema: SCHEMA, db: ':memory:' }) as any).asSystem()
  await db.person.create({ data: { id: 1, email: 'a@x.com' } })
  await db.person.create({ data: { id: 2, email: 'b@x.com' } })
  await db.line.create({ data: { orderId: 1, productId: 1, qty: 1 } })
})

const ids = async () => (await db.person.findMany({ orderBy: { id: 'asc' } })).map((r: any) => r.id)

describe('a different key is refused', () => {
  test('by update, whether or not the where names the key', async () => {
    await expect(db.person.update({ where: { id: 1 }, data: { id: 9 } })).rejects.toThrow(REFUSED)
    await expect(db.person.update({ where: { email: 'a@x.com' }, data: { id: 9 } })).rejects.toThrow(REFUSED)
    expect(await ids()).toEqual([1, 2])
  })

  test('as an operator', async () => {
    await expect(db.person.update({ where: { id: 1 }, data: { id: { increment: 5 } } })).rejects.toThrow(REFUSED)
    expect(await ids()).toEqual([1, 2])
  })

  test('by updateMany, the stored value included', async () => {
    await expect(db.person.updateMany({ where: { id: 1 }, data: { id: 9 } })).rejects.toThrow(REFUSED)
    await expect(db.person.updateMany({ where: { id: 1 }, data: { id: 1, name: 'n' } })).rejects.toThrow(REFUSED)
  })

  test('by the update half of an upsert, and not by its create half', async () => {
    await expect(db.person.upsert({ where: { email: 'a@x.com' }, create: { email: 'a@x.com' }, update: { id: 9 } })).rejects.toThrow(REFUSED)
    await expect(db.person.upsert({ where: { id: 1 }, create: { id: 1, email: 'z@x.com' }, update: { id: 9, name: 'n' } })).rejects.toThrow(REFUSED)
    const made = await db.person.upsert({ where: { id: 3 }, create: { id: 3, email: 'c@x.com' }, update: { id: 9, name: 'n' } })
    expect(made.id).toBe(3)
  })

  test('by a nested update', async () => {
    await db.note.create({ data: { id: 1, personId: 1 } })
    await expect(db.person.update({ where: { id: 1 }, data: { notes: { update: { where: { id: 1 }, data: { id: 7 } } } } })).rejects.toThrow(REFUSED)
    expect((await db.note.findMany({})).map((n: any) => n.id)).toEqual([1])
  })

  test('on either part of a composite key', async () => {
    const where = { orderId: 1, productId: 1 }
    await expect(db.line.update({ where, data: { productId: 7 } })).rejects.toThrow(REFUSED)
    await expect(db.line.update({ where, data: { orderId: 7 } })).rejects.toThrow(REFUSED)
    expect((await db.line.update({ where, data: { ...where, qty: 4 } })).qty).toBe(4)
  })
})

describe('the stored key is accepted', () => {
  test('and the other columns land', async () => {
    expect((await db.person.update({ where: { id: 1 }, data: { id: 1, name: 'n' } })).name).toBe('n')
    expect((await db.person.update({ where: { id: 1 }, data: { id: '1', name: 'm' } })).name).toBe('m')
    expect((await db.person.update({ where: { email: 'a@x.com' }, data: { id: 1, name: 'o' } })).name).toBe('o')
    expect((await db.person.upsert({ where: { id: 1 }, create: { id: 1, email: 'q@x.com' }, update: { id: 1, name: 'p' } })).name).toBe('p')
  })

  test('alone, as a patch that writes nothing', async () => {
    expect((await db.person.update({ where: { id: 1 }, data: { id: 1 } })).id).toBe(1)
  })

  test('on a key that is @system, @immutable, mapped or a DateTime', async () => {
    const token = await db.token.create({ data: { slug: 's' } })
    expect((await db.token.update({ where: { slug: 's' }, data: { id: token.id, hits: 2 } })).hits).toBe(2)
    await db.doc.create({ data: { id: 'd' } })
    expect((await db.doc.update({ where: { id: 'd' }, data: { id: 'd', body: 'b' } })).body).toBe('b')
    await db.tag.create({ data: { key: 'k', slug: 's' } })
    expect((await db.tag.update({ where: { slug: 's' }, data: { key: 'k', slug: 't' } })).slug).toBe('t')
    await expect(db.tag.update({ where: { slug: 't' }, data: { key: 'z' } })).rejects.toThrow(REFUSED)
    const at = new Date('2026-01-01T00:00:00.000Z')
    await db.reading.create({ data: { at, value: 1 } })
    expect((await db.reading.update({ where: { value: 1 }, data: { at, value: 2 } })).value).toBe(2)
  })

  test('a row the where does not reach is still a miss', async () => {
    expect(await db.person.update({ where: { email: 'nobody@x.com' }, data: { id: 9 } })).toBeNull()
  })
})

describe('upsertMany', () => {
  const conflictTarget = ['email']

  test('a conflict on another column keeps the stored key', async () => {
    await db.person.upsertMany({ data: [{ id: 5, email: 'a@x.com', name: 'n' }], conflictTarget })
    expect(await db.person.findUnique({ where: { email: 'a@x.com' } })).toMatchObject({ id: 1, name: 'n' })
  })

  test('so does one whose key was minted for the insert', async () => {
    const { id } = await db.token.create({ data: { slug: 's' } })
    await db.token.upsertMany({ data: [{ slug: 's', hits: 3 }], conflictTarget: ['slug'] })
    expect(await db.token.findUnique({ where: { slug: 's' } })).toMatchObject({ id, hits: 3 })
  })

  test('a payload key another row holds is refused, not skipped', async () => {
    await expect(db.person.upsertMany({ data: [{ id: 2, email: 'new@x.com' }], conflictTarget })).rejects.toThrow()
    await db.person.upsertMany({ data: [{ id: 5, email: 'a@x.com' }], conflictTarget })
    expect(await ids()).toEqual([1, 2])
  })

  test('update: naming the key is refused', async () => {
    await expect(db.person.upsertMany({ data: [{ id: 5, email: 'a@x.com' }], conflictTarget, update: ['id'] })).rejects.toThrow(REFUSED)
  })
})

describe('a create does not choose a key the server assigns', () => {
  const CHOSEN = /not the caller's to choose/
  const RULED  = `
model User {
  id    String @id @default(uuid())
  name  String?
  slug  String? @unique
  pets  Pet[]
  @@gate(4.4.4.5)
}
model Pet {
  id      Int     @id
  name    String?
  userId  String?
  user    User?   @relation(fields: [userId], references: [id])
  @@gate(4.4.4.5)
}
model Page {
  slug  String @id
  @@gate(4.4.4.5)
}
model Seat {
  row  Int
  col  Int
  @@id([row, col])
  @@gate(4.4.4.5)
}
model Settings {
  id    String @id @default("app")
  name  String?
  @@gate(4.4.4.5)
}
model Draft {
  id       String @id @default(uuid())
  version  Int    @version
  @@sync(server)
  @@gate(4.4.4.5)
}`
  let root: any, me: any

  beforeEach(async () => {
    root = await createClient({ schema: RULED, db: ':memory:' })
    me   = root.$setAuth({ id: 'me', role: 'user' })
    await root.asSystem().user.create({ data: { id: 'kept', name: 'a', slug: 's' } })
  })

  test('by create, createMany, upsert or a nested create', async () => {
    await expect(me.user.create({ data: { id: 'mine' } })).rejects.toThrow(CHOSEN)
    await expect(me.pet.create({ data: { id: 5 } })).rejects.toThrow(CHOSEN)
    await expect(me.pet.createMany({ data: [{ name: 'a' }, { id: 5 }] })).rejects.toThrow(CHOSEN)
    await expect(me.user.upsert({ where: { id: 'mine' }, create: { id: 'mine' }, update: { name: 'b' } })).rejects.toThrow(CHOSEN)
    await expect(me.user.create({ data: { name: 'b', pets: { create: [{ id: 5 }] } } })).rejects.toThrow(CHOSEN)
    expect(await root.asSystem().pet.count({})).toBe(0)
  })

  test('and one that leaves it out is given one', async () => {
    expect((await me.user.create({ data: { name: 'b' } })).id).toHaveLength(36)
    expect((await me.pet.create({ data: { name: 'b' } })).id).toBe(1)
  })

  test('the application says so on the call, or is asSystem()', async () => {
    expect((await me.user.create({ data: { id: 'mine' }, system: ['id'] })).id).toBe('mine')
    expect((await root.asSystem().pet.create({ data: { id: 5 } })).id).toBe(5)
  })

  test('an upsert over a row that exists is an update', async () => {
    expect((await me.user.upsert({ where: { id: 'kept' }, create: { id: 'kept' }, update: { name: 'b' } })).name).toBe('b')
    await me.user.upsertMany({ data: [{ id: 'kept', name: 'c' }] })
    expect((await me.user.findUnique({ where: { id: 'kept' } })).name).toBe('c')
    await expect(me.user.upsertMany({ data: [{ id: 'kept', name: 'd' }, { id: 'mine', name: 'd' }] })).rejects.toThrow(CHOSEN)
    expect((await me.user.findUnique({ where: { id: 'kept' } })).name).toBe('c')
    await me.user.upsertMany({ data: [{ slug: 'new', name: 'e' }], conflictTarget: ['slug'] })
    expect(await me.user.count({ where: { slug: 'new' } })).toBe(1)
  })

  test('a key only the caller can make is theirs to state', async () => {
    expect((await me.page.create({ data: { slug: 'about' } })).slug).toBe('about')
    expect((await me.seat.create({ data: { row: 1, col: 2 } })).col).toBe(2)
    expect((await me.draft.create({ data: { id: 'offline' } })).id).toBe('offline')
  })

  test('a one-row model may state its constant', async () => {
    expect((await me.settings.create({ data: { id: 'app' } })).id).toBe('app')
    await expect(me.settings.create({ data: { id: 'other' } })).rejects.toThrow(CHOSEN)
  })
})
