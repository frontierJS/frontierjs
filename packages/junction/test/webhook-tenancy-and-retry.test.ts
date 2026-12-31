// A registration is managed by the tenant it was made in, and a retry asks again
// whether its subscriber may read the row. Without the first an admin of one
// tenant read every tenant's payloads off the delivery log; without the second a
// row went out for a day to somebody who had lost it.
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { createClient, createTenantRegistry } from '../../litestone/src/index.js'
import { createApp, createService } from '../index.ts'
import { request } from '../src/testing/index.ts'
import { webhooks, createSqliteWebhookStore } from '../src/plugins/webhooks/index.ts'
import { _resetWebhookWarnings, tenantOfEvent } from '../src/plugins/webhooks/payload.ts'
import { holdsPlatform, membershipClaim } from '../src/core/litestone.ts'
import { delegated } from '@frontierjs/toolbelt/gate'

const cleanups: Array<() => unknown> = []
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); _resetWebhookWarnings() })

const MODELS = `
model Doc {
  id      Int    @id
  ownerId String
  hidden  String? @guarded
  title   String
  @@allow(read, ownerId == auth().id)
  @@allow(create, true)
  @@allow(delete, true)
}
model Vault {
  id     Int    @id
  owner  String @guarded
  title  String
  @@allow(read, owner == auth().id)
  @@allow(create, true)
}`
const ROW    = `tenancy { strategy row  column workspaceId  claim workspaceId }
model Note { id Int @id  workspaceId Int  title String  lines Line[]  @@allow(read, true)  @@allow(all, true) }
model Line { id Int @id  noteId Int  note Note @relation(fields: [noteId], references: [id])  text String  @@tenant(via: note)  @@allow(all, true) }
model City { id Int @id  name String  @@tenant(none)  @@allow(all, true) }`
const DB     = `tenancy { strategy database  resolve header('x-tenant') }
database main { path "./app.db" }
${MODELS}`

const USERS = [
  { id: 'a',    isAdmin: true, workspaceId: 1 },
  { id: 'b',    isAdmin: true, workspaceId: 2 },
  { id: 'root', isAdmin: true, workspaceIdPlatform: true },
  // An operator who also belongs to a tenant, and an admin who holds none.
  { id: 'both', isAdmin: true, workspaceIdPlatform: true, workspaceId: 1 },
  { id: 'stray', isAdmin: true },
  { id: 'low',  workspaceId: 1 },
]

/** A session per user, claims whole: the shipped stub keeps only the fields it knows. */
function stubAuth(users: Array<{ id: string } & Record<string, unknown>>) {
  const session = (id: string) => {
    const user = users.find(u => u.id === id)
    return user ? { userType: 'user', authMethod: 'session', ...user } : null
  }
  return {
    async verifySession(token: string) { return session(token.replace('test-token-', '')) },
    async sessionFor(id: string) { return session(id) },
  }
}

function receiver() {
  const status = { code: 200 }
  const bodies: Array<{ path: string; id: string; event: string; data: string }> = []
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    const text = await req.text()
    const { id, event } = JSON.parse(text)
    // The bytes of `data`, which closes the envelope: parsed, a changed order would pass.
    bodies.push({ path: new URL(req.url).pathname, id, event, data: text.slice(text.indexOf('"data":')) })
    return new Response('x', { status: status.code })
  } })
  cleanups.push(() => server.stop(true))
  return { status, bodies, url: (p: string) => `http://127.0.0.1:${server.port}${p}` }
}

async function makeApp(data: Record<string, unknown>, opts: Record<string, unknown> = {}) {
  const rx    = receiver()
  const store = createSqliteWebhookStore(new Database(':memory:'))
  const app: any = createApp({ auth: stubAuth(USERS), logLevel: 'silent', config: { port: 0 }, ...data } as any)
  for (const [name, model] of [['docs', 'Doc'], ['vaults', 'Vault'], ['notes', 'Note'], ['lines', 'Line'], ['cities', 'City'], ['items', 'Item']])
    app.services.register(createService({ name, model } as any))
  app.configure(webhooks({ events: ['*'], store, retryInterval: 3_600_000, targets: { allowHttp: true, allowPrivate: true }, ...opts } as any))
  await app._startForTest()
  cleanups.push(() => app.stop())

  /** One management request as `who`: the status and the body as text. */
  const as = async (who: string, method: 'get' | 'post' | 'patch' | 'delete', path: string, body?: unknown, headers: Record<string, string> = {}) => {
    let req: any = (request(app) as any)[method](path).auth(`test-token-${who}`)
    for (const [k, v] of Object.entries(headers)) req = req.set(k, v)
    const res = await (body === undefined ? req : req.send(body))
    return { status: res.status as number, body: res.body, text: JSON.stringify(res.body) }
  }
  return { app, store, rx, as }
}

