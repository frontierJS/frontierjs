// related rows loaded by a write ride its broadcast ungraded.
import { test, expect, afterEach } from 'bun:test'
import { J, mkApp, http, ws, sleep, stopAll } from './request-path-kit.ts'
afterEach(stopAll)

const joinAll = (app: any, conn: any) => {
  for (const n of ['orders', 'opens', 'products']) app.channel(n).join(conn)
}
/** Wait up to 2s for this socket to hold `n` broadcast frames. */
async function until(s: any, n: number) {
  for (let i = 0; i < 200 && s.events.length < n; i++) await sleep(10)
  expect(s.events.length).toBe(n)
  return s.events.at(-1)
}

// ── form a: the related model's GATE, on the background tap and on a service call ──
const GATED = `
  model Customer {
    id     Int    @id @default(autoincrement())
    name   String
    ssn    String
    orders Order[]
    @@gate(5.5.5.5)
  }
  model Order {
    id         Int    @id @default(autoincrement())
    status     String @default("pending")
    customerId Int
    customer   Customer @relation(fields: [customerId], references: [id])
    @@gate(1.4.4.5)
  }`
test('form a: a related row above the reader\'s gate is not in the frame (admin PATCH, and an asSystem() write with include)', async () => {
  const { db, port } = await mkApp({
    schema: GATED, join: joinAll,
    services: [J.createService({ name: 'orders', model: 'Order', channel: 'orders' })],
  })
  await db.asSystem().customer.create({ data: { name: 'Ann', ssn: 'SSN-SECRET' } })
  await db.asSystem().order.create({ data: { customerId: 1 } }); await sleep(100)
  const s5 = await ws(port, 'u5')

  // control: u5 may read the order and may not read its customer
  expect((await http(port, 'GET', '/orders/1', { token: 'u5' })).status).toBe(200)
  expect((await http(port, 'GET', '/orders/1?$populate=customer', { token: 'u5' })).status).toBe(403)
  // control: a write that loads nothing announces the bare order
  await http(port, 'PATCH', '/orders/1', { token: 'admin', body: { status: 'a' } })
  const plain = await until(s5, 1)
  expect(plain.data.status).toBe('a')
  expect(JSON.stringify(plain)).not.toContain('SSN-SECRET')

  // service call: the writer may read the customer and is answered it
  const p = await http(port, 'PATCH', '/orders/1?$populate=customer', { token: 'admin', body: { status: 'b' } })
  expect(p.status).toBe(200)
  expect(p.text).toContain('SSN-SECRET')
  const viaCall = await until(s5, 2)
  expect(viaCall.data.status).toBe('b')

  // background write: no service call at all
  await db.asSystem().order.update({ where: { id: 1 }, data: { status: 'c' }, include: { customer: true } })
  const viaTap = await until(s5, 3)
  expect(viaTap.data.status).toBe('c')

  expect({ viaCall: JSON.stringify(viaCall).includes('SSN-SECRET'), viaTap: JSON.stringify(viaTap).includes('SSN-SECRET') })
    .toEqual({ viaCall: false, viaTap: false })
}, 20000)

// ── form b: the related model's ROW POLICY, two ordinary users ──
const POLICIED = `
  model Open {
    id   Int    @id @default(autoincrement())
    type String @default("x")
    subs Sub[]
    @@gate(1.4.4.5)
  }
  model Sub {
    id      Int    @id @default(autoincrement())
    name    String
    ownerId Int
    openId  Int
    open    Open   @relation(fields: [openId], references: [id])
    @@gate(1.4.4.5)
    @@allow(all, ownerId == auth().id)
  }`
test('form b: a related row the reader\'s @@allow hides is not in the frame (PATCH, PUT, POST and WebSocket patch)', async () => {
  const { db, port } = await mkApp({
    schema: POLICIED, join: joinAll,
    services: [J.createService({ name: 'opens', model: 'Open', channel: 'opens' })],
  })
  await db.asSystem().open.create({ data: {} })
  await db.asSystem().sub.create({ data: { name: 'SUBSECRET', ownerId: 5, openId: 1 } }); await sleep(100)
  const s5 = await ws(port, 'u5'), s6 = await ws(port, 'u6')
  const q = '/opens/1?$populate=subs'

  // control: the same relation, read by each caller
  expect((await http(port, 'GET', q, { token: 'u5' })).json.subs.map((r: any) => r.name)).toEqual(['SUBSECRET'])
  expect((await http(port, 'GET', q, { token: 'u6' })).json.subs).toEqual([])

  const leaked: string[] = []
  const look = async (verb: string, n: number) => {
    const f = await until(s6, n)
    if (JSON.stringify(f).includes('SUBSECRET')) leaked.push(verb)
  }
  expect((await http(port, 'PATCH', q, { token: 'u5', body: { type: 'a' } })).status).toBe(200)
  await look('PATCH', 1)
  expect((await http(port, 'PUT', q, { token: 'u5', body: { type: 'b' } })).status).toBe(200)
  await look('PUT', 2)
  const w = await s5.call('opens', 'patch', { type: 'c' }, { id: 1, query: { $populate: 'subs' } })
  expect(JSON.stringify(w.result)).toContain('SUBSECRET')   // the writer's own answer keeps it
  await look('WS patch', 3)
  // POST with the related row created in the same body
  const c = await http(port, 'POST', '/opens?$populate=subs', { token: 'u5', body: { type: 'd', subs: { create: [{ name: 'SUBSECRET', ownerId: 5 }] } } })
  expect(c.status).toBe(201)
  expect(c.text).toContain('SUBSECRET')
  await look('POST', 4)
  expect(leaked).toEqual([])
}, 20000)

// ── form c: an OPEN parent, so nothing is graded at all, and a socket with no session ──
const OPEN = `
  model Supplier {
    id       Int    @id @default(autoincrement())
    margin   Int
    products Product[]
    @@gate(5.5.5.5)
  }
  model Product {
    id         Int    @id @default(autoincrement())
    name       String
    supplierId Int
    supplier   Supplier @relation(fields: [supplierId], references: [id])
    @@gate(0.4.4.5)
  }`
test('form c: an anonymous socket on an open model is not sent the gated related row', async () => {
  const { db, port } = await mkApp({
    schema: OPEN, join: joinAll,
    services: [J.createService({ name: 'products', model: 'Product', channel: 'products' })],
  })
  await db.asSystem().supplier.create({ data: { margin: 424242 } })
  await db.asSystem().product.create({ data: { name: 'p', supplierId: 1 } }); await sleep(100)
  const anon = await ws(port), adm = await ws(port, 'admin')
  expect((await http(port, 'GET', '/products/1')).status).toBe(200)
  const refused = await http(port, 'GET', '/products/1?$populate=supplier')
  expect([401, 403]).toContain(refused.status)

  expect((await http(port, 'PATCH', '/products/1?$populate=supplier', { token: 'admin', body: { name: 'q' } })).status).toBe(200)
  const viaHttp = await until(anon, 1)
  await adm.call('products', 'patch', { name: 'r' }, { id: 1, query: { $populate: 'supplier' } })
  const viaWs = await until(anon, 2)
  expect([viaHttp.data.name, viaWs.data.name]).toEqual(['q', 'r'])
  expect({ http: viaHttp.data.supplier, ws: viaWs.data.supplier }).toEqual({ http: undefined, ws: undefined })
}, 20000)
