/**
 * test/relation-filter-policy.test.ts — a filter or a sort through a relation
 * reads the related model as the caller may (`FJS-4919`).
 *
 * `include` applied the target's policy and gate and `where: { team: { is } }`
 * did not, so a caller whose own read of Team answered nothing recovered a
 * Team column a character at a time from which TASKS came back. Every refusal
 * is paired with a row the same caller may read, because a filter that matched
 * nothing at all would pass the hidden half.
 */

import { describe, test, expect, beforeAll } from 'bun:test'
import { createClient } from '../src/index.js'

const SCHEMA = `
  model User { id Int @id  level Int?  @@auth  @@gate(0) }
  model Team {
    id Int @id  ownerId Int  codename String  tasks Task[]
    @@allow(read, ownerId == auth().id)
  }
  model Vault { id Int @id  body String  tasks Task[]  @@gate(7) }
  model Task {
    id Int @id  title String
    teamId  Int?  team  Team?  @relation(fields: [teamId],  references: [id])
    vaultId Int?  vault Vault? @relation(fields: [vaultId], references: [id])
    notes Note[]  tags Tag[]
    @@gate(0)
  }
  model Note {
    id Int @id  authorId Int  body String  weight Int
    taskId Int  task Task @relation(fields: [taskId], references: [id])
    @@allow(read, authorId == auth().id)
  }
  model Tag { id Int @id  ownerId Int  name String  tasks Task[]  @@allow(read, ownerId == auth().id) }
`

let db: any, me: any, sys: any
const ids = async (p: Promise<any[]>) => (await p).map(r => r.id)
const find = (args: any, c = me) => ids(c.task.findMany(args))

beforeAll(async () => {
  db  = await createClient({ schema: SCHEMA, db: ':memory:' })
  sys = db.asSystem()
  me  = db.$setAuth({ id: 1 })
  // Tasks 1 and 2 hang off rows somebody else owns, task 3 off the caller's own.
  await sys.vault.create({ data: { id: 1, body: 'topsecret' } })
  for (const [id, ownerId, codename] of [[1, 99, 'zebra'], [2, 99, 'falcon'], [3, 1, 'mine']] as const) {
    await sys.team.create({ data: { id, ownerId, codename } })
    await sys.tag.create({ data: { id, ownerId, name: codename } })
    await sys.task.create({ data: { id, title: `t${id}`, teamId: id, vaultId: 1, tags: { connect: { id } } } })
  }
  await sys.note.create({ data: { id: 1, authorId: 99, body: 'private', weight: 5, taskId: 2 } })
  await sys.note.create({ data: { id: 2, authorId: 1,  body: 'public',  weight: 9, taskId: 3 } })
})