const rowApp  = async () => makeApp({ db: await createClient({ databases: ':memory:', schema: ROW }) })
async function flatApp(opts?: Record<string, unknown>) {
  const db: any = await createClient({ databases: ':memory:', schema: MODELS })
  return { db, ...await makeApp({ db }, opts) }
}
async function tenantApp() {
  const dir  = mkdtempSync(join(tmpdir(), 'junction-webhook-tenancy-'))
  const path = join(dir, 'schema.lite')
  writeFileSync(path, DB)
  const tenants: any = await createTenantRegistry({ path })
  await tenants.create('one'); await tenants.create('two')
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return { tenants, ...await makeApp({ tenants }) }
}

// ─── whose registration ───────────────────────────────────────────────────

/** A registration made by each tenant's admin over HTTP, with one delivery apiece. */
async function twoTenants(t: Awaited<ReturnType<typeof makeApp>>, first: [string, object?], second: [string, object?]) {
  const make = async ([who, headers]: [string, object?], path: string) => {
    const res = await t.as(who, 'post', '/webhooks', { url: t.rx.url(path), events: ['x:y'], tenant: 'forged', tenantId: 'forged' }, headers as never)
    expect(res.status).toBe(201)
    const delivery = await t.store.createDelivery(res.body.id, 'x:y', { said: path })
    return { hook: res.body, delivery }
  }
  return { mine: await make(first, '/mine'), theirs: await make(second, '/theirs') }
}

const ROUTES: Array<[string, 'get' | 'post' | 'patch' | 'delete', (ids: { hook: string; delivery: string }) => string]> = [
  ['read',          'get',    ids => `/webhooks/${ids.hook}`],
  ['switch',        'patch',  ids => `/webhooks/${ids.hook}`],
  ['test ping',     'post',   ids => `/webhooks/${ids.hook}/test`],
  ['delivery read', 'get',    ids => `/webhook-deliveries/${ids.delivery}`],
  ['manual retry',  'post',   ids => `/webhook-deliveries/${ids.delivery}/retry`],
  ['delete',        'delete', ids => `/webhooks/${ids.hook}`],
]

// What a route needs to be answered rather than refused for its body.
const sent = (method: string) => method === 'patch' ? { active: true } : undefined

const ALL_ROUTES: typeof ROUTES = [
  ...ROUTES,
  ['list',          'get',  () => '/webhooks'],
  ['register',      'post', () => '/webhooks'],
  ['delivery list', 'get',  () => '/webhook-deliveries'],
]

const STRATEGIES = [
  { name: 'strategy row',            boot: rowApp,    mine: ['a'], theirs: ['b'], none: ['root'], nobody: ['stray'], refusal: 403, ids: ['1', '2'] },
  { name: 'createApp({ tenants })',  boot: tenantApp, mine: ['a', { 'x-tenant': 'one' }], theirs: ['b', { 'x-tenant': 'two' }], none: null, nobody: ['root'], refusal: 400, ids: ['one', 'two'] },
] as const

