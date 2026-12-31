import { test, expect, afterEach } from 'bun:test'
import { createSchema, v } from '../src/core/schema.ts'
import { J, mkApp, http, stopAll } from './request-path-kit.ts'
afterEach(stopAll)

const MODEL = `
  model Thing {
    id    Int     @id @default(autoincrement())
    name  String?
    note  String? @default("hi")
    role  String? @default("user")
    kind  String  @default("plain")
    @@gate(1.4.4.5)
  }`

const things = (hooks = {}) => J.createService({ name: 'things', model: 'Thing', hooks })

async function post(body: object) {
  const { db, port } = await mkApp({ schema: MODEL, services: [things()] })
  const res = await http(port, 'POST', '/things', { token: 'u5', body })
  return { res, db }
}

test('POST with an explicit null stores null on a nullable column with a default', async () => {
  const { res, db } = await post({ name: 'a', note: null })
  const direct = await db.asSystem().thing.create({ data: { name: 'd', note: null } })
  expect([res.status, res.json.note, direct.note]).toEqual([201, null, null])
})

test('an absent key takes the default through the service and the client alike, and a stated one wins', async () => {
  const absent = await post({ name: 'a' })
  const stated = await post({ name: 'a', note: 'x' })
  const direct = await absent.db.asSystem().thing.create({ data: { name: 'd' } })
  expect([absent.res.json.note, absent.res.json.kind, direct.note, direct.kind, stated.res.json.note])
    .toEqual(['hi', 'plain', 'hi', 'plain', 'x'])
})

test('an explicit null on a non-nullable field with a default still takes the default', () => {
  const schema = createSchema({ role: v.string({ default: 'user' }) })
  expect(schema.parse({ role: null })).toEqual({ role: 'user' })
})

const Full = () => createSchema({ role: v.string({ default: 'user', nullable: true }), name: v.string() })

const patchThrough = async (schema: ReturnType<typeof Full>, body: unknown) => {
  const { db, port } = await mkApp({
    schema: MODEL, services: [things({ before: { patch: [schema.partial().hook()] } })],
  })
  const row = await db.asSystem().thing.create({ data: { name: 'a', role: 'admin' } })
  const res = await http(port, 'PATCH', `/things/${row.id}`, { token: 'u5', body })
  return { status: res.status, role: res.json.role }
}

test('a rename validated by partial() leaves the stored role alone', async () => {
  expect(await patchThrough(Full(), { name: 'x' })).toEqual({ status: 200, role: 'admin' })
})

test('partial() adds no default for an absent key and keeps an explicit null', () => {
  expect(Full().partial().parse({})).toEqual({})
  expect(Full().partial().parse({ role: null })).toEqual({ role: null })
})

test('partial() of a schema with no default leaves the stored role alone', async () => {
  const bare = createSchema({ role: v.string({ nullable: true }), name: v.string() })
  expect(await patchThrough(bare, { name: 'x' })).toEqual({ status: 200, role: 'admin' })
})
