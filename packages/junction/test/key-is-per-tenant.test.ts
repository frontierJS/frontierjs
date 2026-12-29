import { test, expect, afterEach } from 'bun:test'
import { J, LS, mkApp, http, ws, sleep, stopAll } from './request-path-kit.ts'
afterEach(stopAll)

const DB_SCHEMA = (resolve: string) => `
  tenancy { strategy database  resolve ${resolve} }
  model Order {
    id     Int    @id @default(autoincrement())
    title  String
    byName String @default("")
  }`

async function fleet(resolve: string) {
  const reg = await LS.createTenantRegistry({ schema: DB_SCHEMA(resolve), databases: ':memory:' })
  await reg.create('acme'); await reg.create('globex')
  const rows = async (t: string) => (await (await reg.get(t)).asSystem().order.findMany({})).map((r: any) => r.title)
  return { reg, rows }
}
const person = (id: string, name: string) =>
  ({ id, name, userType: 'user', authMethod: 'session', verifiedAt: 'x', activatedAt: 'x', role: 'member' })
// Whose row an answer is: stamped from the caller, so another person's answer is visible as theirs.
const stamp = (ctx: any) => { ctx.data = { ...ctx.data, byName: ctx.user.name } }

// Each shop has its own people: the token is looked up in the shop the Host names.
test('form a: strategy database, two DIFFERENT people with id 5, one per shop: neither is answered the other\'s stored row', async () => {
  const { reg, rows } = await fleet('subdomain')
  const PEOPLE: any = { 'acme.localhost': { 'tok-ann': person('5', 'ann') }, 'globex.localhost': { 'tok-bob': person('5', 'bob') } }
  const { port } = await mkApp({
    services: [J.createService({ name: 'orders', model: 'Order', hooks: { before: { create: [stamp] } } })],
    app: {
      tenants: reg,
      auth: { verifySession: async (t: string, from: any) => PEOPLE[String(from?.host ?? '').split(':')[0]]?.[t] ?? null },
    },
  })
  const post = (host: string, token: string, title: string, key?: string) =>
    http(port, 'POST', '/orders', { token, body: { title }, headers: { host, ...(key ? { 'idempotency-key': key } : {}) } })

  // Controls: with no key each write lands in its own shop, bob's token is nobody at acme,
  // and the same person repeating a key in ONE shop is replayed.
  expect((await post('acme.localhost', 'tok-ann', 'plain')).json.byName).toBe('ann')
  expect((await post('globex.localhost', 'tok-bob', 'plain')).json.byName).toBe('bob')
  expect(await rows('acme')).toEqual(['plain'])
  expect(await rows('globex')).toEqual(['plain'])

  const ann   = await post('acme.localhost', 'tok-ann', 'keyed', 'order-1')
  const again = await post('acme.localhost', 'tok-ann', 'keyed', 'order-1')
  expect([ann.status, again.status]).toEqual([201, 201])
  expect(again.json).toEqual(ann.json)
  expect(await rows('acme')).toEqual(['plain', 'keyed'])

  const bob = await post('globex.localhost', 'tok-bob', 'keyed', 'order-1')
  expect(bob.status).toBe(201)
  expect({ answeredRowOf: bob.json.byName, globexRows: await rows('globex') })
    .toEqual({ answeredRowOf: 'bob', globexRows: ['plain', 'keyed'] })
}, 20000)

test('form a (strategy row): one member of two workspaces, one key: the write in the second workspace is made', async () => {
  const { db, port } = await mkApp({
    schema: `
      tenancy { strategy row  column workspaceId  claim workspaceId }
      model Member { id Int @id @default(autoincrement())  workspaceId Int  userId String  @@tenant(none) }
      model Order  { id Int @id @default(autoincrement())  workspaceId Int  title String }`,
    services: [J.createService({ name: 'orders', model: 'Order' })],
    app: { principal: J.membershipClaim({
      tenantFrom: (ctx: any) => { const v = ctx.caller?.headers?.['x-workspace-id']; return v ? Number(v) : null },
      model: 'member', subject: 'userId', tenant: 'workspaceId', namedBy: 'X-Workspace-Id',
    }) },
  })
  for (const w of [1, 2]) await db.asSystem().member.create({ data: { workspaceId: w, userId: '5' } })
  const post = (w: number, key?: string) => http(port, 'POST', '/orders',
    { token: 'u5', body: { title: 'x' }, headers: { 'x-workspace-id': String(w), ...(key ? { 'idempotency-key': key } : {}) } })
  const count = async (w: number) => (await db.asSystem().order.findMany({ where: { workspaceId: w } })).length

  // Control: with no key the second workspace gets its row, and workspace 3 (no membership) is refused.
  expect((await post(2)).json.workspaceId).toBe(2)
  expect((await post(3)).status).toBe(403)
  expect(await count(2)).toBe(1)

  const one   = await post(1, 'order-1')
  const again = await post(1, 'order-1')
  expect(one.json.workspaceId).toBe(1)
  expect(again.json).toEqual(one.json)          // a real repeat is still replayed
  expect(await count(1)).toBe(1)

  const two = await post(2, 'order-1')
  expect(two.status).toBe(201)
  expect({ answered: two.json.workspaceId, rowsIn2: await count(2) }).toEqual({ answered: 2, rowsIn2: 2 })
}, 20000)

test('form b: createApp({ tenants }), one user id in two tenants, one key: both writes run, over HTTP and WebSocket', async () => {
  const { reg, rows } = await fleet('header("X-Tenant-Id")')
  const { port } = await mkApp({
    services: [J.createService({ name: 'orders', model: 'Order' })],
    app: { tenants: reg }, config: { http: { callHeaders: ['X-Tenant-Id'] } },
  })
  const s = await ws(port, 'u5')
  const overHttp = async (tenant: string, title: string, key: string) =>
    (await http(port, 'POST', '/orders', { token: 'u5', body: { title }, headers: { 'x-tenant-id': tenant, 'idempotency-key': key } })).json?.title
  const overWs = async (tenant: string, title: string, key: string) =>
    (await s.call('orders', 'create', { title }, { headers: { 'x-tenant-id': tenant, 'idempotency-key': key } })).result?.title

  // Control: different keys write to the tenant each call names, a repeat inside one tenant writes once.
  expect(await overHttp('acme', 'h0', 'c1')).toBe('h0')
  expect(await overHttp('acme', 'h0', 'c1')).toBe('h0')
  expect(await overWs('globex', 'w0', 'c2')).toBe('w0')
  expect({ acme: await rows('acme'), globex: await rows('globex') }).toEqual({ acme: ['h0'], globex: ['w0'] })

  for (const t of ['acme', 'globex']) { await overHttp(t, 'http', 'k-http'); await overWs(t, 'ws', 'k-ws') }
  s.close()
  expect({ acme: await rows('acme'), globex: await rows('globex') })
    .toEqual({ acme: ['h0', 'http', 'ws'], globex: ['w0', 'http', 'ws'] })
}, 20000)
