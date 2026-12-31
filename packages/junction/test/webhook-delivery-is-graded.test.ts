// A delivery is graded by the model its service DECLARES, against the client of
// the tenant that emitted it. Missing either, the plugin found no rule to ask
// and sent the row to every subscriber.
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { createClient, createTenantRegistry } from '../../litestone/src/index.js'
import { createApp, createService, $ } from '../index.ts'
import { webhooks, createSqliteWebhookStore } from '../src/plugins/webhooks/index.ts'
import { _resetWebhookWarnings } from '../src/plugins/webhooks/payload.ts'

const SCHEMA = `
database main { path "./app.db" }
model Order {
  id      Int    @id
  ownerId String
  note    String? @guarded
  cost    Int?    @allow(read, auth().id == 'root')
  @@allow(read, ownerId == auth().id)
  @@allow(create, true)
}
model Trail {
  id      Int    @id
  ownerId String
  @@allow(read, ownerId == auth().id)
  @@allow(create, true)
}
`
const auth = {
  async sessionFor(id: string) { return { id, userType: 'user', authMethod: 'session' } },
  async verifySession() { return null },
}

type Sent = { event: string; data: Record<string, unknown> }
const cleanups: Array<() => unknown> = []
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); _resetWebhookWarnings() })

async function makeApp(tenanted: boolean) {
  let data: Record<string, unknown>
  let tenants: any
  if (tenanted) {
    const dir  = mkdtempSync(join(tmpdir(), 'junction-webhook-'))
    const path = join(dir, 'schema.lite')
    writeFileSync(path, SCHEMA)
    tenants = await createTenantRegistry({ path })
    await tenants.create('a')
    await tenants.create('b')
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    data = { tenants }
  } else data = { db: await createClient({ databases: ':memory:', schema: SCHEMA }) }

  const sent: Sent[] = []
  const status = { code: 200 }
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    const body = await req.json() as Sent
    sent.push({ event: body.event, data: body.data })
    return new Response('x', { status: status.code })
  } })
  cleanups.push(() => server.stop(true))

  const refused: string[] = []
  const app: any = createApp({ ...data, auth, logLevel: 'silent', config: { port: 0 } } as any)
  app.configure(webhooks({
    events: ['*'], retryInterval: 3_600_000, targets: { allowHttp: true, allowPrivate: true },
    store: createSqliteWebhookStore(new Database(':memory:')),
  }))
  app.events.on('webhook:refused', (e: { reason: string }) => { refused.push(e.reason) })
  const model = (name: string, declared: string | null, extra = {}) =>
    app.services.register(createService({ name, model: declared, async archive() {}, ...extra } as any))
  model('sales', 'Order')
  model('reports', null)
  model('orders', 'Order', {
    async create(c: any) {
      await $.db.asSystem().trail.create({ data: { id: c.data.id, ownerId: c.data.ownerId } })
      return $.db.asSystem().order.create({ data: c.data })
    },
  })
  model('trails', 'Trail')
  await app._startForTest()
  cleanups.push(() => app.stop())

  const subscribe = (who: string, events = ['*']) =>
    app.webhooks.register(`http://127.0.0.1:${server.port}/${who}`, events, undefined, who)
  const inTenant = (tenant: string, fn: () => unknown) => app.runAs(null, { tenant }, fn)
  return { app, tenants, sent, refused, status, subscribe, inTenant }
}

const ALICES = { id: 1, ownerId: 'alice' }

// ─── the declared model ───────────────────────────────────────────────────

describe('a service graded by the model it declares', () => {
  for (const service of ['sales', 'orders']) test(`'${service}' over Order refuses a stranger and serves the owner`, async () => {
    const t = await makeApp(false)
    await t.subscribe('bob')
    await t.app.webhooks.deliver(`${service}:created`, ALICES)
    expect(t.sent).toEqual([])
    await t.subscribe('alice')
    await t.app.webhooks.deliver(`${service}:created`, ALICES)
    expect(t.sent).toEqual([{ event: `${service}:created`, data: ALICES }])
  })

  test('a service with no model, and an event of no service, are delivered ungraded', async () => {
    const t = await makeApp(false)
    await t.subscribe('bob')
    await t.app.webhooks.deliver('reports:made', { total: 3, note: 'n' })
    await t.app.webhooks.deliver('nothing:made', { total: 4 })
    expect(t.sent.map(s => s.data)).toEqual([{ total: 3 }, { total: 4 }])
  })
})

// ─── a database per tenant ────────────────────────────────────────────────

describe('createApp({ tenants })', () => {
  test('a row is graded against the emitting tenant', async () => {
    const t = await makeApp(true)
    await t.subscribe('bob')
    await t.inTenant('a', () => t.app.webhooks.deliver('sales:created', ALICES))
    expect(t.sent).toEqual([])
    expect(t.refused[0]).toContain('may not read')
    await t.subscribe('alice')
    await t.inTenant('a', () => t.app.webhooks.deliver('sales:created', ALICES))
    expect(t.sent.map(s => s.data)).toEqual([ALICES])
  })

  test('protected and field-policy columns are stripped, on the graded path and the ungraded one', async () => {
    const t = await makeApp(true)
    await t.subscribe('alice')
    await t.inTenant('a', () => t.app.webhooks.deliver('sales:created', { ...ALICES, note: 'secret', cost: 9 }))
    await t.inTenant('a', () => t.app.webhooks.deliver('reports:made', { total: 3, note: 'secret' }))
    expect(t.sent.map(s => s.data)).toEqual([ALICES, { total: 3 }])
  })

  test('an event from no tenant is not delivered, and says so once', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const t = await makeApp(true)
      await t.subscribe('alice')
      await t.app.webhooks.deliver('sales:created', ALICES)
      await t.app.webhooks.deliver('sales:created', ALICES)
      expect(t.sent).toEqual([])
      expect(t.refused.filter(r => r.includes('no tenant is in scope'))).toHaveLength(2)
      const lines = warn.mock.calls.map(c => String(c[0])).filter(l => l.includes(`'sales:created' is NOT delivered`))
      expect(lines).toHaveLength(1)
    } finally { warn.mockRestore() }
  })

  test('a call that names its tenant delivers its own row, and the row a hook wrote beside it', async () => {
    const t = await makeApp(true)
    await t.subscribe('alice', ['orders:created', 'trails:created'])
    await t.subscribe('bob', ['orders:created', 'trails:created'])
    await t.app.service('orders').create(ALICES, { locals: { tenantId: 'b' } })
    for (let i = 0; i < 40 && t.sent.length < 2; i++) await Bun.sleep(10)
    await Bun.sleep(30)
    expect(t.sent.map(s => s.event).sort()).toEqual(['orders:created', 'trails:created'])
    expect(t.sent.every(s => s.data.ownerId === 'alice')).toBe(true)
  })

  test('a retry with no tenant in scope asks the database the event came from, and sends what was graded', async () => {
    const t = await makeApp(true)
    t.status.code = 500
    await t.subscribe('alice')
    await t.inTenant('a', () => t.app.webhooks.deliver('sales:created', { ...ALICES, note: 'secret' }))
    const [row] = await t.app.webhooks.deliveries()
    expect(row.status).toBe('failed')
    t.status.code = 200
    const get = spyOn(t.tenants, 'get')
    expect((await t.app.webhooks.retry(row.id)).ok).toBe(true)
    expect([...new Set(get.mock.calls.flat())]).toEqual(['a'])
    expect(t.sent.map(s => s.data)).toEqual([ALICES, ALICES])
  })
})
