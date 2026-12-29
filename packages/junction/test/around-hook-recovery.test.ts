import { test, expect, afterEach } from 'bun:test'
import { J, mkApp, http, ws, sleep, stopAll } from './request-path-kit.ts'
afterEach(stopAll)

// Two ways an around hook may recover a failed call.
const retry    = async (_ctx: any, next: any) => { try { await next() } catch { await next() } }
const fallback = async (ctx: any, next: any)  => { try { await next() } catch { ctx.result = { fallback: true } } }

test('form a: a call an around hook recovered answers alike over HTTP and WebSocket', async () => {
  let n = 0
  const flaky = async () => { if (++n % 2 === 1) throw new Error('flaky'); return { ok: true } }
  const { port } = await mkApp({ services: [
    J.createService({ name: 'retried', model: null, get: flaky, hooks: { around: { get: [retry] } } }),
    J.createService({ name: 'fallen',  model: null, get: async () => { throw new Error('down') }, hooks: { around: { get: [fallback] } } }),
    // controls: no failure under the same hook, and a failure nothing recovers
    J.createService({ name: 'healthy', model: null, get: async () => ({ ok: true }), hooks: { around: { get: [retry] } } }),
    J.createService({ name: 'broken',  model: null, get: async () => { throw new Error('down') } }),
    // control: a hook that fails the call by assigning ctx.error, throwing nothing, still fails it
    J.createService({ name: 'refused', model: null, get: async () => ({ ok: true }),
      hooks: { after: { get: [(c: any) => { c.error = new J.Forbidden('no') }] } } }),
  ] })
  const s = await ws(port, 'u5')
  const both = async (svc: string) => ({
    http: await http(port, 'GET', `/${svc}/1`, { token: 'u5' }),
    ws:   await s.call(svc, 'get', null, { id: '1' }),
  })

  const healthy = await both('healthy')
  expect([healthy.http.status, healthy.http.json, healthy.ws.result]).toEqual([200, { ok: true }, { ok: true }])
  const broken = await both('broken')
  expect([broken.http.status, broken.ws.type]).toEqual([500, 'service_error'])
  expect((await http(port, 'GET', '/refused/1', { token: 'u5' })).status).toBe(403)

  const got: any = {}
  for (const svc of ['retried', 'fallen']) {
    const r = await both(svc)
    got[svc] = { http: [r.http.status, r.http.json], ws: [r.ws.type, r.ws.result] }
  }
  expect(n).toBe(4)   // each wire's call failed once and was retried once
  expect(got).toEqual({
    retried: { http: [200, { ok: true }],       ws: ['service_result', { ok: true }] },
    fallen:  { http: [200, { fallback: true }], ws: ['service_result', { fallback: true }] },
  })
})

test('form b: a write that succeeded on an around hook\'s retry runs its afterCommit effect and keeps its Idempotency-Key', async () => {
  const effects: string[] = []
  const failed = new Set<string>()
  // `flaky:` refs fail before writing, the first time they are seen
  const { db, port } = await mkApp({
    schema: `
      model Order {
        id  Int    @id @default(autoincrement())
        ref String
        @@gate(1.4.4.5)
        @@allow(all, true)
      }`,
    services: [J.createService({
      name: 'orders', model: 'Order',
      async create(ctx: any) {
        const ref = ctx.data.ref
        if (ref.startsWith('flaky') && !failed.has(ref)) { failed.add(ref); throw new Error('flaky') }
        ctx.afterCommit(() => { effects.push(ref) })
        return J.$.db.order.create({ data: { ref } })
      },
      hooks: { around: { create: [retry] } },
    })],
  })
  const s = await ws(port, 'u5')
  const seen: any = {}
  // control 'steady' never fails; 'flaky' fails once and is retried by the hook
  for (const kind of ['steady', 'flaky']) for (const wire of ['http', 'ws']) {
    const ref = `${kind}-${wire}`
    const send = () => wire === 'http'
      ? http(port, 'POST', '/orders', { token: 'u5', body: { ref }, headers: { 'idempotency-key': ref } }).then(r => r.json?.id ?? r.status)
      : s.call('orders', 'create', { ref }, { headers: { 'idempotency-key': ref } }).then(f => f.result?.id ?? f.type)
    const first = await send()
    await sleep(100)              // the effect runs before the answer goes out; this is slack
    const effectsAfterFirst = effects.filter(e => e === ref).length
    const repeat = await send()
    await sleep(100)
    seen[ref] = {
      sameAnswer: typeof first === 'number' && first === repeat,
      rows:       await db.asSystem().order.count({ where: { ref } }),
      effectsAfterFirst,
      effects:    effects.filter(e => e === ref).length,
    }
  }
  const once = { sameAnswer: true, rows: 1, effectsAfterFirst: 1, effects: 1 }
  expect({ http: seen['steady-http'], ws: seen['steady-ws'] }).toEqual({ http: once, ws: once })
  expect({ http: seen['flaky-http'],  ws: seen['flaky-ws'] }).toEqual({ http: once, ws: once })
})
