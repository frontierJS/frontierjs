import { test, expect, afterEach } from 'bun:test'
import { J, mkApp, http, ws, stopAll, tokenOf } from './request-path-kit.ts'
afterEach(stopAll)

// The read gate admits a guest (0); the row rule is what keeps a private row private.
const SCHEMA = `
  model Order {
    id      Int     @id @default(autoincrement())
    ownerId String?
    status  String  @default("pending")
    pub     Boolean @default(false)
    @@gate(0.4.4.5)
    @@allow(read, pub || ownerId == auth().id)
    @@allow(write, ownerId == auth().id)
  }`
const UUID = '7d1f0c1e-aaaa-4bbb-8ccc-000000000001'
const alice = tokenOf({ id: UUID })

async function start(cache: boolean) {
  const { db, port } = await mkApp({
    schema: SCHEMA,
    services: [J.createService({ name: 'orders', model: 'Order', cache })],
  })
  await db.asSystem().order.create({ data: { ownerId: '5', status: 'draft' } })   // id 1
  await db.asSystem().order.create({ data: { ownerId: UUID, status: 'alice' } })  // id 2
  return { port, db }
}
const get = (port: number, path: string, token?: string) => http(port, 'GET', path, { token })
/** The private rows' owners an answer carries, whatever its shape. */
const owners = (body: any) => {
  const rows = Array.isArray(body?.data) ? body.data : [body?.data ?? body]
  return rows.map((r: any) => r?.ownerId).filter((o: any) => o != null)
}

test('form a: a guest is never answered with a signed-in caller\'s cached rows (HTTP and WebSocket)', async () => {
  // Controls. The declarations are right: on a warm cache the plain call refuses
  // the guest and another user, and with no cache the forged one finds nothing.
  const { port: bare } = await start(false)
  expect(owners((await get(bare, '/orders/1:uid=5')).json)).toEqual([])
  expect(owners((await get(bare, '/orders?:uid=5')).json)).toEqual([])

  const { port } = await start(true)
  const warm = async () => {
    expect(owners((await get(port, '/orders/1', 'u5')).json)).toEqual(['5'])
    expect(owners((await get(port, '/orders', 'u5')).json)).toEqual(['5'])
    expect(owners((await get(port, '/orders/2', alice)).json)).toEqual([UUID])
  }
  await warm()
  expect((await get(port, '/orders/1')).status).toBe(404)
  expect((await get(port, '/orders/1', 'u6')).status).toBe(404)
  expect(owners((await get(port, '/orders')).json)).toEqual([])
  expect(owners((await get(port, '/orders', 'u6')).json)).toEqual([])

  const guest = await ws(port)
  const wsGet  = await guest.call('orders', 'get', null, { id: '1:uid=5' })
  const wsFind = await guest.call('orders', 'find', null, { query: { ':uid': 5 } })
  const seen = {
    'GET /orders/1:uid=5':       owners((await get(port, '/orders/1:uid=5')).json),
    'GET /orders?:uid=5':        owners((await get(port, '/orders?:uid=5')).json),
    'GET /orders/2:uid=<uuid>':  owners((await get(port, `/orders/2:uid=${UUID}`)).json),
    'ws get 1:uid=5':            owners(wsGet.result),
    'ws find {":uid":5}':        owners(wsFind.result),
  }
  expect(seen).toEqual({
    'GET /orders/1:uid=5':       [],
    'GET /orders?:uid=5':        [],
    'GET /orders/2:uid=<uuid>':  [],
    'ws get 1:uid=5':            [],
    'ws find {":uid":5}':        [],
  })
}, 20_000)

test('form b: nor through a percent-encoded id, or a filter spelled into a query key', async () => {
  const { port, db } = await start(true)
  expect(owners((await get(port, '/orders/1', 'u5')).json)).toEqual(['5'])
  expect(owners((await get(port, '/orders?status=draft', 'u5')).json)).toEqual(['5'])
  expect(owners((await get(port, '/orders?$limit=10', 'u5')).json)).toEqual(['5'])
  expect(owners((await get(port, '/orders?status=draft')).json)).toEqual([])       // control

  const seen = {
    id:     owners((await get(port, '/orders/1%3Auid=5')).json),
    filter: owners((await get(port, '/orders?status%3D%22draft%22%3Auid=5')).json),
    paged:  owners((await get(port, '/orders?%3A%24%3Dlimit%3D10%3Auid=5')).json),
  }
  expect(seen).toEqual({ id: [], filter: [], paged: [] })

  // Control: the cache still does its job. A row written behind the service's
  // back is not in the same caller's repeated answer, so that answer was a hit.
  await db.asSystem().order.create({ data: { ownerId: '5', status: 'draft' } })
  expect(owners((await get(port, '/orders?status=draft', 'u5')).json)).toEqual(['5'])
}, 20_000)
