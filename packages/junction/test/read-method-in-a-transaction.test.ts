// the client a `read: true` method is handed refuses writes, but not once a
// transaction hands the method the raw client (FJS-D581, AGENTS.md "refused with a 500").
import { test, expect, afterEach } from 'bun:test'
import { J, mkApp, http, ws, stopAll } from './request-path-kit.ts'
afterEach(stopAll)

const SCHEMA = `
  model Order {
    id     Int    @id @default(autoincrement())
    status String
    @@gate(0.4.4.4)
  }`
const SESSION = { id: '5', userType: 'user', role: 'member', verifiedAt: 'x', activatedAt: 'x' }
const add = (db: any) => db.order.create({ data: { status: 'x' } })

async function setup(body: () => Promise<unknown>, transactional?: string[]) {
  const { db, port } = await mkApp({
    schema: SCHEMA,
    services: [J.createService({
      name: 'orders', model: 'Order', ...(transactional ? { transactional } : {}),
      methods: ['find', { method: 'peek', read: true, gate: 4 }, { method: 'plain', read: true, gate: 4 },
        { method: 'look', read: true, gate: 4 }, { method: 'walk', read: true, gate: 4 }, { method: 'pay', gate: 4 }],
      peek:  body,
      plain: () => add(J.$.db),                                                           // control: refused today
      look:  () => J.$.db.$transaction(async (tx: any) => ({ n: await tx.order.count() })), // control: a read in a tx
      walk:  () => J.$.db.$setAuth(SESSION).$transaction((tx: any) => add(tx)),         // control: listed way past
      pay:   body,                                                                        // control: undeclared, writes
    } as any)],
  })
  const rows = () => db.asSystem().order.count()
  const post = (m: string, headers: any = {}) => http(port, 'POST', '/orders', { token: 'u5', body: {}, headers: { 'x-service-method': m, ...headers } })
  return { port, rows, post }
}

async function check(body: () => Promise<unknown>, transactional?: string[]) {
  const { port, rows, post } = await setup(body, transactional)
  const s = await ws(port, 'u5')

  // Controls: the guard works on the ordinary path, reads and the documented way past still work.
  const plain = await post('plain')
  expect(plain.status).toBe(500)
  expect(await rows()).toBe(0)
  const look = await post('look')
  expect(look.status).toBe(200)
  expect(look.json.n ?? look.json.data?.n).toBe(0)
  expect((await post('walk')).status).toBe(200)
  expect(await rows()).toBe(1)
  expect((await post('pay')).status).toBe(200)
  expect(await rows()).toBe(2)

  // The bug: the same write inside a declared read, through a transaction.
  const a = await post('peek', { 'idempotency-key': 'k1' })
  const b = await post('peek', { 'idempotency-key': 'k1' })   // a signed-in retry
  const w = await s.call('orders', 'peek', {})
  const got = { http: a.status, retry: b.status, ws: w.error?.status ?? w.error?.code ?? w.type, written: (await rows()) - 2 }
  console.log(JSON.stringify(got), a.text.slice(0, 200), JSON.stringify(w).slice(0, 200))
  expect(got).toEqual({ http: 500, retry: 500, ws: 500, written: 0 })
}

test('form a: $.db.$transaction(tx => tx.order.create()) in a read: true method is refused', () =>
  check(() => J.$.db.$transaction((tx: any) => add(tx))), 20000)

test('form b: $.db.order.create() in a read: true method of a transactional service is refused', () =>
  check(() => add(J.$.db), ['peek']), 20000)
