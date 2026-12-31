// The outbox relay and the webhook plugin after something went wrong: a queue
// that refuses, a subscriber that has gone away, a delivery sent twice.

import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { createClient } from '../../litestone/src/index.js'
import { createApp, delegateOf } from '../index.ts'
import { deliverOutbox } from '../src/plugins/outbox/engine.ts'
import { outbox } from '../src/plugins/outbox/index.ts'
import { createSqliteWebhookStore, webhooks } from '../src/plugins/webhooks/index.ts'
import { createTestApp, request } from '../src/testing/index.ts'
import { health } from '../src/transport/health.ts'

// ─── Outbox helpers ─────────────────────────────────────────────────────────

const OUTBOX = await Bun.file(new URL('../db/outbox.lite', import.meta.url)).text()

const SCHEMA = `
database main { path ":memory:" }

model Post {
  id    Int    @id @default(autoincrement())
  title String
  @@gate(0)
  @@db(main)
}

${OUTBOX}
`

const openDb = () => createClient({ databases: ':memory:', schema: SCHEMA }) as unknown as Promise<any>
const rowsOf = (db: any) => db.asSystem().outboxMessage.findMany({ orderBy: { createdAt: 'asc' } })

/** An app with a stand-in queue under the name the outbox requires. */
function outboxApp(db: any, extra: object = {}, relay: object = {}) {
  const app: any = createApp({ db, logLevel: 'silent', config: { port: 0 }, ...extra } as any)
  app.configure({ name: 'caravan', register(a: any) { a.own('jobs', { dispatch: async () => 'j' }) } } as any)
  app.configure(outbox({ intervalMs: 3_600_000, ...relay }))
  return app
}

// ─── Webhook helpers ────────────────────────────────────────────────────────

/** A subscriber on a real port. `answer` is the status it gives everything. */
function receiver(answer = 200) {
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('x', { status: answer }) })
  return { url: `http://127.0.0.1:${server.port}/hook`, stop: () => server.stop(true) }
}

async function webhookApp(opts: object = {}, users: object[] = [{ id: 'admin', isAdmin: true }]) {
  const app: any = await createTestApp({ users: users as never })
  const store = createSqliteWebhookStore(new Database(':memory:'))
  app.configure(webhooks({
    events: ['*'], retryInterval: 3_600_000, targets: { allowHttp: true, allowPrivate: true }, ...opts, store,
  }))
  await app._startForTest()
  return { app, store }
}

/** A delivery one attempt from the end of its ladder. */
async function lastChance(store: ReturnType<typeof createSqliteWebhookStore>, webhookId: string) {
  const { id } = await store.createDelivery(webhookId, 'x:y', {})
  await store.updateDelivery(id, { status: 'failed', attempts: 6, nextRetryAt: Date.now() + 9e6 })
  await Bun.sleep(2)
  return id
}

// ─── Outbox ─────────────────────────────────────────────────────────────────

describe('enqueueOn names who is acting for its actor', () => {
  const USERS: any = { ada: { userType: 'user' }, office: { userType: 'bot' } }
  const auth = {
    async sessionFor(id: string) { return USERS[id] ? { id, authMethod: 'session', ...USERS[id] } : null },
    async verifySession() { return null },
  }

  async function recorded(opts: object) {
    const db  = await openDb()
    const app = outboxApp(db, { auth })
    await app._startForTest()
    await app.runAs('ada', { delegate: 'office' }, async () => {
      expect((delegateOf(app.principal()) as any)?.id).toBe('office')
      await db.$transaction((tx: any) => app.outbox.enqueueOn(tx, 'job', {}, opts))
    })
    const [row] = await rowsOf(db)
    await app.stop()
    return { actorId: row.actorId, delegateId: row.delegateId }
  }

  test('work for the person in scope records the bot acting for them', async () => {
    expect(await recorded({ actor: 'ada' })).toEqual({ actorId: 'ada', delegateId: 'office' })
  })

  test('a stated delegate wins, null included', async () => {
    expect(await recorded({ actor: 'ada', delegate: 'office' })).toEqual({ actorId: 'ada', delegateId: 'office' })
    expect(await recorded({ actor: 'ada', delegate: null })).toEqual({ actorId: 'ada', delegateId: null })
  })

  test('work for the person in a support episode records its operator', async () => {
    const support = { operatorId: 'op1', episodeId: 'ep1', reason: 'help', endsAt: new Date(Date.now() + 60_000).toISOString() }
    const db  = await openDb()
    const app = outboxApp(db, { auth })
    await app._startForTest()
    await app.runAs('ada', { support }, () =>
      db.$transaction((tx: any) => app.outbox.enqueueOn(tx, 'job', {}, { actor: 'ada' })))
    const [row] = await rowsOf(db)
    await app.stop()
    expect(row.support).toEqual(support)
  })

  test('work for somebody else, or for the app, records nobody', async () => {
    expect(await recorded({ actor: 'bob' })).toEqual({ actorId: 'bob', delegateId: null })
    expect(await recorded({})).toEqual({ actorId: null, delegateId: null })
  })
})

