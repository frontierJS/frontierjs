// At-least-once, at the two places an event was lost: a process that died with
// the delivery still `pending`, and a receiver that answered `parked` with a 2xx.
import { Database } from 'bun:sqlite'
import { test, expect } from 'bun:test'
import { createTestApp } from '../src/testing/index.ts'
import { webhooks, createSqliteWebhookStore } from '../src/plugins/webhooks/index.ts'

const HOUR  = 3_600_000
const LIMIT = 26_000
const LOCAL = { allowHttp: true, allowPrivate: true }

async function makeApp(opts: Record<string, unknown> = {}) {
  const app: any = await createTestApp({ users: [{ id: 'admin', isAdmin: true }] as never })
  const store = createSqliteWebhookStore(new Database(':memory:'))
  app.configure(webhooks({ events: ['*'], store, retryInterval: HOUR, targets: LOCAL, ...opts } as any))
  await app._startForTest()
  return app
}

function receiver() {
  let hits = 0
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() { hits++; return new Response('ok') } })
  return { url: `http://127.0.0.1:${server.port}/hook`, hits: () => hits, stop: () => server.stop(true) }
}

/** A row as a process left it `age` ms ago. */
async function rowFrom(store: ReturnType<typeof createSqliteWebhookStore>, hookId: string, age: number, event = 'x:y') {
  const real = Date.now
  Date.now = () => real() - age
  try { return await store.createDelivery(hookId, event, {}) }
  finally { Date.now = real }
}

// ─── a process that died ──────────────────────────────────────────────────

test('the scheduler sends a pending row a dead process left, once, and leaves a young one alone', async () => {
  const rx    = receiver()
  const store = createSqliteWebhookStore(new Database(':memory:'))
  const hook  = await store.register(rx.url, ['x:y'], 's', null)
  const old   = await rowFrom(store, hook.id, HOUR)
  const young = await rowFrom(store, hook.id, 5_000)
  const app   = await makeApp({ store, retryInterval: 1_000 })
  try {
    await Bun.sleep(2_300)
    expect((await store.getDelivery(old.id))!.status).toBe('delivered')
    expect((await store.getDelivery(young.id))!.status).toBe('pending')
    expect(rx.hits()).toBe(1)
  } finally { await app.stop(); rx.stop() }
})

test('a pending row is claimed by one process, and again only once that attempt cannot be running', async () => {
  const path  = `${process.env.TMPDIR ?? '/tmp'}/webhook-claim-${crypto.randomUUID()}.db`
  const one   = createSqliteWebhookStore(new Database(path))
  const two   = createSqliteWebhookStore(new Database(path))
  const hook  = await one.register('http://x.test', ['x:y'], 's', null)
  const row   = await one.createDelivery(hook.id, 'x:y', {})
  const ids   = async (s: typeof one, at: number) => (await s.pendingRetries(at, 100, LIMIT)).map(d => d.id)
  const start = row.createdAt

  expect(await ids(one, start + LIMIT - 1)).toEqual([])
  expect(await ids(one, start + LIMIT)).toEqual([row.id])
  expect(await ids(two, start + LIMIT)).toEqual([])
  expect(await ids(two, start + 2 * LIMIT - 1)).toEqual([])
  expect(await ids(two, start + 2 * LIMIT)).toEqual([row.id])
})

test('a test ping left pending is never sent later, and a failed due row still is', async () => {
  const store = createSqliteWebhookStore(new Database(':memory:'))
  const hook  = await store.register('http://x.test', ['x:y'], 's', null)
  await rowFrom(store, hook.id, HOUR, 'webhook:test')
  const failed = await store.createDelivery(hook.id, 'x:y', {})
  await store.updateDelivery(failed.id, { status: 'failed', attempts: 1, nextRetryAt: 1 })
  expect((await store.pendingRetries(Date.now(), 100, LIMIT)).map(d => d.id)).toEqual([failed.id])
})

test('a send whose outcome could not be stored is logged, and its row is still due', async () => {
  const rx    = receiver()
  const store = createSqliteWebhookStore(new Database(':memory:'))
  await store.register(rx.url, ['x:y'], 's', null)
  store.updateDelivery = async () => { throw new Error('disk full') }
  const app   = await makeApp({ store })
  const said: string[] = []
  app.logger.error = (message: string) => { said.push(message) }
  try {
    await app.webhooks.deliver('x:y', { id: 1 })
    const row = (await store.pendingRetries(Date.now() + HOUR, 100, LIMIT))[0]
    expect(rx.hits()).toBe(1)
    expect(said).toEqual([`[webhooks] delivery ${row.id} of 'x:y' recorded no outcome, so it will be retried — disk full`])
  } finally { await app.stop(); rx.stop() }
})

// ─── a receiver that is not ready ─────────────────────────────────────────

async function delivered(receive: () => string) {
  let calls = 0
  const answers: Array<{ status: number; body: unknown }> = []
  const rx  = await makeApp({ events: [], receive: async () => { calls++; return receive() } })
  const sub = await rx.webhooks.subscribe({ to: 'sender' })
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    const res = await rx.http.fetch(req) as Response
    answers.push({ status: res.status, body: await res.clone().json() })
    return res
  } })
  const tx = await makeApp()
  await tx.webhooks.register(`http://127.0.0.1:${server.port}${sub.path}`, ['orders:created'], sub.secrets[0], null)
  await tx.webhooks.deliver('orders:created', { id: 1 })
  const only = async () => (await tx.webhooks.deliveries())[0]
  const first = await only()
  await tx.webhooks.retry(first.id)
  const second = await only()
  server.stop(true); await rx.stop(); await tx.stop()
  return { first, second, answers, calls }
}

test('a parked delivery is retried by the sender, and runs receive again', async () => {
  const outcomes = ['parked', 'applied']
  const r = await delivered(() => outcomes.shift()!)
  expect(r.first.status).toBe('failed')
  expect(r.first.nextRetryAt).toBeGreaterThan(Date.now())
  expect(r.second.status).toBe('delivered')
  expect(r.calls).toBe(2)
  expect(r.answers).toEqual([
    { status: 503, body: { received: true, outcome: 'parked' } },
    { status: 200, body: { received: true, outcome: 'applied' } },
  ])
})

test('a receive that throws is left for retry, and an ignored one is not', async () => {
  const threw = await delivered(() => { throw new Error('no') })
  expect(threw.first.status).toBe('failed')
  const ignored = await delivered(() => 'ignored')
  expect(ignored.first.status).toBe('delivered')
  expect(ignored.calls).toBe(1)
})