for (const s of STRATEGIES) describe(`management under ${s.name}`, () => {
  const mineAs = s.mine as unknown as [string, Record<string, string>?]
  const theirsAs = s.theirs as unknown as [string, Record<string, string>?]
  // `createApp({ tenants })` has no claim that marks an operator, so no caller is one.
  const operator = s.none?.[0] ?? null

  test('a registration records the tenant of the request, and not one the body names', async () => {
    const t = await s.boot()
    const { mine, theirs } = await twoTenants(t, mineAs, theirsAs)
    expect([mine.hook.tenant, theirs.hook.tenant]).toEqual([...s.ids])
  })

  test('the two lists answer the caller\'s tenant, and an operator every one', async () => {
    const t = await s.boot()
    const { mine, theirs } = await twoTenants(t, mineAs, theirsAs)
    for (const path of ['/webhooks', '/webhook-deliveries']) {
      const own = await t.as(mineAs[0], 'get', path, undefined, mineAs[1])
      expect([own.status, own.text.includes('/mine'), own.text.includes('/theirs')]).toEqual([200, true, false])
      if (!operator) continue
      const all = await t.as(operator, 'get', path)
      expect([all.status, all.text.includes('/mine'), all.text.includes('/theirs')]).toEqual([200, true, true])
    }
    const asked = await t.as(mineAs[0], 'get', `/webhook-deliveries?webhookId=${theirs.hook.id}`, undefined, mineAs[1])
    expect(asked.body).toEqual([])
    const own = await t.as(mineAs[0], 'get', `/webhook-deliveries?webhookId=${mine.hook.id}`, undefined, mineAs[1])
    expect(own.body.map((d: { id: string }) => d.id)).toEqual([mine.delivery.id])
  })

  for (const [name, method, path] of ROUTES) test(`${name}: another tenant's is a missing one, the tenant's own and an operator's are served`, async () => {
    const t = await s.boot()
    const { mine, theirs } = await twoTenants(t, mineAs, theirsAs)
    const ids = (of: typeof mine) => ({ hook: of.hook.id, delivery: of.delivery.id })

    const other   = await t.as(mineAs[0], method, path(ids(theirs)), sent(method), mineAs[1])
    const missing = await t.as(mineAs[0], method, path({ hook: 'nope', delivery: 'nope' }), sent(method), mineAs[1])
    expect(other.status).toBe(404)
    expect(other.body).toEqual(missing.body)
    expect(t.rx.bodies).toEqual([])
    expect(await t.store.getRegistration(theirs.hook.id)).not.toBeNull()

    expect((await t.as(mineAs[0], method, path(ids(mine)), sent(method), mineAs[1])).status).toBeLessThan(300)
    if (operator) expect((await t.as(operator, method, path(ids(theirs)), sent(method))).status).toBeLessThan(300)
  })

  for (const [name, method, path] of ALL_ROUTES) test(`${name}: an admin who names no tenant is refused`, async () => {
    const t = await s.boot()
    const { mine } = await twoTenants(t, mineAs, theirsAs)
    const body = method === 'post' ? { url: t.rx.url('/new'), events: ['x:y'] } : sent(method)
    const res  = await t.as(s.nobody[0], method, path({ hook: mine.hook.id, delivery: mine.delivery.id }), body)
    expect(res.status).toBe(s.refusal)
    expect(res.text).not.toContain('/mine')
    expect(await t.app.webhooks.list()).toHaveLength(2)
    expect(t.rx.bodies).toEqual([])
  })

  test('a registration from before tenants were recorded is an operator\'s alone', async () => {
    const t = await s.boot()
    const old = await t.store.register(t.rx.url('/old'), ['x:y'], 's', null)
    expect((await t.as(mineAs[0], 'get', '/webhooks', undefined, mineAs[1])).body).toEqual([])
    expect((await t.as(mineAs[0], 'get', `/webhooks/${old.id}`, undefined, mineAs[1])).status).toBe(404)
    if (operator) expect((await t.as(operator, 'get', '/webhooks')).text).toContain('/old')
    expect((await t.app.webhooks.list()).map((h: { id: string }) => h.id)).toEqual([old.id])
  })
})

// ─── a tenant named per request ───────────────────────────────────────────

/** Shops by header, membership a row: `amy` is in shop 1, and `ops` is an operator in shop 2. */
async function shopApp(over: Record<string, unknown> = {}) {
  const db: any = await createClient({ databases: ':memory:', schema: `
    tenancy { strategy row  column shopId  claim shopId }
    model Item { id Int @id  shopId Int  title String  @@allow(all, true) }
    model Member { id Int @id  shopId Int  userId String  @@tenant(none)  @@allow(all, true) }` })
  await db.asSystem().member.create({ data: { id: 1, shopId: 1, userId: 'amy' } })
  await db.asSystem().member.create({ data: { id: 2, shopId: 2, userId: 'ops' } })
  const auth = stubAuth([{ id: 'amy', isAdmin: true }, { id: 'ops', isAdmin: true, shopIdPlatform: true }])
  const principal = membershipClaim({
    model: 'member', subject: 'userId', tenant: 'shopId', namedBy: 'the X-Shop-Id header',
    tenantFrom: ctx => ctx.caller.headers['x-shop-id'] ?? null,
  })
  const t = await makeApp({ db, auth, principal, ...over })
  const shop = (id: number) => ({ 'x-shop-id': String(id) })
  const ids  = await twoTenants(t, ['amy', shop(1)], ['ops', shop(2)])
  return { ...t, ...ids, shop, db }
}

for (const [name, method, path] of ALL_ROUTES) test(`${name}: a shop admin who leaves the header out, or names a shop they are not in, is refused`, async () => {
  const t = await shopApp()
  expect([t.mine.hook.tenant, t.theirs.hook.tenant]).toEqual(['1', '2'])
  const to   = path({ hook: t.theirs.hook.id, delivery: t.theirs.delivery.id })
  const body = method === 'post' ? { url: t.rx.url('/new'), events: ['x:y'] } : sent(method)
  const unnamed = await t.as('amy', method, to, body)
  expect(unnamed.status).toBe(400)
  expect(unnamed.text).toContain('the X-Shop-Id header')
  expect((await t.as('amy', method, to, body, t.shop(2))).status).toBe(403)
  expect(await t.app.webhooks.list()).toHaveLength(2)
  expect(t.rx.bodies).toEqual([])
})

