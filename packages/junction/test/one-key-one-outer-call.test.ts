// One keyed request whose service writes through ANOTHER service.
// Promise (README "Idempotency-Key"): "A mutating REQUEST carrying the header executes once",
// "A failed call releases its key. A caller is entitled to retry"; idempotency.ts: "a key names one request".
import { test, expect, afterEach } from 'bun:test'
import { J, mkApp, http, ws, stopAll } from './request-path-kit.ts'
afterEach(stopAll)

const SCHEMA = `
  model Order { id Int @id @default(autoincrement())  title String  @@gate(1.4.4.5) }
  model Line  { id Int @id @default(autoincrement())  orderId Int  sku String  @@gate(1.4.4.5) }`

const writeOrder = (ctx: any) => J.$.db.order.create({ data: { title: ctx.data.title } })
const addLine = (ctx: any, orderId: number, sku: string) => ctx.app.service('lines').create({ orderId, sku })

const boot = (orders: any) => mkApp({
  schema: SCHEMA, channels: {},
  services: [J.createService({ name: 'orders', model: 'Order', ...orders }), J.createService({ name: 'lines', model: 'Line' })],
})
const rows = async (db: any) => ({
  orders: await db.asSystem().order.count(),
  skus: (await db.asSystem().line.findMany({ orderBy: { id: 'asc' } })).map((l: any) => l.sku),
})

/** POST /orders as u5 over one transport; the answer reduced to ok + the http status it carries. */
async function place(port: number, over: 'http' | 'ws', key?: string) {
  if (over === 'http') {
    const r = await http(port, 'POST', '/orders', { token: 'u5', body: { title: 't' }, headers: key ? { 'idempotency-key': key } : {} })
    return { ok: r.status === 201, said: r.text }
  }
  const s = await ws(port, 'u5')
  const f = await s.call('orders', 'create', { title: 't' }, key ? { headers: { 'idempotency-key': key } } : {})
  s.close()
  return { ok: f.type === 'service_result' || (!!f.result && !f.error), said: JSON.stringify(f) }
}

const inMethod = (skus: string[]) => ({
  create: async (ctx: any) => { const o = await writeOrder(ctx); for (const s of skus) await addLine(ctx, o.id, s); return o },
})
const inAfterHook = (skus: string[]) => ({
  hooks: { after: { create: [async (ctx: any) => { for (const s of skus) await addLine(ctx, ctx.result.data.id, s) }] } },
})

async function oneKeyedRequest(orders: any, skus: string[]) {
  const seen: any = {}, want: any = {}
  for (const over of ['http', 'ws'] as const) {
    // control: the same request with no key works, so the app is right
    const plain = await boot(orders)
    const c = await place(plain.port, over)
    expect({ said: c.said, ok: c.ok, ...await rows(plain.db) }).toEqual({ said: c.said, ok: true, orders: 1, skus })
    // the key, and then the honest repeat of it: still one order with all its lines
    const { db, port } = await boot(orders)
    const first = await place(port, over, 'k1')
    const once  = await rows(db)
    await place(port, over, 'k1')
    seen[over] = { ok: first.ok, said: first.ok ? '' : first.said, once, afterRepeat: await rows(db) }
    want[over] = { ok: true, said: '', once: { orders: 1, skus }, afterRepeat: { orders: 1, skus } }
  }
  expect(seen).toEqual(want)
}

test('form a: a method that creates two DIFFERENT lines through a service works under an Idempotency-Key', () =>
  oneKeyedRequest(inMethod(['A', 'B']), ['A', 'B']), 15000)

test('form a: a method that creates two EQUAL lines writes both under an Idempotency-Key', () =>
  oneKeyedRequest(inMethod(['A', 'A']), ['A', 'A']), 15000)

test('form b: an after hook that creates two different lines through a service works under an Idempotency-Key', () =>
  oneKeyedRequest(inAfterHook(['A', 'B']), ['A', 'B']), 15000)

test('form b: an after hook that creates two equal lines writes both under an Idempotency-Key', () =>
  oneKeyedRequest(inAfterHook(['A', 'A']), ['A', 'A']), 15000)

/** transactional order + one line; the first attempt fails after the line was written, then the client retries. */
async function retryAfterRollback(over: 'http' | 'ws', key?: string) {
  let attempts = 0
  const handed: number[] = []
  const { db, port } = await boot({
    transactional: true,
    create: async (ctx: any) => {
      const o = await writeOrder(ctx)
      handed.push((await addLine(ctx, o.id, 'A')).id)
      if (++attempts === 1) throw new J.BadRequest('card declined')
      return o
    },
  })
  const first = await place(port, over, key)
  expect({ ok: first.ok, ...await rows(db) }).toEqual({ ok: false, orders: 0, skus: [] })   // all rolled back
  const retry = await place(port, over, key)
  const lineHandedExists = !!(await db.asSystem().line.findFirst({ where: { id: handed[1] } }))
  return { attempts, retryOk: retry.ok, ...await rows(db), lineHandedExists }
}
const WHOLE = { attempts: 2, retryOk: true, orders: 1, skus: ['A'], lineHandedExists: true }

test('form c: HTTP: retrying a rolled-back request with its key writes the nested row again', async () => {
  expect(await retryAfterRollback('http')).toEqual(WHOLE)          // control: no key
  expect(await retryAfterRollback('http', 'k1')).toEqual(WHOLE)
}, 15000)

test('form d: WebSocket: the same retry writes the nested row again', async () => {
  expect(await retryAfterRollback('ws')).toEqual(WHOLE)            // control: no key
  expect(await retryAfterRollback('ws', 'k1')).toEqual(WHOLE)
}, 15000)
