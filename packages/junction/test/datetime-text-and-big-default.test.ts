import { test, expect, afterEach } from 'bun:test'
import { J, mkApp, http, ws, stopAll } from './request-path-kit.ts'
afterEach(stopAll)

test('form a: a valid ISO datetime is written to a String @datetime column through a service', async () => {
  const { db, port } = await mkApp({
    schema: `
      model Thing {
        id   Int       @id @default(autoincrement())
        name String?
        at   String?   @datetime
        dt   DateTime?
        @@gate(1.4.4.5)
      }`,
    services: [J.createService({ name: 'things', model: 'Thing' })],
  })
  const at = '2026-01-01T10:00:00Z'
  // Controls: the service writes the model, a DateTime column takes the same
  // text, a bad value is refused, and the Data boundary stores this value.
  const dt = await http(port, 'POST', '/things', { token: 'u5', body: { name: 'q', dt: at } })
  expect(dt.status).toBe(201)
  expect(new Date(dt.json.dt).getTime()).toBe(Date.parse(at))
  expect((await http(port, 'POST', '/things', { token: 'u5', body: { at: 'nope' } })).status).toBe(400)
  expect((await db.asSystem().thing.create({ data: { at } })).at).toBe(at)

  const sock = await ws(port, 'u5')
  const post  = await http(port, 'POST', '/things', { token: 'u5', body: { at } })
  const patch = await http(port, 'PATCH', `/things/${dt.json.id}`, { token: 'u5', body: { at } })
  const wsNew = await sock.call('things', 'create', { at })
  sock.close()
  expect({
    post:  [post.status,  post.json.at  ?? post.json.detail],
    patch: [patch.status, patch.json.at ?? patch.json.detail],
    ws:    wsNew.result?.at ?? wsNew.error?.detail,
  }).toEqual({ post: [201, at], patch: [200, at], ws: at })
})

test('form b: an Int @big with a literal default is filled in when the caller leaves it out', async () => {
  const { db, port } = await mkApp({
    schema: `
      model Wide {
        id   Int    @id @default(autoincrement())
        name String
        big  Int    @big @default(5)
        opt  Int?   @big @default(7)
        @@gate(1.4.4.5)
      }`,
    services: [J.createService({ name: 'wides', model: 'Wide' })],
  })
  // Controls: the create works when the columns are sent, and through db.
  const sent = await http(port, 'POST', '/wides', { token: 'u5', body: { name: 'q', big: '1', opt: '2' } })
  expect([sent.status, sent.json.big, sent.json.opt]).toEqual([201, '1', '2'])
  const direct = await db.asSystem().wide.create({ data: { name: 'q' } })
  expect([direct.big, direct.opt]).toEqual(['5', '7'])

  const sock = await ws(port, 'u5')
  const post  = await http(port, 'POST', '/wides', { token: 'u5', body: { name: 'q' } })
  const wsNew = await sock.call('wides', 'create', { name: 'q' })
  sock.close()
  expect({
    post: [post.status, post.json.big ?? post.json.detail, post.json.opt],
    ws:   [wsNew.result?.big ?? wsNew.error?.detail, wsNew.result?.opt],
  }).toEqual({ post: [201, '5', '7'], ws: ['5', '7'] })
})