test('an operator manages every shop until they name one, and one they are not in is refused', async () => {
  const t = await shopApp()
  const list = async (headers?: Record<string, string>) => {
    const res = await t.as('ops', 'get', '/webhooks', undefined, headers)
    return res.status === 200 ? res.body.map((h: { tenant: string }) => h.tenant).sort() : res.status
  }
  expect(await list()).toEqual(['1', '2'])
  expect(await list(t.shop(2))).toEqual(['2'])
  expect(await list(t.shop(1))).toBe(403)
  const made = await t.as('ops', 'post', '/webhooks', { url: t.rx.url('/ops'), events: ['x:y'] })
  expect([made.status, made.body.tenant]).toEqual([201, null])
})

/** Every path a shop's item reached, announced from `scope`. */
const sendItem = async (t: Awaited<ReturnType<typeof shopApp>>, shopId: number, scope: string | null = null) => {
  t.rx.bodies.length = 0
  await t.app.runAs(null, { tenant: scope }, () =>
    t.app.webhooks.deliver('items:created', { id: 1, shopId, title: 'x' }))
  return t.rx.bodies.map(b => b.path).sort()
}

test('a subscriber whose tenant is a membership row is sent that shop\'s rows, whoever announced them', async () => {
  const t = await shopApp()
  await t.store.register(t.rx.url('/amy'), ['items:created'], 's', 'amy', '1')
  await t.store.register(t.rx.url('/amy-anywhere'), ['items:created'], 's', 'amy', null)
  for (const scope of [null, '1', '2']) expect(await sendItem(t, 1, scope)).toEqual(['/amy', '/amy-anywhere'])
  expect(await sendItem(t, 2)).toEqual([])
})

test('a subscriber who has left the shop is sent nothing more, a pending retry included', async () => {
  const t = await shopApp()
  const hook = await t.store.register(t.rx.url('/amy'), ['items:created'], 's', 'amy', '1')
  t.rx.status.code = 500
  expect(await sendItem(t, 1)).toEqual(['/amy'])
  const [pending] = await t.store.getDeliveries({ webhookId: hook.id })
  t.rx.status.code = 200
  await t.db.asSystem().member.delete({ where: { id: 1 } })
  expect(await sendItem(t, 1)).toEqual([])
  const again = await t.as('ops', 'post', `/webhook-deliveries/${pending!.id}/retry`)
  expect(again.body.ok).toBe(false)
  expect(t.rx.bodies).toEqual([])
})

test('a retry reaches a subscriber who still belongs to the shop', async () => {
  const t = await shopApp()
  const hook = await t.store.register(t.rx.url('/amy'), ['items:created'], 's', 'amy', '1')
  t.rx.status.code = 500
  await sendItem(t, 1)
  const [pending] = await t.store.getDeliveries({ webhookId: hook.id })
  t.rx.status.code = 200
  expect((await t.as('ops', 'post', `/webhook-deliveries/${pending!.id}/retry`)).body.ok).toBe(true)
})

test('a registration that speaks for nobody is not handed the tenant by the app\'s own principal', async () => {
  const t = await shopApp({ system: { id: 'app', isSystem: true } })
  await t.store.register(t.rx.url('/nobody'), ['items:created'], 's', null, '1')
  expect(await sendItem(t, 1)).toEqual([])
})

test('an operator whose session holds a tenant is limited to it', async () => {
  const t = await rowApp()
  await twoTenants(t, ['a'], ['b'])
  const res = await t.as('both', 'get', '/webhooks')
  expect(res.text).toContain('/mine')
  expect(res.text).not.toContain('/theirs')
})

test('a bot acting for an operator holds the platform claim too, or is refused', () => {
  const pair = (bot: object) => delegated({ id: 'root', wPlatform: true } as never, { id: 'bot', type: 'bot', ...bot } as never)
  expect(holdsPlatform(pair({ wPlatform: true }), { platform: 'wPlatform' })).toBe(true)
  expect(holdsPlatform(pair({}), { platform: 'wPlatform' })).toBe(false)
  expect(holdsPlatform({ id: 'root' }, {})).toBe(false)
})

