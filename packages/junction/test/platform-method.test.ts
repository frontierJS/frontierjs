// test/platform-method.test.ts
//
// A custom method declared `tenant: false` under `strategy row` (`FJS-D1431`,
// `FJS-D2320`): the tenant guard is skipped, a platform principal is required
// in its place, and the call's `$.db` carries no tenant claim.
//
// Against a real Litestone client: the failure is one tenant's admin reaching
// every tenant's rows, which reads as success from a stand-in.

import { describe, test, expect, afterAll } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { delegated } from '@frontierjs/toolbelt/gate'
import { createClient, GatePlugin } from '../../litestone/src/index.js'
import { createApp, createService, membershipClaim, $ } from '../index.ts'
import { buildService } from '../src/core/service.ts'
import { manifest } from '../src/plugins/manifest/index.ts'
import { auditDatabase } from './audit-trail-model.ts'
import type { SessionContext } from '../src/auth/types.ts'
import type { PrincipalResolver, PrincipalSetting } from '../index.ts'

const dirs: string[] = []
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }) })

const SCHEMA = (dir: string) => `
  ${auditDatabase(dir)}
  database main { path ":memory:" }
  tenancy { strategy row  column shopId  claim shopId }

  model Shop {
    id   Int    @id @default(autoincrement())
    name String
    @@tenant(none)
    @@gate(0.7.7.7)
  }

  model Member {
    id     Int    @id @default(autoincrement())
    shopId Int
    userId String
    @@tenant(none)
  }

  model Payout {
    id     Int @id @default(autoincrement())
    shopId Int
    amount Int
    @@gate(3.8.8.8)
    @@trail(audit)
  }
`

/** The app's platform claim: an operator, and never a shop's own admin. */
const platform: PrincipalResolver = Object.assign(
  (_ctx: unknown, user: unknown) => ({ shopIdPlatform: !!(user as { operator?: boolean } | null)?.operator }),
  { describe: () => ({ kind: 'platform', model: null, subject: null, tenant: null, standing: null,
                       claims: ['shopIdPlatform'], include: [], namedBy: null }) },
)

const member = membershipClaim({
  model: 'member', subject: 'userId', tenant: 'shopId', namedBy: 'the X-Shop-Id header',
  tenantFrom: () => null,
})

const payouts = () => createService({
  name: 'payouts', model: 'payout',
  methods: ['find', 'ordinary',
    { method: 'run', tenant: false },
    { method: 'opened', tenant: false },
    { method: 'graded', gate: 7, tenant: false }],
  async run() {
    const db = $.db as any
    const rows = await db.asSystem().payout.findMany({ orderBy: { id: 'asc' } })
    return { shops: rows.map((r: any) => r.shopId), own: (await db.payout.findMany({})).length,
             tenant: $.app.tenant(), claim: ($.user as any)?.shopId ?? null }
  },
  async opened() {
    const db   = $.db as any
    const shop = await db.asSystem().shop.create({ data: { name: 'new' } })
    const own  = db.$setAuth({ ...$.user, shopId: shop.id }).asSystem()
    const row  = await own.payout.create({ data: { amount: 9 } })
    return { shop: shop.id, row, seen: (await own.payout.findMany({})).length }
  },
  async graded() { return 'ran' },
  async ordinary() { return 'ran' },
} as any)

async function boot(principal: PrincipalSetting = [member, platform], start = true) {
  const dir = mkdtempSync(join(tmpdir(), 'fjs-platform-'))
  dirs.push(dir)
  const db: any = await createClient({
    schema: SCHEMA(dir), resolveFrom: dir,
    plugins: [new GatePlugin({ getLevel: (u: any) => u ? u.level ?? 4 : 0 })],
  })
  const sys = db.asSystem()
  await sys.shop.create({ data: { name: 'one' } })
  await sys.shop.create({ data: { name: 'two' } })
  await sys.member.create({ data: { shopId: 1, userId: 'both' } })
  await sys.payout.create({ data: { shopId: 1, amount: 1 } })
  await sys.payout.create({ data: { shopId: 2, amount: 2 } })
  const app = createApp({ db, principal, config: { port: 0 } as any })
  app.services.register(payouts())
  if (start) await app._startForTest()
  return { app, db }
}

const as = (user: Record<string, unknown> | null) => ({ user: user as unknown as SessionContext })
const call = (app: any, method: string, opts: any) => app.service('payouts').call(method, null, {}, opts)

const OPERATOR = { id: 'op', operator: true, level: 7 }

