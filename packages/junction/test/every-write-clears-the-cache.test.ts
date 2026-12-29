import { test, expect, afterEach, afterAll } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { J, mkApp, http, ws, sleep, stopAll } from './request-path-kit.ts'

const dir = mkdtempSync(join(tmpdir(), 'jhunt-cache-'))
afterEach(stopAll)
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const T = 20_000
const get = (port: number, path: string) => http(port, 'GET', path, { token: 'u5' })

test('form a: restore clears the service cache', async () => {
  const { db, port } = await mkApp({
    schema: `model Post { id Int @id @default(autoincrement())  title String  deletedAt DateTime?  @@softDelete }`,
    services: [J.createService({ name: 'posts', model: 'Post', cache: true })],
  })
  await db.asSystem().post.create({ data: { title: 'one' } })
  expect((await get(port, '/posts')).json.total).toBe(1)
  // control: remove does clear it
  expect((await http(port, 'DELETE', '/posts/1', { token: 'u5' })).status).toBe(200)
  expect((await get(port, '/posts')).json.total).toBe(0)

  const s = await ws(port, 'u5')
  const r = await s.call('posts', 'restore', null, { id: 1 })
  expect(r.error).toBeUndefined()
  expect(await db.asSystem().post.count()).toBe(1)          // the row is back
  expect((await get(port, '/posts')).json.total).toBe(1)    // and the list says so
}, T)

test('form b: a custom method that writes clears the service cache', async () => {
  const { db, port } = await mkApp({
    schema: `model Post { id Int @id @default(autoincrement())  status String @default("draft") }`,
    services: [J.createService({
      name: 'posts', model: 'Post', cache: true,
      methods: ['get', 'patch', 'publish'],
      async publish(ctx: any) { return J.$.db.post.update({ where: { id: Number(ctx.id) }, data: { status: 'live' } }) },
    })],
  })
  await db.asSystem().post.create({ data: {} })
  expect((await get(port, '/posts/1')).json.status).toBe('draft')
  // control: the same change through patch is seen at once
  await http(port, 'PATCH', '/posts/1', { token: 'u5', body: { status: 'review' } })
  expect((await get(port, '/posts/1')).json.status).toBe('review')

  const p = await http(port, 'POST', '/posts/1', { token: 'u5', body: {}, headers: { 'X-Service-Method': 'publish' } })
  expect(p.status).toBeLessThan(300)
  expect((await db.asSystem().post.findUnique({ where: { id: 1 } })).status).toBe('live')
  expect((await get(port, '/posts/1')).json.status).toBe('live')
}, T)

test('form c: a write that stands though a later after hook threw clears the service cache', async () => {
  const { db, port } = await mkApp({
    schema: `model Order { id Int @id @default(autoincrement())  status String }`,
    services: [J.createService({
      name: 'orders', model: 'Order', cache: true,
      hooks: { after: { patch: [() => { throw new Error('mailer down') }] } },
    })],
  })
  await db.asSystem().order.create({ data: { status: 'old' } })
  expect((await get(port, '/orders/1')).json.status).toBe('old')
  const p = await http(port, 'PATCH', '/orders/1', { token: 'u5', body: { status: 'new' } })
  expect(p.status).toBe(500)
  expect(p.text).toContain('"committed":true')              // the caller is told to re-read
  expect((await db.asSystem().order.findUnique({ where: { id: 1 } })).status).toBe('new')
  expect((await get(port, '/orders/1')).json.status).toBe('new')
}, T)

test('form d: a write inside a transaction clears the service cache at the commit', async () => {
  let wrote!: () => void, go!: () => void
  const written = new Promise<void>(r => { wrote = r }), release = new Promise<void>(r => { go = r })
  const { app, db, port } = await mkApp({
    client: { db: join(dir, 'd.db') },
    schema: `model Post { id Int @id @default(autoincrement())  title String }`,
    services: [
      J.createService({ name: 'posts', model: 'Post', cache: true }),
      J.createService({
        name: 'jobs', model: null, transactional: true, methods: ['run'],
        async run() {
          await app.service('posts').create({ title: 'one' })
          wrote(); await release
          return { ok: true }
        },
      }),
    ],
  })
  const run = http(port, 'POST', '/jobs', { token: 'u5', body: {}, headers: { 'X-Service-Method': 'run' } })
  await Promise.race([written, run.then(r => { throw new Error('run ended early: ' + r.text) })])
  // control: another caller does not see the open transaction
  expect((await get(port, '/posts')).json.total).toBe(0)
  go()
  expect((await run).status).toBeLessThan(300)
  expect(await db.asSystem().post.count()).toBe(1)          // committed
  expect((await get(port, '/posts')).json.total).toBe(1)
}, T)

test('form e: a read inside a transaction that rolls back leaves nothing in the service cache', async () => {
  let inside: any
  const { app, db, port } = await mkApp({
    schema: `model Line { id Int @id @default(autoincrement())  name String }`,
    services: [
      J.createService({ name: 'lines', model: 'Line', cache: true }),
      J.createService({
        name: 'orders', model: null, transactional: true, methods: ['go'],
        async go() {
          const lines = app.service('lines')
          const row = await lines.create({ name: 'phantom' })
          inside = { get: await lines.get(row.id), find: await lines.find({}) }
          throw new Error('refused')
        },
      }),
    ],
  })
  const r = await http(port, 'POST', '/orders', { token: 'u5', body: {}, headers: { 'X-Service-Method': 'go' } })
  expect(r.status).toBe(500)
  expect(inside.get.name).toBe('phantom')                   // control: the transaction reads its own write
  expect(inside.find.data.length).toBe(1)
  expect(await db.asSystem().line.count()).toBe(0)          // rolled back
  const list = await get(port, '/lines'), one = await get(port, '/lines/1')
  expect({ total: list.json.total, one: one.status }).toEqual({ total: 0, one: 404 })
}, T)