test('a row-tenancy client handed over with no data hook still shows an admin their own tenant alone', async () => {
  const db: any = await createClient({ databases: ':memory:', schema: ROW })
  const t = await makeApp({})
  t.app.db = db
  await t.store.register(t.rx.url('/one'), ['x:y'], 's', null, '1')
  await t.store.register(t.rx.url('/two'), ['x:y'], 's', null, '2')
  expect((await t.as('a', 'get', '/webhooks')).body.map((h: { tenant: string }) => h.tenant)).toEqual(['1'])
  expect((await t.as('stray', 'get', '/webhooks')).status).toBe(403)
})

// ─── whose event ──────────────────────────────────────────────────────────

/** One registration per tenant and one in none, over rows whose tenant is not the writer's. */
async function routed() {
  const db: any = await createClient({ databases: ':memory:', schema: ROW })
  const t = await makeApp({ db })
  const sys = db.asSystem()
  // Unannounced, or their own events land in whichever test is counting.
  await sys.note.createMany({ data: [{ id: 1, workspaceId: 1, title: 'one' }], announce: 'none' })
  await sys.line.createMany({ data: [{ id: 5, noteId: 1, text: 'of one' }], announce: 'none' })
  for (const [path, who, tenant] of [['/1', 'a', '1'], ['/2', 'b', '2'], ['/any', null, null]] as const)
    await t.store.register(t.rx.url(path), ['*'], 's', who, tenant)
  const refused: string[] = []
  t.app.events.on('webhook:refused', (e: { reason: string }) => refused.push(e.reason))
  /** Who one announcement was STARTED for: a delivery row, or a refusal by the read rule. */
  const send = async (event: string, payload: unknown, tenant: string | null = null) => {
    t.rx.bodies.length = 0
    await t.app.runAs(null, { tenant }, () => t.app.webhooks.deliver(event, payload))
    return t.rx.bodies.map(b => b.path).sort()
  }
  return { ...t, sys, send, refused }
}

test('a tenant\'s row reaches its own registration whoever wrote it, and no other tenant\'s', async () => {
  const t = await routed()
  // Registered by `b`, who may read nothing of tenant 1; the other by `a`, who may.
  const across = await t.store.register(t.rx.url('/reader-in-2'), ['*'], 's', 'a', '2')
  const row = { id: 1, workspaceId: 1, title: 'one' }
  expect(await t.send('notes:created', row)).toEqual(['/1'])
  expect(await t.send('notes:created', row, '2')).toEqual(['/1'])
  expect((await t.store.getDeliveries({ webhookId: across.id }))).toEqual([])
  expect((await t.store.getDeliveries({ tenant: '1' })).map(d => d.tenant)).toEqual(['1', '1'])
  // The tenant-less one is asked every time and refused as a stranger; `/2` is silent.
  expect(t.refused).toHaveLength(2)
})

test('a write by a job announces to the tenant of the row, not of the job', async () => {
  const t = await routed()
  await t.app.runAs(null, { tenant: '1' }, () => t.sys.note.create({ data: { id: 2, workspaceId: 2, title: 'two' } }))
  for (let i = 0; i < 50 && !t.rx.bodies.length; i++) await Bun.sleep(10)
  await Bun.sleep(30)
  // The regrade the write owes `lines` names no tenant, so it goes to neither.
  expect(t.rx.bodies.map(b => [b.path, b.event])).toEqual([['/2', 'notes:created'], ['/any', 'lines:changed']])
})

test('a row whose copy names no tenant is asked for by id, and through its parent', async () => {
  const t = await routed()
  await t.store.register(t.rx.url('/1-reader'), ['*'], 's', 'a', '1')
  const asked = async (event: string, payload: unknown, scope: string | null = '2') =>
    tenantOfEvent(t.app, { db: t.app.db, event, payload, scope })
  expect(await asked('notes:updated', { id: 1, title: 'one' })).toBe('1')
  expect(await asked('lines:created', { id: 5, noteId: 1, text: 'x' })).toBe('1')
  await t.sys.line.delete({ where: { id: 5 } })
  expect(await asked('lines:removed', { id: 5, noteId: 1, text: 'x' })).toBe('1')
  expect(await asked('notes:updated', { id: 99, title: 'gone' })).toBeNull()
  expect(await asked('lines:removed', { id: 5, text: 'x' })).toBeNull()
  // A lookup that fails has not said the scope is right.
  const real   = t.app.db
  const broken = { $schema: real.$schema, $tenancy: real.$tenancy, $primaryKey: real.$primaryKey, $tenantPath: real.$tenantPath,
    asSystem() { throw new Error('disk gone') } }
  expect(await tenantOfEvent(t.app, { db: broken, event: 'notes:updated', payload: { id: 1 }, scope: '2' })).toBeNull()
  // Coalesced over a tick of writes, in whichever one's scope came first.
  expect(await asked('lines:changed', { model: 'Line', operation: 'regrade', count: null })).toBeNull()
  // About no scoped row, so the scope is the only thing that can say.
  expect(await asked('notes:changed', { model: 'Note', count: 3 })).toBe('2')
  expect(await asked('cities:created', { id: 1, name: 'Rome' })).toBe('2')
  expect(await asked('app:thing', { id: 1 }, null)).toBeNull()
})

