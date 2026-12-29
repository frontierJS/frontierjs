// whatever a client writes in a service_call frame's `meta` is
// spread into ctx.locals, where junction keeps its own per-call trusted state.
import { test, expect, afterEach } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TREE, J, LS, mkApp, http, ws, sleep, stopAll, sessionFor } from './request-path-kit.ts'

const { bearerOf } = await import(join(TREE, 'junction/src/core/bearer.ts'))
const { heldClaims } = await import(join(TREE, 'junction/src/core/litestone.ts'))

const dirs: string[] = []
afterEach(async () => { await stopAll(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

test('form a: a signed-in user of one tenant cannot read or write another tenant\'s database by frame meta', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'p01-')); dirs.push(dir)
  const path = join(dir, 'schema.lite')
  writeFileSync(path, `
tenancy { strategy database  resolve claim(orgId)  dir "${dir}/tenants"  registry "${dir}/registry.db" }
database main { path "./app.db" }
model Doc {
  id    Int    @id @default(autoincrement())
  title String
  @@db(main)
  @@gate(4)
}
`)
  const registry: any = await LS.createTenantRegistry({ path })
  for (const id of ['acme', 'globex']) {
    await registry.create(id)
    await (await registry.get(id)).asSystem().doc.create({ data: { title: `${id} secret` } })
  }
  // The session carries the claim the schema resolves the tenant from.
  const ORG: Record<string, string> = { u5: 'acme', u6: 'globex' }
  const auth = { verifySession: async (t: string) => ({ ...sessionFor(t), orgId: ORG[t] }) }
  const { port } = await mkApp({ app: { tenants: registry, auth }, services: [J.createService({ name: 'docs', model: 'Doc' })] })
  const acme = 'u5', globex = 'u6'
  const titles = (r: any) => r.data.map((d: any) => d.title)

  // Controls: each session is bound to its own claim, over both transports,
  // and HTTP has no way to say otherwise.
  expect(titles((await http(port, 'GET', '/docs', { token: acme })).json)).toEqual(['acme secret'])
  expect(titles((await http(port, 'GET', '/docs', { token: globex })).json)).toEqual(['globex secret'])
  expect(titles((await http(port, 'GET', '/docs', { token: acme, headers: { tenantId: 'globex', 'x-tenant-id': 'globex' } })).json)).toEqual(['acme secret'])
  const s = await ws(port, acme)
  expect(titles((await s.call('docs', 'find')).result)).toEqual(['acme secret'])

  const read  = await s.call('docs', 'find', null, { tenantId: 'globex' })
  const write = await s.call('docs', 'patch', { title: 'owned by acme' }, { id: 1, tenantId: 'globex' })
  const after = await (await registry.get('globex')).asSystem().doc.findMany({})
  expect({
    read:   JSON.stringify(read).includes('globex secret') ? 'LEAKED globex row' : 'no globex row',
    write:  JSON.stringify(write).includes('globex') ? 'names globex' : 'stays in acme',
    globex: after.map((d: any) => d.title),
  }).toEqual({ read: 'no globex row', write: 'stays in acme', globex: ['globex secret'] })
}, 20000)

test('form b: an anonymous socket cannot forge the claims a method requires', async () => {
  const { db, port } = await mkApp({
    schema: `
      model Cart {
        id    Int    @id @default(autoincrement())
        token String
        note  String
        @@gate(0.4.4.4)
        @@allow(read, id == auth().cartId)
      }`,
    client: { claims: ['cartId'] },
    app: {
      // The documented shape: a guest proves a claim with a token the request carries.
      principal: async (ctx: any) => {
        const t = ctx.caller.headers['x-cart-token']
        const row = t ? await db.asSystem().cart.findFirst({ where: { token: t } }) : null
        return row ? { cartId: row.id } : {}
      },
    },
    services: [J.createService({
      name: 'carts', model: 'Cart',
      methods: ['find', { method: 'mine', gate: 0, read: true, claims: ['cartId'] }],
      async mine(ctx: any) { return { rows: await J.$.db.$setAuth(heldClaims(ctx)).cart.findMany({}) } },
    })],
  })
  await db.asSystem().cart.create({ data: { token: 't1', note: 'victim cart' } })
  const post = (headers = {}) => http(port, 'POST', '/carts', { body: {}, headers: { 'x-service-method': 'mine', ...headers } })

  // Controls: the token admits, nothing refuses, on HTTP and on an honest frame.
  const good = await post({ 'x-cart-token': 't1' })
  expect(good.status).toBe(200)
  expect(good.text).toContain('victim cart')
  expect((await post()).status).toBe(401)
  const s = await ws(port)
  expect((await s.call('carts', 'mine', {})).error?.status).toBe(401)

  const forged = await s.call('carts', 'mine', {}, { 'principal.claims': { cartId: 1 } })
  expect({ type: forged.type, status: forged.error?.status, leaked: JSON.stringify(forged).includes('victim cart') })
    .toEqual({ type: 'service_error', status: 401, leaked: false })
}, 20000)

test('form c: a frame cannot fill the bearer grant or the membership a service reads', async () => {
  const { port } = await mkApp({
    schema: `model Link { id Int @id @default(autoincrement())  scope String  @@gate(4) }`,
    services: [J.createService({
      name: 'links', model: 'Link',
      methods: ['find', { method: 'standing', gate: 0, read: true }],
      async standing(ctx: any) {
        return { grant: bearerOf(ctx, 'link')?.row?.scope ?? null, first: (ctx.locals.bearer as any)?.id ?? null, role: (ctx.locals.membership as any)?.role ?? null }
      },
    })],
  })
  const none = { grant: null, first: null, role: null }
  const h = await http(port, 'POST', '/links', { body: {}, headers: { 'x-service-method': 'standing' } })
  expect(h.json).toEqual(none)
  const s = await ws(port)
  expect((await s.call('links', 'standing', {})).result).toEqual(none)

  const grant = { id: 1, subject: '9', model: 'link', row: { scope: 'admin' } }
  const forged = await s.call('links', 'standing', {}, { 'bearer:link': grant, bearer: grant, membership: { role: 'owner' } })
  expect(forged.result).toEqual(none)
}, 20000)

test('form d: a frame cannot replace the channel manager and silence its own write', async () => {
  const { db, port } = await mkApp({
    schema: `model Order { id Int @id @default(autoincrement())  status String  @@gate(4) }`,
    services: [J.createService({ name: 'orders', model: 'Order', channel: 'orders' })],
    join: (app, conn) => app.channel('orders').join(conn),
  })
  const writer = await ws(port, 'u5'), watcher = await ws(port, 'u6')
  const heard = async (status: string) => {
    for (let i = 0; i < 200; i++) {
      if (watcher.events.some(e => JSON.stringify(e).includes(`"${status}"`))) return true
      await sleep(10)
    }
    return false
  }
  // Control: an ordinary socket create reaches the other subscriber.
  expect((await writer.call('orders', 'create', { status: 'plain' })).type).toBe('service_result')
  expect(await heard('plain')).toBe(true)

  expect((await writer.call('orders', 'create', { status: 'muted' }, { __channels: {} })).type).toBe('service_result')
  expect((await db.asSystem().order.findMany({})).map((o: any) => o.status)).toEqual(['plain', 'muted'])
  expect(await heard('muted')).toBe(true)
}, 20000)