describe('two relays over one outbox', () => {
  async function passes({ overlap }: { overlap: boolean }) {
    const db = await openDb()
    await db.asSystem().outboxMessage.create({ data: { job: 'one', payload: {} } })
    await Bun.sleep(5)
    await db.asSystem().outboxMessage.create({ data: { job: 'two', payload: {} } })

    const calls: string[] = []
    const relay = (slow: number) => deliverOutbox({ db, jobs: { dispatch: async (job: string) => {
      calls.push(job)
      if (job === 'two') throw new Error('refused')
      await Bun.sleep(slow)
      return 'j'
    } } } as any, { retryBackoffMs: 60_000 })

    // The first holds row one while the second reads and fails row two.
    const first = relay(80)
    await (overlap ? Bun.sleep(20) : first)
    await relay(0)
    await first
    const two = (await rowsOf(db)).find((r: any) => r.job === 'two')
    return { calls: calls.filter(job => job === 'two').length, attempts: two.attempts }
  }

  test('a row one relay just put on backoff is not retried by the other', async () => {
    expect(await passes({ overlap: true })).toEqual({ calls: 1, attempts: 1 })
  })

  test('passes one after the other respect it too', async () => {
    expect(await passes({ overlap: false })).toEqual({ calls: 1, attempts: 1 })
  })
})

describe('the outbox in /health', () => {
  async function healthOf({ broken }: { broken: boolean }) {
    const real = await openDb()
    const db = new Proxy(real, { get(target, key) {
      if (key === 'asSystem' && broken) return () => { throw new Error('no such table: outboxMessage') }
      const value = Reflect.get(target, key)
      return typeof value === 'function' ? value.bind(target) : value
    } })
    const app = outboxApp(db, {}, { intervalMs: 50 })
    app.configure(health())
    await app._startForTest()
    await Bun.sleep(300)
    const res = await app.http.fetch(new Request('http://x/health'))
    await app.stop()
    return res.status
  }

  test('a relay whose every pass has failed since it started is unhealthy', async () => {
    expect(await healthOf({ broken: true })).toBe(503)
  })

  test('a relay that passes is healthy', async () => {
    expect(await healthOf({ broken: false })).toBe(200)
  })
})

// ─── Webhooks: a registration that was turned off ───────────────────────────

describe('a deactivated registration', () => {
  test('is still listed, and says it is inactive', async () => {
    const { app, store } = await webhookApp()
    const off = await app.webhooks.register('http://127.0.0.1:1/off', ['*'])
    const on  = await app.webhooks.register('http://127.0.0.1:1/on', ['*'])
    await store.setActive(off.id, false)

    const states = (hooks: any[]) => Object.fromEntries(hooks.map(h => [h.id, h.active]))
    const viaApi = await app.webhooks.list()
    const route  = await request(app).get('/webhooks').auth(app.tokenFor('admin'))
    await app.stop()

    expect(states(viaApi)).toEqual({ [off.id]: false, [on.id]: true })
    expect(states(route.body as any[])).toEqual({ [off.id]: false, [on.id]: true })
  })

  test('does not hold up the retries of another', async () => {
    const rx = receiver()
    const { app, store } = await webhookApp({ retryInterval: 1000 })
    const off = await store.register(rx.url, ['x:y'], 's', null)
    const on  = await store.register(rx.url, ['x:y'], 's', null)
    await store.setActive(off.id, false)
    for (let i = 0; i < 100; i++) {
      const { id } = await store.createDelivery(off.id, 'x:y', {})
      await store.updateDelivery(id, { status: 'failed', attempts: 1, nextRetryAt: 1000 + i })
    }
    const { id } = await store.createDelivery(on.id, 'x:y', {})
    await store.updateDelivery(id, { status: 'failed', attempts: 1, nextRetryAt: 5000 })

    const until = Date.now() + 3500
    while (Date.now() < until && (await store.getDelivery(id))!.status !== 'delivered') await Bun.sleep(50)
    const { status } = (await store.getDelivery(id))!
    await app.stop()
    rx.stop()
    expect(status).toBe('delivered')
  })

  test('has its own retries due again once it is active', async () => {
    const store = createSqliteWebhookStore(new Database(':memory:'))
    const hook  = await store.register('http://127.0.0.1:1/x', ['x:y'], 's', null)
    const failed = await store.createDelivery(hook.id, 'x:y', {})
    await store.updateDelivery(failed.id, { status: 'failed', attempts: 1, nextRetryAt: 1000 })
    await store.createDelivery(hook.id, 'x:y', {})   // interrupted: pending, and older than one attempt
    const due = () => store.pendingRetries(Date.now() + 60_000, 100, 1000)

    await store.setActive(hook.id, false)
    expect(await due()).toHaveLength(0)
    await store.setActive(hook.id, true)
    expect(await due()).toHaveLength(2)
  })
})