test('an event of no row reaches the tenant in scope, and one of no tenant only a registration in none', async () => {
  const t = await routed()
  expect(await t.send('report:made', { total: 1 }, '1')).toEqual(['/1', '/any'])
  expect(await t.send('report:made', { total: 1 }, '2')).toEqual(['/2', '/any'])
  expect(await t.send('report:made', { total: 1 })).toEqual(['/any'])
})

test('two people with one id in two tenants\' files are not each other\'s subscriber', async () => {
  const dir  = mkdtempSync(join(tmpdir(), 'junction-webhook-person-'))
  const path = join(dir, 'schema.lite')
  writeFileSync(path, `tenancy { strategy database  resolve header('x-tenant') }
    database main { path "./app.db" }
    model Doc { id Int @id  ownerId Int  title String  @@allow(read, ownerId == auth().id)  @@allow(create, true) }
    model Person { id Int @id  name String  @@allow(all, true) }`)
  const tenants: any = await createTenantRegistry({ path })
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  for (const name of ['one', 'two']) {
    await tenants.create(name)
    await (await tenants.get(name)).asSystem().person.create({ data: { id: 7, name } })
  }
  let app: any
  const auth = { async verifySession() { return null }, async sessionFor(id: string) {
    const db = await tenants.get(app.tenant())
    return { id: (await db.asSystem().person.findFirst({ where: { id: Number(id) } })).id }
  } }
  const t = await makeApp({ tenants, auth })
  app = t.app
  await app.runAs(null, { tenant: 'one' }, () => app.webhooks.register(t.rx.url('/one'), ['docs:created'], undefined, 7))
  const send = (tenant: string) => app.runAs(null, { tenant }, () => app.webhooks.deliver('docs:created', { id: 1, ownerId: 7, title: tenant }))
  await send('two')
  expect(t.rx.bodies).toEqual([])
  await send('one')
  expect(t.rx.bodies.map(b => b.path)).toEqual(['/one'])
})

test('a registration made in no tenant receives from every tenant\'s database', async () => {
  const t = await tenantApp()
  await t.app.webhooks.register(t.rx.url('/any'), ['docs:filed'], undefined, 'a')
  for (const tenant of ['one', 'two'])
    await t.app.runAs(null, { tenant }, () => t.app.webhooks.deliver('docs:filed', { ...DOC, title: tenant }))
  expect(t.rx.bodies.map(b => JSON.parse(`{${b.data}`).data.title)).toEqual(['one', 'two'])
})

test('a store that drops the tenant is refused at registration', async () => {
  const real  = createSqliteWebhookStore(new Database(':memory:'))
  const store = { ...real, register: (url: string, events: string[], secret?: string, who?: string | number | null) => real.register(url, events, secret, who) }
  const t = await makeApp({ db: await createClient({ databases: ':memory:', schema: ROW }) }, { store })
  expect((await t.as('a', 'post', '/webhooks', { url: t.rx.url('/x'), events: ['*'] })).status).toBe(500)
  expect(await real.list()).toEqual([])
})

test('an app with no tenancy shows every admin every registration, and refuses the same callers as before', async () => {
  const t = await flatApp()
  const { theirs } = await twoTenants(t, ['a'], ['b'])
  expect(theirs.hook.tenant).toBeNull()
  expect((await t.as('a', 'get', '/webhooks')).text).toContain('/theirs')
  expect((await t.as('a', 'get', `/webhook-deliveries/${theirs.delivery.id}`)).status).toBe(200)
  expect((await t.as('low', 'get', '/webhooks')).status).toBe(403)
  expect((await request(t.app).get('/webhooks')).status).toBe(401)
  await t.app.runAs(null, { tenant: 'x' }, () => t.app.webhooks.deliver('x:y', { n: 1 }))
  expect(t.rx.bodies.map(b => b.path).sort()).toEqual(['/mine', '/theirs'])
})

