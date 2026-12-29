import { test, expect, afterEach, setDefaultTimeout } from 'bun:test'
import { J, mkApp, http, ws, stopAll } from './request-path-kit.ts'
afterEach(stopAll)
setDefaultTimeout(20000)

// ── form a: the @@gate a VIEW declares ──────────────────────────────────────
test("form a: a @@gate(4) on a view refuses a stranger before a custom method or a before hook runs, as on a model", async () => {
  const ran: string[] = []
  const svc = (name: string, model: string) => J.createService({
    name, model,
    methods: ['find', { method: 'sum', read: true }],
    hooks: { before: { all: [(ctx: any) => { ran.push(`${name}.${ctx.method} hook ${ctx.user ? ctx.user.id : 'stranger'}`) }] } },
    async sum() { ran.push(`${name}.sum body`); return { n: 1 } },
  })
  const { db, port } = await mkApp({
    schema: `
      model Order {
        id     Int @id @default(autoincrement())
        amount Int
        @@gate(4)
      }
      view OrderStat {
        id    Int
        total Int
        @@gate(4)
        @@sql("SELECT id, amount AS total FROM \\"order\\"")
      }`,
    services: [svc('orders', 'Order'), svc('stats', 'OrderStat')],
  })
  await db.asSystem().order.create({ data: { amount: 7 } })

  // Control: the view service works, and its gate is what the schema says.
  const ok = await http(port, 'GET', '/stats', { token: 'u5' })
  expect(ok.status).toBe(200)
  expect(ok.json.data).toEqual([{ id: 1, total: 7 }])
  // Control: the same gate on a model, HTTP and WebSocket: 401 and nothing ran.
  const sock = await ws(port)
  const sumOver = (p: string) => http(port, 'POST', p, { body: {}, headers: { 'x-service-method': 'sum' } })
  ran.length = 0
  expect((await sumOver('/orders')).status).toBe(401)
  expect((await http(port, 'GET', '/orders')).status).toBe(401)
  expect((await sock.call('orders', 'sum', {})).type).toBe('service_error')
  expect(ran).toEqual([])

  // The same three calls over the view.
  const h = await sumOver('/stats')
  const g = await http(port, 'GET', '/stats')
  const w = await sock.call('stats', 'sum', {})
  sock.close()
  expect({ sum: h.status, body: h.json?.n ?? null, find: g.status, ws: w.type, ran })
    .toEqual({ sum: 401, body: null, find: 401, ws: 'service_error', ran: [] })
})

// ── form b: a declared method level on a service named by its plural ────────
test("form b: a method's declared gate grades the caller for the service's own model, however the service spells it", async () => {
  // u5 is standing 2 for Payroll and 5 for everything else; u6 is the reverse.
  const asked: unknown[] = []
  const getLevel = (u: any, model?: any) => {
    asked.push(model)
    if (!u) return 0
    return (u.id === '5') === (model === 'Payroll') ? 2 : 5
  }
  let paid: string[] = []
  const svc = (o: any) => J.createService({
    methods: ['find', 'create', 'patch', { method: 'payAll', gate: 5, read: true }],
    async payAll(this: any, ctx: any) { paid.push(`${o.name}:${ctx.user.id}`); return { paid: true } },
    ...o,
  })
  const { db, port } = await mkApp({
    getLevel,
    schema: `model Payroll {
      id     Int @id @default(autoincrement())
      amount Int
      @@gate(2.5.5.5)
    }`,
    services: [svc({ name: 'payrolls' }), svc({ name: 'wages', model: 'payrolls' }), svc({ name: 'exact', model: 'Payroll' })],
  })
  await db.asSystem().payroll.create({ data: { amount: 1 } })

  const payAll = async (s: string, token: string) =>
    (await http(port, 'POST', `/${s}`, { token, body: {}, headers: { 'x-service-method': 'payAll' } })).status
  // Controls: the data layer grades u5 at 2 for Payroll and u6 at 5, through the
  // same plural-named service; and the service that spells the model exactly
  // refuses u5 and admits u6.
  expect((await http(port, 'PATCH', '/payrolls/1', { token: 'u5', body: { amount: 2 } })).status).toBe(403)
  expect((await http(port, 'PATCH', '/payrolls/1', { token: 'u6', body: { amount: 3 } })).status).toBe(200)
  expect([await payAll('exact', 'u5'), await payAll('exact', 'u6')]).toEqual([403, 200])

  paid = []; asked.length = 0
  const got: any = {}
  for (const s of ['payrolls', 'wages']) {
    got[s] = [await payAll(s, 'u5'), await payAll(s, 'u6')]
    for (const u of ['u5', 'u6']) {
      const sock = await ws(port, u)
      got[s].push((await sock.call(s, 'payAll', {})).type)
      sock.close()
    }
  }
  expect({ got, paid, asked: [...new Set(asked)] }).toEqual({
    got: {
      payrolls: [403, 200, 'service_error', 'service_result'],
      wages:    [403, 200, 'service_error', 'service_result'],
    },
    paid: ['payrolls:6', 'payrolls:6', 'wages:6', 'wages:6'],
    asked: ['Payroll'],
  })
})
