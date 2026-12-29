// cache: { keyBy } -- the custom key is used raw: no service name in it.
import { test, expect, afterEach } from 'bun:test'
import { J, mkApp, http, ws, stopAll } from './request-path-kit.ts'
afterEach(stopAll)

const SCHEMA = `
  model Post   { id Int @id @default(autoincrement())  title String   @@gate(0.0.0.0) }
  model Note   { id Int @id @default(autoincrement())  body String    @@gate(0.0.0.0) }`

const seeded = async (caches: Record<string, any>) => {
  const a = await mkApp({
    schema: SCHEMA,
    services: [['posts', 'Post'], ['notes', 'Note']]
      .map(([name, model]) => J.createService({ name, model, ...(caches[name!] ? { cache: caches[name!] } : {}) })),
  })
  const sys = a.db.asSystem()
  await sys.post.create({ data: { title: 'a post' } })
  await sys.note.create({ data: { body: 'a note' } })
  return a
}

test('form a: two services with the documented keyBy do not answer each other\'s rows', async () => {
  const byId = { keyBy: (c: any) => c.id }                     // the CacheDeclaration docstring's own example
  // Control: the default key keeps the services apart.
  const plain = await seeded({ posts: true, notes: true })
  await http(plain.port, 'GET', '/posts/1')
  expect((await http(plain.port, 'GET', '/notes/1')).json).toMatchObject({ body: 'a note' })

  const { port } = await seeded({ posts: byId, notes: byId })
  expect((await http(port, 'GET', '/posts/1')).json).toMatchObject({ title: 'a post' })
  const overHttp = await http(port, 'GET', '/notes/1')
  const overWs   = await (await ws(port)).call('notes', 'get', null, { id: 1 })
  expect(overHttp.status).toBe(200)
  expect(overHttp.json).toEqual({ id: 1, body: 'a note' })      // base: { id: 1, title: 'a post' }
  expect(JSON.stringify(overWs.result)).toContain('a note')
})

test('form b: a write clears the entries of a service with keyBy', async () => {
  const read = async (cache: any) => {
    const { port, db } = await seeded({ posts: cache })
    await http(port, 'GET', '/posts/1')
    // The entry is live: a write behind the cache's back is not seen.
    await db.asSystem().post.update({ where: { id: 1 }, data: { title: 'behind' } })
    expect((await http(port, 'GET', '/posts/1')).json.title).toBe('a post')
    const p = await http(port, 'PATCH', '/posts/1', { body: { title: 'edited' } })
    expect(p.status).toBe(200)
    expect(p.json.title).toBe('edited')
    return (await http(port, 'GET', '/posts/1')).json.title
  }
  expect(await read(true)).toBe('edited')                       // control: cache: true
  expect([
    await read({ keyBy: (c: any) => c.id }),                                    // the docstring's example
    await read({ keyBy: (c: any) => `report:${c.id}:${c.query.format}` }),      // the README's example
  ]).toEqual(['edited', 'edited'])                                              // base: 'a post' twice
})
