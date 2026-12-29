import { test, expect, afterEach } from 'bun:test'
import { J, mkApp, http, stopAll } from './request-path-kit.ts'
afterEach(stopAll)

const SCHEMA = `
  model Order {
    id     Int    @id @default(autoincrement())
    shop   String
    status String
    @@gate(0.4.4.5)
  }`

async function start(cache: any, hook: (ctx: any) => void, more: any = {}) {
  const app = await mkApp({ schema: SCHEMA, services: [
    J.createService({ name: 'orders', model: 'Order', cache, hooks: { before: { find: [hook], get: [hook] } }, ...more }),
  ] })
  for (const shop of ['s1', 'public']) await app.db.asSystem().order.create({ data: { shop, status: 'a' } })
  return app
}
const from = (port: number, path: string, shop?: string) =>
  http(port, 'GET', path, shop ? { headers: { 'x-shop': shop } } : {})
const shops = (r: any) => [r.json?.data ?? r.json].flat().map((o: any) => o?.shop).filter(Boolean)

// The hook decides the shop; whatever the caller typed is overwritten.
const scope = (ctx: any) => { ctx.query.shop = ctx.caller?.headers?.['x-shop'] ?? 'public' }

test('a caller who types the filter a hook sets is not answered from the scoped entry', async () => {
  const run = async (cache: boolean) => {
    const { port } = await start(cache, scope)
    const warm  = shops(await from(port, '/orders', 's1'))
    const typed = shops(await from(port, '/orders?shop=s1'))
    await from(port, '/orders/1', 's1')
    const byId  = (await from(port, '/orders/1?shop=s1')).status
    return { warm, typed, byId }
  }
  const right = { warm: ['s1'], typed: ['public'], byId: 404 }
  expect(await run(false)).toEqual(right)
  expect(await run(true)).toEqual(right)
})

test('a hook that refuses the call still refuses it on a warm cache', async () => {
  const refuse = (ctx: any) => { if (!ctx.caller?.headers?.['x-shop']) throw new J.Forbidden('no shop') }
  const run = async (cache: boolean) => {
    const { port } = await start(cache, refuse)
    return { warm: (await from(port, '/orders', 's1')).status, bare: (await from(port, '/orders')).status }
  }
  expect(await run(false)).toEqual({ warm: 200, bare: 403 })
  expect(await run(true)).toEqual({ warm: 200, bare: 403 })
})

test('a service a hook scopes is answered from its cache on the second read', async () => {
  const { port, db } = await start(true, scope)
  expect(shops(await from(port, '/orders', 's1'))).toEqual(['s1'])
  await db.asSystem().order.create({ data: { shop: 's1', status: 'b' } })
  expect(shops(await from(port, '/orders', 's1'))).toEqual(['s1'])
})

test('an answer is kept under the call it was asked with, whatever the body writes to the query', async () => {
  const { port } = await start(true, () => {}, {
    async find(ctx: any) { const shop = ctx.query.shop ?? 'none'; ctx.query.shop = 's2'; return [{ id: 1, shop, status: 'a' }] },
  })
  expect(shops(await from(port, '/orders?shop=s1'))).toEqual(['s1'])
  expect(shops(await from(port, '/orders?shop=s2'))).toEqual(['s2'])
})

test('a hook added after the service was built still refuses on a warm cache', async () => {
  const { app, port } = await start(true, () => {})
  app.services.get('orders').hooks({ validated: { find: [(ctx: any) => {
    if (!ctx.caller?.headers?.['x-shop']) throw new J.Forbidden('no shop')
  }] } })
  expect((await from(port, '/orders', 's1')).status).toBe(200)
  expect((await from(port, '/orders')).status).toBe(403)
})