// ─── Webhooks: turning one off ──────────────────────────────────────────────

describe('a subscriber that has stopped answering', () => {
  async function killThree({ traffic }: { traffic: boolean }) {
    const rx = receiver(500)
    const { app, store } = await webhookApp()
    const hook = await store.register(rx.url, ['x:y'], 's', null)
    const ids: string[] = []
    for (let i = 0; i < 3; i++) ids.push(await lastChance(store, hook.id))
    if (traffic) for (let i = 0; i < 3; i++) await app.webhooks.deliver('x:y', {})
    for (const id of ids) await app.webhooks.retry(id)
    const { active } = (await store.getRegistration(hook.id))!
    await app.stop()
    rx.stop()
    return active
  }

  test('is turned off while newer events are still on their ladder', async () => {
    expect(await killThree({ traffic: true })).toBe(false)
  })

  test('is turned off when nothing newer arrives', async () => {
    expect(await killThree({ traffic: false })).toBe(false)
  })

  test('is kept when a delivery got through between the dead ones', async () => {
    let status = 500
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('x', { status }) })
    const { app, store } = await webhookApp()
    const hook = await store.register(`http://127.0.0.1:${server.port}/`, ['x:y'], 's', null)
    const ids: string[] = []
    for (let i = 0; i < 4; i++) ids.push(await lastChance(store, hook.id))
    for (const [i, id] of ids.entries()) {
      status = i === 1 ? 200 : 500
      await app.webhooks.retry(id)
      await Bun.sleep(2)
    }
    const { active } = (await store.getRegistration(hook.id))!
    await app.stop()
    server.stop(true)
    expect(active).toBe(true)
  })

  test('is announced without its secret', async () => {
    const rx = receiver(500)
    const { app, store } = await webhookApp({ deactivateAfterDead: 1 })
    const seen: any[] = []
    app.events.on('webhook:deactivated', (event: any) => seen.push(event))
    const hook = await store.register(rx.url, ['x:y'], 'super-secret', null)
    await app.webhooks.retry(await lastChance(store, hook.id))
    await app.stop()
    rx.stop()

    expect(seen).toHaveLength(1)
    expect(seen[0].registration).toMatchObject({ id: hook.id, active: false })
    expect(JSON.stringify(seen)).not.toContain('super-secret')
  })
})

describe('turning a registration back on', () => {
  const patch = async (app: any, id: string, body: object) =>
    request(app).patch(`/webhooks/${id}`).auth(app.tokenFor('admin')).send(body as never)

  test('the route switches it off and on, and answers it without the secret', async () => {
    const { app, store } = await webhookApp()
    const hook = await store.register('http://127.0.0.1:1/x', ['x:y'], 'super-secret', null)
    const seen: unknown[] = []
    for (const active of [false, true]) {
      const res = await patch(app, hook.id, { active })
      seen.push([res.status, (res.body as any).active, (await store.findForEvent('x:y')).length])
      expect(JSON.stringify(res.body)).not.toContain('super-secret')
    }
    const { secret } = (await store.getRegistration(hook.id))!
    await app.stop()
    expect(seen).toEqual([[200, false, 0], [200, true, 1]])
    expect(secret).toBe('super-secret')
  })

  test('anything but a true or false `active` is refused and changes nothing', async () => {
    const { app, store } = await webhookApp()
    const hook = await store.register('http://127.0.0.1:1/x', ['x:y'], 's', null)
    const statuses: number[] = []
    for (const body of [{}, { active: 'false' }, { active: false, url: 'https://x.com' }])
      statuses.push((await patch(app, hook.id, body)).status)
    statuses.push((await patch(app, 'nope', { active: false })).status)
    const { active } = (await store.getRegistration(hook.id))!
    await app.stop()
    expect(statuses).toEqual([400, 400, 400, 404])
    expect(active).toBe(true)
  })

  test('the failures that switched it off stop counting, and new ones count again', async () => {
    const rx = receiver(500)
    const { app, store } = await webhookApp({ deactivateAfterDead: 2 })
    const hook   = await store.register(rx.url, ['x:y'], 's', null)
    const active = async () => (await store.getRegistration(hook.id))!.active
    const die    = async () => { await app.webhooks.retry(await lastChance(store, hook.id)); await Bun.sleep(2); return active() }
    const before = [await die(), await die()]
    expect((await app.webhooks.setActive(hook.id, true))?.active).toBe(true)
    await Bun.sleep(2)
    const after = [await die(), await app.webhooks.setActive(hook.id, true).then(active), await die()]
    await app.stop()
    rx.stop()
    expect(before).toEqual([true, false])
    // The second `setActive` found it already on, so it forgave nothing.
    expect(after).toEqual([true, true, false])
  })
})