describe('a method declared tenant: false', () => {

  test('answers a platform principal naming no tenant, across every tenant (FJS-3091)', async () => {
    const { app } = await boot()
    // $.db without asSystem() is claimless, so it matches no tenant's rows.
    expect(await call(app, 'run', as(OPERATOR))).toEqual({ shops: [1, 2], own: 0, tenant: null, claim: null })
  })

  test('spans tenants for an operator whose session holds a tenant too', async () => {
    const { app } = await boot()
    expect(await call(app, 'run', as({ ...OPERATOR, shopId: 1 })))
      .toEqual({ shops: [1, 2], own: 0, tenant: null, claim: null })
    expect(await call(app, 'run', as({ ...OPERATOR, shopIdAdmitted: 1 })))
      .toMatchObject({ shops: [1, 2], tenant: null })
  })

  test('refuses a tenant\'s own top admin with 403', async () => {
    const { app } = await boot()
    const admin = { id: 'both', shopId: 1, level: 7 }
    for (const method of ['run', 'graded'])
      await expect(call(app, method, as(admin))).rejects.toMatchObject({ status: 403, message: expect.stringMatching(/shopIdPlatform/) })
  })

  test('asks both sides where a bot acts for the operator', async () => {
    const { app } = await boot()
    const pair = (bot: Record<string, unknown>) =>
      delegated({ ...OPERATOR, shopId: 1 }, { id: 'bot', type: 'bot', level: 7, shopId: 1, ...bot }) as Record<string, unknown>
    expect(await call(app, 'run', as(pair({ operator: true })))).toMatchObject({ shops: [1, 2], own: 0, tenant: null })
    await expect(call(app, 'run', as(pair({})))).rejects.toMatchObject({ status: 403 })
  })

  test('still grades the operator, and a stranger is 401', async () => {
    const { app } = await boot()
    await expect(call(app, 'graded', as({ ...OPERATOR, level: 5 }))).rejects.toMatchObject({ status: 403 })
    expect(await call(app, 'graded', as(OPERATOR))).toBe('ran')
    await expect(call(app, 'run', as(null))).rejects.toMatchObject({ status: 401 })
  })

  test('excuses that method alone', async () => {
    const { app } = await boot()
    for (const method of ['find', 'ordinary'])
      await expect(call(app, method, as(OPERATOR))).rejects.toMatchObject({ status: 400 })
  })

  test('creates a tenant\'s first row, narrows to it, and the trail names the operator', async () => {
    const { app, db } = await boot()
    const out = await call(app, 'opened', as(OPERATOR))
    expect(out).toMatchObject({ shop: 3, seen: 1, row: { shopId: 3, amount: 9 } })
    // The trail's insert is deferred one tick.
    await new Promise(r => setImmediate(r))
    const trail = await db.asSystem().auditTrail.findMany({})
    expect(trail.at(-1)).toMatchObject({ operation: 'create', actorId: 'op' })
  })

  test('is listed by describe() and manifest()', async () => {
    const { app } = await boot(undefined, false)
    expect(app.services.get('payouts')!.describe().platformMethods).toEqual(['run', 'opened', 'graded'])

    app.configure(manifest({ devOnly: false }))
    await app.start()
    try {
      const body = await (await fetch(`http://localhost:${app.http.port}/manifest`)).json() as { services: any[] }
      expect(body.services.find(x => x.name === 'payouts').platformMethods).toEqual(['run', 'opened', 'graded'])
    } finally { await app.stop() }
  })
})

describe('tenant: false is refused where it cannot be enforced', () => {

  test('at boot, when no resolver describes the platform claim', async () => {
    await expect(boot(member)).rejects.toThrow(/shopIdPlatform/)
  })

  test('at boot, when the app declares no row tenancy', async () => {
    const db: any = await createClient({ db: ':memory:', schema: 'model Payout { id Int @id }' })
    const app = createApp({ db })
    app.services.register(payouts())
    await expect(app._startForTest()).rejects.toThrow(/strategy row/)
  })

  test('on a CRUD verb, and with a value that is not a boolean', () => {
    const make = (entry: unknown) => () => buildService({ name: 'payouts', methods: [entry], async run() {} } as any)
    expect(make({ method: 'find', tenant: false })).toThrow(/CRUD verb/)
    expect(make({ method: 'run', tenant: 'no' })).toThrow(/not true or false/)
    expect(make({ method: 'run', tenant: true })).not.toThrow()
  })
})