test('a store file from before the columns opens, and its registration belongs to no tenant', async () => {
  const file = new Database(':memory:')
  file.run(`CREATE TABLE webhooks (id TEXT PRIMARY KEY, url TEXT NOT NULL, events TEXT NOT NULL, secret TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL)`)
  file.run(`CREATE TABLE webhook_deliveries (id TEXT PRIMARY KEY, webhook_id TEXT NOT NULL, event TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, next_retry_at INTEGER, delivered_at INTEGER, last_error TEXT, created_at INTEGER NOT NULL)`)
  file.run(`INSERT INTO webhooks VALUES ('h', 'http://x.test', '["*"]', 's', 1, 1)`)
  file.run(`INSERT INTO webhook_deliveries VALUES ('d', 'h', 'x:y', '{}', 'failed', 1, 1, NULL, NULL, 1)`)
  createSqliteWebhookStore(file)
  const store = createSqliteWebhookStore(file)
  expect((await store.getRegistration('h'))!.tenant).toBeNull()
  expect((await store.getDelivery('d'))!.tenant).toBeNull()
  expect(await store.getDeliveries({ tenant: '1' })).toEqual([])
})

// ─── a retry asks again ───────────────────────────────────────────────────

const DOC = { id: 1, ownerId: 'a', title: 'plan', hidden: 'h' }

/** A first delivery to `a` that the receiver refused, with the receiver answering again. */
// `docs:filed` is announced by nothing here, so a write a test makes sends nothing of its own.
async function failedOnce(opts?: Record<string, unknown>) {
  const event = 'docs:filed'
  const t = await flatApp(opts)
  await t.db.asSystem().doc.create({ data: DOC })
  await t.app.webhooks.register(t.rx.url('/hook'), [event], undefined, 'a')
  t.rx.status.code = 500
  await t.app.webhooks.deliver(event, { ...DOC })
  t.rx.status.code = 200
  const [row] = await t.app.webhooks.deliveries()
  expect([row.status, t.rx.bodies.length]).toEqual(['failed', 1])
  return { ...t, id: row.id as string, first: t.rx.bodies[0]!, state: () => t.store.getDelivery(row.id) }
}
type Failed = Awaited<ReturnType<typeof failedOnce>>

const RETRIES: Array<[string, (t: Failed) => Promise<unknown>]> = [
  ['a manual retry',    t => t.as('a', 'post', `/webhook-deliveries/${t.id}/retry`)],
  ['a scheduled retry', t => tick(t, { status: 'failed', nextRetryAt: 1 })],
  // Left pending by a process that died: claimed once `next_retry_at` is past.
  ['a recovered attempt', t => tick(t, { status: 'pending', nextRetryAt: 1 })],
]
async function tick(t: Failed, left: { status: 'failed' | 'pending'; nextRetryAt: number }) {
  await t.store.updateDelivery(t.id, left)
  for (let i = 0; i < 150; i++) {
    const now = await t.state()
    if (now!.status !== left.status || now!.attempts > 1) return
    await Bun.sleep(20)
  }
  throw new Error('no tick retried it')
}

