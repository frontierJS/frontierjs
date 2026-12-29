import { afterEach, describe, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { TREE, cleanup, http, junction, litestone, mkApp, tmp, until } from './kit.ts'

afterEach(cleanup)

describe('a queue first named inside a request', () => {
// A worker built inside a service call must not keep that call's tenant for the jobs it runs later.

const registries: any[] = []
afterEach(async () => { await cleanup(); for (const r of registries.splice(0)) await r.close?.() })

/** A real Junction app over two real tenant databases, acme and globex, each with its own notes. */
async function fleet() {
  const dir = tmp(), path = join(dir, 'schema.lite')
  writeFileSync(path, `
tenancy {
  strategy database
  dir      "${dir}/tenants"
  registry "${dir}/registry.db"
}
model Note {
  id   Int    @id @default(autoincrement())
  body String
}
`)
  const registry: any = await (await litestone()).createTenantRegistry({ path })
  registries.push(registry)
  for (const id of ['acme', 'globex']) await registry.create(id)

  const saw: any[] = []
  const report = async (ctx: any) => {
    saw.push({ jobIsFor: ctx.tenantId, appSays: ctx.app.tenant() })
    // Follow-up work, queued the ordinary way: no tenant named, so it is the job's own.
    await ctx.app.jobs.dispatch('save-note', { body: ctx.data.body })
  }
  const { createService } = await junction()
  const { app, jobs } = await mkApp({
    app: { tenants: registry },
    setup: (a: any, j: any) => {
      j.handle('save-note', async (ctx: any) => { await ctx.app.service('notes').create({ body: ctx.data.body }) })
      a.services.register(createService({ name: 'notes', model: 'Note' }))
      // Turns a feature on while the app is serving; its jobs get a queue of their own.
      a.services.register(createService({
        name: 'feature', methods: ['create'],
        async create(ctx: any) {
          if (ctx.data.how === 'handle') j.handle('report', report, { queue: 'reports' })
          else                           j.schedule('report', '0 0 1 1 *', report, { queue: 'reports' })
          return { on: true }
        },
      }))
    },
  })
  const notes = async (t: string) =>
    (await (await registry.get(t)).asSystem().note.findMany({})).map((n: any) => n.body)
  const child = () => jobs.list({ limit: 50 }).find((r: any) => r.name === 'save-note')
  const settled = (r: any) => r && ['done', 'dead'].includes(r.status)
  return { app, jobs, saw, notes, child, settled }
}

for (const how of ['handle', 'schedule']) {
  test(`a queue first named by ${how}() inside acme's request runs globex's jobs as globex`, async () => {
    const { app, jobs, saw, notes, child, settled } = await fleet()
    await app.runAs(null, { tenant: 'acme' }, () => app.service('feature').create({ how }))

    // Later, outside that request, a job for the other tenant.
    await jobs.dispatch('report', { body: 'globex private' }, { tenant: 'globex' })
    await until(() => settled(child()), 8000, 'the follow-up job')

    expect({ saw, childTenant: child().tenant_id, acme: await notes('acme'), globex: await notes('globex') }).toEqual({
      saw: [{ jobIsFor: 'globex', appSays: 'globex' }],
      childTenant: 'globex', acme: [], globex: ['globex private'],
    })
  }, 15000)
}

test('on such a queue, a job stated to belong to no tenant is in no tenant', async () => {
  const { app, jobs, saw, child } = await fleet()
  await app.runAs(null, { tenant: 'acme' }, () => app.service('feature').create({ how: 'handle' }))
  await jobs.dispatch('report', { body: 'nobody' }, { tenant: null })
  const row = await until(child, 8000, 'the follow-up job')
  expect({ saw, childTenant: row.tenant_id }).toEqual({ saw: [{ jobIsFor: null, appSays: null }], childTenant: null })
}, 15000)
})

describe('the outbox relay', () => {
// Candidate 37. A committed call kicks the outbox relay, and that kick also hands over rows OTHER
// work left owed. Those rows must keep their own tenant and must not be filed under the kicking request.

const dbs: any[] = []
afterEach(async () => { await cleanup(); for (const d of dbs.splice(0)) d.$close() })

/** Every tenant's rows share one database; the bearer's `workspaceId` claim says which are theirs. */
async function boot() {
  const J: any = await junction()
  const { outbox } = await import(join(TREE, 'junction/src/plugins/outbox/index.ts'))
  const { createClient }: any = await litestone()
  const OUTBOX = (await Bun.file(join(TREE, 'junction/db/outbox.lite')).text()).replace('  @@db(main)\n', '')
  const db: any = await createClient({ db: ':memory:', schema: `
tenancy { strategy row  column workspaceId  claim workspaceId }
claim workspaceId
model Order {
  id          Int    @id @default(autoincrement())
  workspaceId String
  title       String
}
${OUTBOX}
extend model OutboxMessage { @@tenant(none) }
` })
  dbs.push(db)

  const ran: any[] = []
  const it = await mkApp({
    app:   { db, system: { id: 'system', role: 'system' } },
    users: { uA: { workspaceId: 'A' } },
    setup(app: any, jobs: any) {
      // The sweep is a minute away, so the only relay pass after boot is a request's own kick.
      app.configure(outbox({ intervalMs: 60_000 }))
      for (const name of ['fleet-report', 'order-mail'])
        jobs.handle(name, async (ctx: any) => {
          const orders = await app.withDb((d: any) => d.asSystem().order.count())
          ran.push({ name, tenant: ctx.tenantId, scope: app.tenant(), orders })
        })
      app.services.register(J.createService({
        name: 'orders', model: 'Order', methods: ['create'], transactional: ['create'],
        async create(ctx: any) {
          const row = await J.$.db.order.create({ data: { title: ctx.data.title } })
          await J.$.enqueue('order-mail', { orderId: row.id })
          return row
        },
      }))
    },
  })
  /** The app's own work, in no tenant and no request: what a fleet-wide cron leaves owed. */
  const owe = () => db.asSystem().$transaction((tx: any) =>
    it.app.outbox.enqueueOn(tx, 'fleet-report', { secret: 'every tenant' }))
  /** Tenant A posts one order over HTTP, under a request id of its own. */
  const post = async (id: string) => {
    const r = await http(it.port, 'POST', '/orders', { token: 'uA', body: { title: 'x' }, headers: { 'x-request-id': id } })
    expect(r.status).toBe(201)
  }
  return { ...it, db, ran, owe, post }
}
const row = (jobs: any, id: string) => jobs.find(`outbox:${id}`)

test('work recorded in no tenant stays in no tenant when another tenant\'s request delivers it', async () => {
  const { db, jobs, ran, owe, post } = await boot()
  await db.asSystem().order.create({ data: { workspaceId: 'B', title: 'another tenant\'s' } })
  const id = await owe()
  expect((await db.asSystem().outboxMessage.findUnique({ where: { id } })).tenantId).toBeNull()

  await post('req-of-A-1')
  await until(() => ran.length === 2, 8000, 'both jobs')

  // The request's own job is tenant A's, which is right.
  expect(ran.find(r => r.name === 'order-mail').tenant).toBe('A')
  // The fleet-wide one is nobody's: in the scope its handler ran in, in the rows it could
  // see there (one order of A's, one of B's), and on the job row.
  expect(ran.find(r => r.name === 'fleet-report')).toEqual({ name: 'fleet-report', tenant: null, scope: null, orders: 2 })
  expect(row(jobs, id).tenant_id).toBeNull()
}, 20_000)

test('a request\'s correlation id finds only the jobs that request started', async () => {
  const { jobs, ran, owe, post } = await boot()
  const id = await owe()

  await post('req-of-A-1')
  await until(() => ran.length === 2, 8000, 'both jobs')

  // Its own job is found, and nothing else is: the other one (payload included) is not this request's.
  expect(jobs.findByCorrelation('req-of-A-1').map((j: any) => j.name)).toEqual(['order-mail'])
  expect(row(jobs, id).correlation_id).toBeNull()
}, 20_000)
})

describe('runAs naming another tenant', () => {
// Work handed to another tenant with app.runAs(null, { tenant }) from inside a
// person's request. Real rows (tenancy { strategy row }), real HTTP, real queue.

const SCHEMA = `
  tenancy { strategy row  column accountId  claim accountId }
  model Note {
    id        Int    @id @default(autoincrement())
    accountId String
    title     String
  }
`

/** User 5 is signed in to tenant A. `inCall` runs inside their notes.share call. */
async function boot(inCall: (app: any, jobs: any) => Promise<unknown>) {
  const L: any = await litestone(), J: any = await junction()
  const db: any = await L.createClient({ db: ':memory:', schema: SCHEMA })
  const ran: any[] = []
  const { app, port } = await mkApp({
    users: { u5: { accountId: 'A' } },
    app: { db, system: { id: 'system', role: 'system' } },
    setup(app: any, jobs: any) {
      app.services.register(J.createService({ name: 'notes', model: 'Note' }))
      app.services.register(J.createService({
        name: 'share', methods: ['create'],
        async create() { await inCall(app, jobs); return { ok: true } },
      }))
      jobs.handle('note', async (ctx: any) => {
        ran.push({ who: ctx.data.who, tenant: ctx.tenantId, scope: app.tenant() })
        if (ctx.tenantId) await app.service('notes').create({ title: 'by job ' + ctx.data.who })
      })
    },
  })
  const r = await http(port, 'POST', '/share', { token: 'u5', body: {} })
  expect(r.status).toBeLessThan(300)
  const rows = async () => (await db.asSystem().note.findMany({})).map((n: any) => `${n.accountId}: ${n.title}`).sort()
  return { app, ran, rows }
}

test('a job queued inside runAs(null, { tenant: B }) from a call in tenant A runs in B', async () => {
  const seen: any = {}
  const { ran, rows } = await boot(async (app, jobs) => {
    await app.runAs(null, { tenant: 'B' }, async () => {
      seen.tenant = app.tenant()
      // The same block's own service write, to show which tenant the block is in.
      await app.service('notes').create({ title: 'direct' })
      await jobs.dispatch('note', { who: 'x' })
    })
    seen.after = app.tenant()                          // the call itself is still in A
  })
  await until(async () => (await rows()).length === 2, 8000, 'the job to write its note')
  expect(await rows()).toEqual(['B: by job x', 'B: direct'])
  expect(ran[0]).toEqual({ who: 'x', tenant: 'B', scope: 'B' })
  expect(seen).toEqual({ tenant: 'B', after: 'A' })
}, 15000)

test('a job queued inside runAs(null, { tenant: null }) from a call in tenant A belongs to no tenant', async () => {
  const seen: any = {}
  const { ran } = await boot(async (app, jobs) => {
    await app.runAs(null, { tenant: null }, async () => {
      seen.tenant = app.tenant()
      await jobs.dispatch('note', { who: 'x' })
    })
  })
  await until(() => ran.length === 1, 8000, 'the job to run')
  expect(ran[0].tenant).toBeNull()
  expect(seen.tenant).toBeNull()
}, 15000)
})