// ─── Webhooks: a scoped API key ─────────────────────────────────────────────

describe('managing webhooks with an API key', () => {
  const ROUTES = [
    ['get',    () => '/webhooks'],
    ['post',   () => '/webhooks'],
    ['get',    (hook: string) => `/webhooks/${hook}`],
    ['post',   (hook: string) => `/webhooks/${hook}/test`],
    ['patch',  (hook: string) => `/webhooks/${hook}`],
    ['get',    () => '/webhook-deliveries'],
    ['get',    (_: string, delivery: string) => `/webhook-deliveries/${delivery}`],
    ['post',   (_: string, delivery: string) => `/webhook-deliveries/${delivery}/retry`],
    ['delete', (hook: string) => `/webhooks/${hook}`],
  ] as const

  async function statuses(user: object) {
    const rx = receiver()
    const { app, store } = await webhookApp({}, [{ id: 'k', ...user }])
    const hook     = await store.register(rx.url, ['x:y'], 's', null)
    const delivery = await store.createDelivery(hook.id, 'webhook:test', {})
    const answers: number[] = []
    for (const [verb, path] of ROUTES) {
      const call = (request(app) as any)[verb](path(hook.id, delivery.id)).auth(app.tokenFor('k'))
      const body = verb === 'patch' ? { active: true } : { url: rx.url, events: ['*'] }
      answers.push((await (verb === 'post' || verb === 'patch' ? call.send(body) : call)).status)
    }
    await app.stop()
    rx.stop()
    return answers
  }

  test('an administrator\'s key that names scopes is refused by every route', async () => {
    expect(await statuses({ isAdmin: true, scopes: ['posts:read'] })).toEqual(ROUTES.map(() => 403))
  })

  test('one that names none does what its owner may', async () => {
    expect(await statuses({ isAdmin: true })).toEqual([200, 201, 200, 200, 200, 200, 200, 200, 204])
    expect(await statuses({ isAdmin: false })).toEqual(ROUTES.map(() => 403))
  })
})

// ─── Webhooks: receiving one event twice ────────────────────────────────────

describe('a second copy of an event that is still being applied', () => {
  async function pair(receive: () => Promise<string>) {
    const rx     = await webhookApp({ events: [], receive })
    const sub    = await rx.app.webhooks.subscribe({ to: 'sender' })
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: req => rx.app.http.fetch(req) })
    const tx     = await webhookApp()
    const hook   = await tx.store.register(`http://127.0.0.1:${server.port}${sub.path}`, ['x:y'], sub.secrets[0], null)
    const { id } = await tx.store.createDelivery(hook.id, 'webhook:test', { id: 1 })
    const stop   = async () => { server.stop(true); await rx.app.stop(); await tx.app.stop() }
    return { send: () => tx.app.webhooks.retry(id), stop }
  }

  test('is refused for the sender to retry, and is a duplicate after', async () => {
    let applied = 0
    const running = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const p = await pair(async () => { running.resolve(); await release.promise; applied++; return 'applied' })

    const first = p.send()
    await running.promise
    const second = await p.send()
    release.resolve()
    const answers = [(await first).statusCode, second.statusCode, (await p.send()).statusCode]
    await p.stop()

    expect(answers).toEqual([200, 503, 200])
    expect(applied).toBe(1)
  })

  test('is applied by the retry when the first one failed', async () => {
    let calls = 0
    const p = await pair(async () => { if (++calls === 1) throw new Error('down'); return 'applied' })
    const answers = [(await p.send()).statusCode, (await p.send()).statusCode]
    await p.stop()
    expect(answers).toEqual([500, 200])
    expect(calls).toBe(2)
  })
})