describe('a retry', () => {
  for (const [name, retry] of RETRIES) {
    const opts = name === 'a manual retry' ? undefined : { retryInterval: 1_000 }

    test(`${name} is cancelled once the row is somebody else's`, async () => {
      const t = await failedOnce(opts)
      const refused: unknown[] = []
      t.app.events.on('webhook:refused', (e: unknown) => refused.push(e))
      await t.db.asSystem().doc.update({ where: { id: 1 }, data: { ownerId: 'b' } })
      await retry(t)
      const row = (await t.state())!
      expect([t.rx.bodies.length, row.status, row.nextRetryAt]).toEqual([1, 'cancelled', null])
      expect(row.lastError).toContain('may not read')
      expect(refused).toHaveLength(1)
      expect((await t.store.getRegistration(row.webhookId))!.active).toBe(true)
      expect((await t.store.pendingRetries(Date.now() + 1e9, 100, 1)).map(d => d.id)).toEqual([])
    })

    test(`${name} sends the stored bytes to a subscriber who still may`, async () => {
      const t = await failedOnce(opts)
      // The row has moved on; the event has not.
      await t.db.asSystem().doc.update({ where: { id: 1 }, data: { title: 'renamed' } })
      await retry(t)
      expect((await t.state())!.status).toBe('delivered')
      expect(t.rx.bodies).toEqual([t.first, t.first])
      expect(t.first.data).not.toContain('hidden')
    })
  }

  test('a subscriber deleted since is refused, and an auth provider that is down is a failed attempt', async () => {
    const t = await failedOnce()
    const lookup = spyOn(t.app.auth, 'sessionFor')
    lookup.mockImplementation(async () => { throw new Error('auth is down') })
    const res = await t.app.webhooks.retry(t.id)
    expect([res.ok, t.rx.bodies.length]).toEqual([false, 1])
    expect(res.error).toContain('auth is down')
    const row = (await t.state())!
    expect([row.status, row.attempts]).toEqual(['failed', 2])
    expect(row.nextRetryAt).toBeGreaterThan(Date.now())

    lookup.mockImplementation(async () => null)
    await t.app.webhooks.retry(t.id)
    expect([(await t.state())!.status, t.rx.bodies.length]).toEqual(['cancelled', 1])
  })

  /** `Doc` 1 removed for real while the receiver was refusing. */
  async function removedOnce() {
    const t = await flatApp()
    await t.db.asSystem().doc.create({ data: DOC })
    await t.app.webhooks.register(t.rx.url('/hook'), ['docs:removed'], undefined, 'a')
    t.rx.status.code = 500
    await t.db.asSystem().doc.delete({ where: { id: 1 } })
    let row: any
    for (let i = 0; i < 100 && row?.status !== 'failed'; i++) { await Bun.sleep(10); [row] = await t.app.webhooks.deliveries() }
    expect(row?.status).toBe('failed')
    expect(await t.db.asSystem().doc.findFirst({ where: { id: 1 } })).toBeNull()
    t.rx.status.code = 200
    return { ...t, id: row.id as string }
  }

  test('a removal is still retried once its row is gone, and cancelled for a subscriber it is not about', async () => {
    const t = await removedOnce()
    await t.app.webhooks.retry(t.id)
    expect((await t.store.getDelivery(t.id))!.status).toBe('delivered')
    expect(t.rx.bodies).toEqual([t.rx.bodies[0]!, t.rx.bodies[0]!])

    const other = await removedOnce()
    spyOn(other.app.auth, 'sessionFor').mockImplementation(async () => ({ id: 'b' }))
    await other.app.webhooks.retry(other.id)
    expect([(await other.store.getDelivery(other.id))!.status, other.rx.bodies.length]).toEqual(['cancelled', 1])
  })

  test('a removal whose stored copy lacks what the rule reads is not sent, and not called refused', async () => {
    const t = await flatApp()
    await t.app.webhooks.register(t.rx.url('/hook'), ['vaults:removed'], undefined, 'a')
    t.rx.status.code = 500
    await t.app.webhooks.deliver('vaults:removed', { id: 9, owner: 'a', title: 'x' })
    const [row] = await t.app.webhooks.deliveries()
    expect(row.payload).toEqual({ id: 9, title: 'x' })
    const res = await t.app.webhooks.retry(row.id)
    expect(res.error).toContain('lacks a column')
    expect([(await t.store.getDelivery(row.id))!.status, t.rx.bodies.length]).toEqual(['failed', 1])
  })

  test('a tenant database that will not open is a failed attempt, and the next one asks it again', async () => {
    const t = await tenantApp()
    await t.app.webhooks.register(t.rx.url('/hook'), ['docs:created'], undefined, 'a')
    t.rx.status.code = 500
    await t.app.runAs(null, { tenant: 'one' }, () => t.app.webhooks.deliver('docs:created', { ...DOC }))
    t.rx.status.code = 200
    const [row] = await t.app.webhooks.deliveries()
    expect(row.tenant).toBe('one')

    const open = spyOn(t.tenants, 'get').mockImplementation(async () => { throw new Error('disk gone') })
    // From inside another tenant's work: the event's tenant is asked, not this one.
    const failed = await t.app.runAs(null, { tenant: 'two' }, () => t.app.webhooks.retry(row.id))
    expect(failed.error).toContain('disk gone')
    expect(open.mock.calls).toEqual([['one']])
    expect([(await t.store.getDelivery(row.id))!.status, t.rx.bodies.length]).toEqual(['failed', 1])

    open.mockRestore()
    expect((await t.app.webhooks.retry(row.id)).ok).toBe(true)
  })

  test('cancelled deliveries do not count toward turning a registration off', async () => {
    const t = await failedOnce({ deactivateAfterDead: 1 })
    await t.db.asSystem().doc.update({ where: { id: 1 }, data: { ownerId: 'b' } })
    await t.store.updateDelivery(t.id, { attempts: 6 })
    await t.app.webhooks.retry(t.id)
    const row = (await t.state())!
    expect(row.status).toBe('cancelled')
    expect((await t.store.getRegistration(row.webhookId))!.active).toBe(true)
  })

  test('a test ping is retried with nothing to ask about', async () => {
    const t = await tenantApp()
    const hook = await t.app.webhooks.register(t.rx.url('/hook'), ['docs:created'], undefined, 'a')
    const ping = await t.store.createDelivery(hook.id, 'webhook:test', { test: true })
    expect((await t.app.webhooks.retry(ping.id)).ok).toBe(true)
  })
})