describe('a filter through a relation reads what the caller may', () => {
  test('is', async () => {
    expect(await find({ where: { team: { is: { codename: { startsWith: 'fal' } } } } })).toEqual([])
    expect(await find({ where: { team: { is: { codename: { startsWith: 'mi' } } } } })).toEqual([3])
    expect(await find({ where: { team: { is: { codename: { startsWith: 'fal' } } } } }, sys)).toEqual([2])
  })

  test('some, on a has-many and a many-to-many', async () => {
    expect(await find({ where: { notes: { some: { body: 'private' } } } })).toEqual([])
    expect(await find({ where: { notes: { some: { body: 'public' } } } })).toEqual([3])
    expect(await find({ where: { tags: { some: { name: 'falcon' } } } })).toEqual([])
    expect(await find({ where: { tags: { some: { name: 'mine' } } } })).toEqual([3])
  })

  test('isNot, none and every answer the same whatever the hidden row holds', async () => {
    for (const codename of ['falcon', 'nothing'])
      expect(await find({ where: { team: { isNot: { codename } } } })).toEqual([1, 2, 3])
    for (const body of ['private', 'nothing']) {
      expect(await find({ where: { notes: { none:  { body } } } })).toEqual([1, 2, 3])
      expect(await find({ where: { notes: { every: { body } } } })).toEqual([1, 2])
    }
  })

  test('two relations deep, inside NOT, and beside a caller\'s own binds', async () => {
    const deep = (codename: string) => ({ where: { task: { is: { title: { startsWith: 't' }, team: { is: { codename } } } } } })
    expect(await ids(db.$setAuth({ id: 99 }).note.findMany(deep('falcon')))).toEqual([1])
    expect(await ids(me.note.findMany(deep('mine')))).toEqual([2])
    expect(await find({ where: { title: 't2', NOT: { team: { is: { codename: 'falcon' } } } } })).toEqual([2])
  })

  test('count, exists and a write\'s own count', async () => {
    const where = { notes: { some: { body: 'private' } } }
    expect(await me.task.count({ where })).toBe(0)
    expect(await me.task.exists({ where })).toBe(false)
    expect((await me.task.updateMany({ where, data: { title: 'x' } })).count).toBe(0)
  })

  test('a gated target refuses, on a read and on a write, as an include does', async () => {
    const where = { vault: { is: { body: { startsWith: 'top' } } } }
    const denied = { name: 'AccessDeniedError' }
    expect(me.task.findMany({ where })).rejects.toMatchObject(denied)
    expect(me.task.findMany({ where: { OR: [{ id: 1 }, { NOT: where }] } })).rejects.toMatchObject(denied)
    expect(me.task.count({ where })).rejects.toMatchObject(denied)
    expect(me.task.findMany({ orderBy: { vault: { body: 'asc' } } })).rejects.toMatchObject(denied)
    expect(me.task.updateMany({ where, data: { title: 'x' } })).rejects.toMatchObject(denied)
    expect(me.task.deleteMany({ where })).rejects.toMatchObject(denied)
    expect(await find({ where }, db.$setAuth({ id: 1, isSystemAdmin: true }))).toEqual([1, 2, 3])
  })
})

describe('a sort through a relation reads what the caller may', () => {
  test('a to-one: hidden rows sort as null, whichever way it runs', async () => {
    const by = (dir: string) => ({ orderBy: [{ team: { codename: dir } }, { id: 'asc' }] })
    expect(await find(by('asc'), sys)).toEqual([2, 3, 1])
    expect(await find(by('asc'))).toEqual([1, 2, 3])
    expect(await find(by('desc'))).toEqual([3, 1, 2])
  })

  test('an aggregate counts and sums the readable rows', async () => {
    for (const orderBy of [{ notes: { _count: 'desc' } }, { notes: { _sum: { weight: 'desc' } } }, { tags: { _count: 'desc' } }])
      expect(await find({ where: { title: { startsWith: 't' } }, orderBy: [orderBy, { id: 'asc' }], limit: 1 })).toEqual([3])
  })
})

describe('a relation filter beside a relation sort', () => {
  // Both used the alias `t`, so the filter compared the child to itself and
  // answered no rows, and beside an aggregate sort it threw.
  test('the filter still correlates with the outer row', async () => {
    for (const orderBy of [{ team: { codename: 'asc' } }, { notes: { _count: 'asc' } }])
      expect(await find({ where: { notes: { some: { body: 'private' } } }, orderBy }, sys)).toEqual([2])
  })
})

describe('under row tenancy', () => {
  test('a relation sort where both models carry the tenant column (FJS-4920)', async () => {
    const t: any = await createClient({ db: ':memory:', schema: `
      claim orgId
      tenancy { strategy row  column orgId }
      model Team { id Int @id  orgId Int  name String  tasks Task[] }
      model Task { id Int @id  orgId Int  teamId Int  team Team @relation(fields: [teamId], references: [id])  notes Note[] }
      model Note { id Int @id  taskId Int  task Task @relation(fields: [taskId], references: [id]) }
    ` })
    for (const [id, orgId, name] of [[1, 1, 'b'], [2, 1, 'a'], [3, 2, 'c']] as const) {
      await t.asSystem().team.create({ data: { id, orgId, name } })
      await t.asSystem().task.create({ data: { id, orgId, teamId: id } })
      await t.asSystem().note.create({ data: { id, taskId: id } })
    }
    const mine = t.$setAuth({ id: 1, orgId: 1 })
    expect(await ids(mine.task.findMany({ orderBy: { team: { name: 'asc' } } }))).toEqual([2, 1])
    // A delegated outer model: its generated rule names the table, not an alias.
    expect(await ids(mine.note.findMany({ orderBy: { task: { team: { name: 'asc' } } } }))).toEqual([2, 1])
  })
})
