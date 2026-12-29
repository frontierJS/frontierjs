import { test, expect, afterEach } from 'bun:test'
import { J, mkApp, http, ws, stopAll } from './request-path-kit.ts'
afterEach(stopAll)

const SCHEMA = `
  enum PostStatus { draft live }
  model Post {
    id     Int @id @default(autoincrement())
    orgId  Int
    title  String
    status PostStatus @default(draft)
    deletedAt DateTime?
    @@softDelete
    @@gate(4.4.4.4)
    @@transitions(status, pub: draft -> live)
  }`

// Every call to the service is scoped to the caller's org through ctx.query,
// "FILTERS ONLY — which records. Becomes the WHERE clause" (core/context.ts).
const ORG_OF: Record<string, number> = { 5: 1, 6: 2 }
const scopeToOrg = (c: any) => { c.query = { ...c.query, orgId: ORG_OF[c.user.id] } }

const ORG1 = 'u5'
const ORG2 = 'u6'
const pub  = (token: string) => ({ token, body: {}, headers: { 'x-service-method': 'pub' } })

/** Rows 1..n all belong to org 2. */
async function app(n: number) {
  const { db, port } = await mkApp({ schema: SCHEMA, services: [
    J.createService({ name: 'posts', model: 'Post', hooks: { before: { all: [scopeToOrg] } } }),
  ] })
  const sys = db.asSystem()
  for (let i = 0; i < n; i++) await sys.post.create({ data: { orgId: 2, title: 't' } })
  return { port, row: (id: number) => sys.post.findFirst({ where: { id } }) }
}

/** The declarations are right: the reads hide org 2's row from org 1 and show it to org 2. */
async function controls(port: number, id: number) {
  expect((await http(port, 'GET', `/posts/${id}`, { token: ORG1 })).status).toBe(404)
  expect((await http(port, 'GET', '/posts', { token: ORG1 })).json.data).toEqual([])
  expect((await http(port, 'GET', `/posts/${id}`, { token: ORG2 })).status).toBe(200)
}

test('form a: a declared move applies the filters on the call, over HTTP and WebSocket', async () => {
  const { port, row } = await app(4)
  await controls(port, 1)
  // Control: the org that owns the row makes the move.
  expect((await http(port, 'POST', '/posts/1', pub(ORG2))).status).toBe(200)
  expect((await row(1)).status).toBe('live')

  const h = await http(port, 'POST', '/posts/2', pub(ORG1))
  const s = await ws(port, ORG1)
  expect((await s.call('posts', 'get', null, { id: 3 })).error?.status).toBe(404)
  const w = await s.call('posts', 'pub', null, { id: 3 })
  // The caller's own filter, on a row they may see: get answers 404 for it.
  expect((await http(port, 'GET', '/posts/4?title=nomatch', { token: ORG2 })).status).toBe(404)
  const own = await http(port, 'POST', '/posts/4?title=nomatch', pub(ORG2))

  expect({
    http: h.status,   httpRow: (await row(2)).status,
    ws: w.error?.status ?? w.type, wsRow: (await row(3)).status,
    own: own.status,  ownRow: (await row(4)).status,
  }).toEqual({ http: 404, httpRow: 'draft', ws: 404, wsRow: 'draft', own: 404, ownRow: 'draft' })
})

test('form b: patch, update, remove and restore by id apply the filters on the call', async () => {
  const { port, row } = await app(5)
  await controls(port, 1)
  // Control: the org that owns the row writes it.
  expect((await http(port, 'PATCH', '/posts/1', { token: ORG2, body: { title: 'mine' } })).status).toBe(200)
  expect((await row(1)).title).toBe('mine')

  const patch  = await http(port, 'PATCH',  '/posts/2', { token: ORG1, body: { title: 'taken' } })
  const put    = await http(port, 'PUT',    '/posts/3', { token: ORG1, body: { title: 'taken' } })
  const remove = await http(port, 'DELETE', '/posts/4', { token: ORG1 })
  expect((await http(port, 'DELETE', '/posts/5', { token: ORG2 })).status).toBe(200)
  const restore = await http(port, 'POST', '/posts/5', { token: ORG1, body: {}, headers: { 'x-service-method': 'restore' } })

  expect({
    patch: patch.status, patched: (await row(2)).title,
    put: put.status,     put_: (await row(3)).title,
    remove: remove.status, kept: (await row(4)) != null,
    restore: restore.status, undeleted: (await row(5)) != null,
  }).toEqual({ patch: 404, patched: 't', put: 404, put_: 't', remove: 404, kept: true, restore: 404, undeleted: false })
})
