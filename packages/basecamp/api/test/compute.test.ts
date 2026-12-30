// api/test/compute.test.ts
// The cloud boundary: a token becomes an account, an account becomes an
// address, and the address answers in this app's own vocabulary.
//
// Two tiers, and they answer different questions.
//
// **The dialect** is graded against a hand-written `send`. No app, no conduit,
// no socket — just *given these bytes from the vendor, what does this app
// believe*. Every one of these is a claim about a vendor's JSON and would be
// untestable through a mock that returned the app's own shapes. There are two
// vendors here, and the second one is the point: one connector cannot show a
// boundary is generic, it can only show a boundary is consistent with itself
// (`docs/provisioning.md` § P4).
//
// **The seam** is graded through the REAL app: conduit resolves the credential
// out of an `@encrypted` column, writes an `Authorization` header, and a real
// listener on a real port checks it. That is the half a fake cannot reach —
// a descriptor whose ref is wrong fails there and nowhere else, which is
// exactly how every outbound call to an Outpost was broken for two phases
// (`FJS-349`).
//
// **And the two are graded TOGETHER** — the last describe runs one script
// against both clouds and asserts they answer in the same words. Two dialect
// tiers side by side prove each connector agrees with its own stand-in; only
// the pair can say whether `ComputeConnector` is a translation layer or a
// second spelling of DigitalOcean.
//
// Where the stand-in is comes from `registerAccount(…, { address })` and NOT
// from an environment variable. `core/env.ts` snapshots `process.env` when it
// first loads, so a variable set inside `beforeAll` is invisible the moment any
// other test file has imported the app first — the connector then points at the
// REAL DigitalOcean, which is where three of these tests sent their reads until
// the address became a parameter. The descriptor carries it, so nothing about
// import order can change what a send reaches.

import { test, expect, describe, beforeAll, afterAll } from 'bun:test'
import { join } from 'node:path'
import { ensureCert }  from '@frontierjs/outpost/cert'
import { generateSigningKeys } from '@frontierjs/toolbelt/signature'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir }      from 'node:os'
import { createTestEnv, sessionContext } from '@frontierjs/testing'
import { GatePlugin }    from '@frontierjs/litestone'
import { basecampGateLevel }       from '../src/core/gate.ts'
import { buildBasecampApp }        from '../src/app.ts'
import { startDoSink } from '@frontierjs/conduit-digitalocean/sink'
import { startHzSink } from '@frontierjs/conduit-hetzner/sink'
import { connectorFor, targetFor, markFor, fleetMark, priceIn, backupCost } from '../src/providers/compute/index.ts'
import { registerAccount, sendVia } from '../src/providers/compute/accounts.ts'
import serverDestroy from '../src/jobs/server-destroy.job.ts'
import type { ComputeProvider }    from '../../db/schema.d.ts'

// The certificate a machine's command port answers with, which enrollment pins
// on its Conduit target (FJS-1603). Every enrollment below presents it.
const CERT = ensureCert(mkdtempSync(join(tmpdir(), 'basecamp-outpost-cert-'))).cert
// The pair a machine makes at enrollment; every enrollment below sends its public half.
const MACHINE = await generateSigningKeys()

const SCHEMA     = join(import.meta.dir, '..', '..', 'db', 'schema.lite')
const MIGRATIONS = join(import.meta.dir, '..', '..', 'db', 'migrations')
const ENC_KEY    = '0'.repeat(64)
const sink       = startDoSink()
const SINK       = `http://localhost:${sink.port}`
const hzSink     = startHzSink()
const HZ_SINK    = `http://localhost:${hzSink.port}`
/** The stand-in's token, which is 64 characters and carries no prefix — DO's
 *  starts `dop_v1_` and Hetzner's does not, which is itself a difference a
 *  screen validating one vendor's shape would get wrong. */
const HZ_TOKEN   = 'hz'.padEnd(64, '0')

const digitalOcean: any = connectorFor('digitalocean')
const hetzner: any      = connectorFor('hetzner')

/** Register this account against the STAND-IN. Every seam test goes through
 *  here, so no assertion below can reach a real vendor by accident.
 *
 *  It THROWS on a null rather than answering one: a null means the row named a
 *  cloud with no connector, and every caller below would then send to a target
 *  that does not exist and read the failure as the thing it was asserting. */
const registerAt = async (secret: any, address: string): Promise<string> => {
  const target = await registerAccount(app, secret, { address })
  if (!target) throw new Error(`registerAt: ${secret.name} registered nothing`)
  return target
}
const registerAtSink = (secret: any) => registerAt(secret, SINK)
const registerAtHz   = (secret: any) => registerAt(secret, HZ_SINK)

let env: any, app: any, ws: any, account: any, hzAccount: any, owner: any

beforeAll(async () => {
  env = await createTestEnv({
    schema: SCHEMA, migrations: MIGRATIONS, encryptionKey: ENC_KEY,
    plugins: [new GatePlugin({ getLevel: basecampGateLevel })],
    api: ({ db, path }: any) => buildBasecampApp({ db, dbPath: path }),
  })
  app = env.app
  // Every step of a provision and a destroy is driven by hand below. With the
  // queue running, `servers.provision` and `servers.destroy` also dispatch the
  // jobs that drive the same steps: they race the assertions, and a provision
  // asleep in its 5 s poll at `env.close` outlasts caravan's shutdown grace and
  // the hook's timeout together (FJS-1173).
  app.jobs.queue('fleet').pause({ reason: 'compute.test drives the steps itself' })

  const sys  = env.system as any
  const uniq = Math.random().toString(36).slice(2, 8)
  const acct = await sys.account.create({ data: { slug: `do-${uniq}`, displayName: 'DO' } })
  owner = await sys.user.create({ data: { email: `o-${uniq}@x.co`, accountId: acct.id } })
  ws = await sys.workspace.create({
    data: { accountId: acct.id, name: 'Fleet', slug: `fleet-${uniq}` },
  })
  // A membership, because a standing here is per WORKSPACE and read off this
  // row — without it the owner is an authenticated stranger to their own fleet.
  const { grantsFor } = await import('../src/core/capabilities.ts')
  await sys.workspaceMember.create({ data: {
    workspaceId: ws.id, userId: owner.id, role: 'owner', capabilities: grantsFor('owner'),
  }})

  // The workspace rides on the SESSION. A principal with no workspace is
  // refused by the tenant claim guard before any service runs — which is the
  // declaration working, not a fixture detail to route around.
  owner = sessionContext({ id: owner.id, workspaceId: ws.id })
  account = await sys.secret.create({ data: {
    workspaceId: ws.id, name: 'do-main', kind: 'providerKey',
    providerKind: 'digitalocean', data: JSON.stringify({ token: 'dop_v1_devtoken' }),
  }})
  hzAccount = await sys.secret.create({ data: {
    workspaceId: ws.id, name: 'hz-main', kind: 'providerKey',
    providerKind: 'hetzner', data: JSON.stringify({ token: HZ_TOKEN }),
  }})
})

afterAll(async () => { sink.stop(); hzSink.stop(); await env?.close?.() })

// ─── The dialect ─────────────────────────────────────────────────────────

/** A `send` that answers whatever the test hands it. No transport. */
const canned = (answers: Record<string, unknown>, status = 200) =>
  async (req: { path: string }) => {
    const key = Object.keys(answers).find(k => req.path.startsWith(k))
    return key
      ? { data: answers[key], status }
      : { data: null, status: 404, error: { kind: 'client_error' } }
  }

describe('the DigitalOcean dialect', () => {
  test('a price of dollars crosses as minor units and a currency', async () => {
    const cat = await digitalOcean.catalog(canned({
      '/v2/regions': { regions: [] },
      '/v2/sizes':   { sizes: [{ slug: 's', description: 'S', vcpus: 1, memory: 1024, disk: 25,
                                 price_monthly: 24, regions: ['nyc3'] }] },
      '/v2/images':  { images: [] },
    }))
    // The map's KEYS are the availability list — DO states one price and the
    // regions that have the size, so the entry is filled per region.
    expect(cat.sizes[0].prices).toEqual({ nyc3: 2400 })
    expect(cat.sizes[0].currency).toBe('USD')
  })

  test('a price that is not a whole cent ROUNDS rather than truncating', async () => {
    // The negative control for the line above: `24` passes under a `* 100` that
    // drops the fraction, under `Math.floor`, and under `Math.round`. Only a
    // value with a fraction of a cent separates them.
    const cat = await digitalOcean.catalog(canned({
      '/v2/regions': { regions: [] },
      '/v2/sizes':   { sizes: [{ slug: 'c-4', price_monthly: 84.005, vcpus: 4, memory: 8192,
                                 disk: 50, regions: [] }] },
      '/v2/images':  { images: [] },
    }))
    // No regions on this size, so the price is nowhere — and that is the
    // rounding still being asserted, through `priceIn` on a size that has one.
    const priced = await digitalOcean.catalog(canned({
      '/v2/regions': { regions: [] },
      '/v2/sizes':   { sizes: [{ slug: 'c-4', price_monthly: 84.005, vcpus: 4, memory: 8192,
                                 disk: 50, regions: ['nyc3'] }] },
      '/v2/images':  { images: [] },
    }))
    expect(cat.sizes[0].prices).toEqual({})
    expect(priceIn(priced.sizes[0], 'nyc3')).toBe(8401)
  })

  test("DO's four words are normalized, and a fifth is `unknown` rather than a guess", async () => {
    const state = async (s: string) => (await digitalOcean.machine(
      canned({ '/v2/droplets/': { droplet: { id: 1, status: s, networks: { v4: [] } } } }), '1'
    ))!.status

    expect(await state('active')).toBe('running')
    expect(await state('new')).toBe('starting')
    expect(await state('off')).toBe('off')
    expect(await state('archive')).toBe('deleting')
    // The one that matters: a word this app has never seen must NOT land on the
    // nearest thing, because every one of those words drives a state machine.
    expect(await state('migrating')).toBe('unknown')
  })

  test('the PUBLIC address is chosen, never the private one', async () => {
    const m = await digitalOcean.machine(canned({ '/v2/droplets/': { droplet: {
      id: 1, status: 'active',
      networks: { v4: [{ ip_address: '10.0.0.9', type: 'private' },
                       { ip_address: '203.0.113.9', type: 'public' }] },
    }}}), '1')
    expect(m!.ipAddress).toBe('203.0.113.9')
  })

  test('a machine still building has no address, and that is not an error', async () => {
    const m = await digitalOcean.machine(canned({ '/v2/droplets/': { droplet: {
      id: 1, status: 'new', networks: { v4: [] },
    }}}), '1')
    expect(m!.ipAddress).toBeNull()
    expect(m!.status).toBe('starting')
  })

  test('a size the vendor lists with no price is sold nowhere, never priced 0; every size is x86', async () => {
    // A missing price read as 0 would offer the size free in every region it names.
    const cat = await digitalOcean.catalog(async (req: { path: string }) => ({ status: 200, data:
      req.path.startsWith('/v2/sizes') ? { sizes: [
        { slug: 's-free', vcpus: 1, memory: 512, disk: 10, regions: ['nyc3', 'fra1'] },
        { slug: 's-1vcpu-1gb', vcpus: 1, memory: 1024, disk: 25, price_monthly: 6, regions: ['nyc3'] },
      ] } : req.path.startsWith('/v2/regions') ? { regions: [] } : { images: [] } }))
    expect(cat.sizes.map((s: any) => [s.slug, s.prices, s.arch])).toEqual([
      ['s-free', {}, 'x86'],
      ['s-1vcpu-1gb', { nyc3: 600 }, 'x86'],
    ])
  })

  test('a 404 is *the vendor no longer has it*; any other failure is not knowing', async () => {
    // The distinction the caller turns into a `reportDestroyed` move, so
    // collapsing them destroys a machine's row over a bad request.
    const gone = await digitalOcean.machine(
      async () => ({ data: null, status: 404, error: { kind: 'client_error' } }), '1')
    expect(gone).toBeNull()

    await expect(digitalOcean.machine(
      async () => ({ data: null, status: 400, error: { kind: 'client_error' } }), '1'
    )).rejects.toThrow(/^DigitalOcean: refused/)

    // And a transport that never reached the vendor must not read as *gone*
    // either — conduit answers this shape with no status at all.
    await expect(digitalOcean.machine(
      async () => ({ data: null, error: { kind: 'timeout' } }), '1'
    )).rejects.toThrow(/timeout/)
  })

  test('one failed call in a catalog fails the catalog, rather than half of one', async () => {
    // A picker rendering regions with an empty size list looks like an account
    // with no sizes, which is a sentence nobody wrote.
    await expect(digitalOcean.catalog(async (req: { path: string }) =>
      req.path.startsWith('/v2/sizes')
        ? { data: null, status: 401, error: { kind: 'auth_failed' } }
        : { data: { regions: [], images: [] }, status: 200 }
    )).rejects.toThrow(/auth_failed/)
  })

  // The policy and the list, as `GET /v2/droplets/<id>/backups[/policy]`
  // answered on the real account (`IDEAS/machine-backups.md` 0.1).
  const backupsOf = (policy: unknown, backups: unknown[] = [], actions: unknown[] = []) => digitalOcean.backups(canned({
    '/v2/droplets/1/backups/policy': { policy },
    '/v2/droplets/1/backups':        { backups, links: {}, meta: { total: backups.length } },
    '/v2/droplets/1/actions':        { actions, links: {}, meta: { total: actions.length } },
  }), '1')

  test('backups off is the flag and nothing else, and reads as off', async () => {
    expect(await backupsOf({ droplet_id: 1, backup_enabled: false })).toEqual({
      enabled: false, plan: null, hour: null, weekday: null,
      windowHours: null, retentionDays: null, taken: [], pending: false,
    })
  })

  test('a backup action still in progress reads as pending; any other action does not', async () => {
    const off = { droplet_id: 1, backup_enabled: false }
    expect((await backupsOf(off, [], [
      { id: 7, type: 'enable_backups', status: 'in-progress' },
    ]))!.pending).toBe(true)
    expect((await backupsOf(off, [], [
      { id: 8, type: 'enable_backups', status: 'completed' },
      { id: 9, type: 'reboot',         status: 'in-progress' },
    ]))!.pending).toBe(false)
  })

  test('a weekly plan carries its weekday, a daily one has none, and hour 0 is midnight', async () => {
    const weekly = await backupsOf({ droplet_id: 1, backup_enabled: true, backup_policy: {
      plan: 'weekly', weekday: 'SUN', hour: 16, window_length_hours: 4, retention_period_days: 28 } })
    expect(weekly).toMatchObject({ enabled: true, plan: 'weekly', weekday: 'SUN', hour: 16,
                                   windowHours: 4, retentionDays: 28 })

    const daily = await backupsOf({ droplet_id: 1, backup_enabled: true, backup_policy: {
      plan: 'daily', hour: 0, window_length_hours: 4, retention_period_days: 7 } })
    expect(daily).toMatchObject({ plan: 'daily', weekday: null, hour: 0 })
  })

  test('a per-GiB plan is read by its own name, never as the nearest one Basecamp offers', async () => {
    // `custom_daily` read as `daily` would put 30% of the droplet on the cost
    // line for a plan DigitalOcean prices per GiB of disk.
    const custom = await backupsOf({ droplet_id: 1, backup_enabled: true, backup_policy: {
      plan: 'custom_daily', hour: 8, window_length_hours: 4, retention_period_days: 14 } })
    expect(custom!.plan).toBe('custom_daily')
    expect(custom!.retentionDays).toBe(14)
    expect(backupCost(digitalOcean, custom!.plan!, { priceMinor: 600, currency: 'USD' }))
      .toEqual({ unestimated: 'custom plan' })
    // And never asked for: Basecamp knows neither its price nor its retention range.
    await expect(digitalOcean.setBackups(async () => { throw new Error('sent') }, '1',
      { plan: custom!.plan as any, hour: 8 })).rejects.toThrow(/daily or weekly.*custom_daily/)
  })

  test('the cost estimate is the vendor’s share of the size price, and says why when there is none', () => {
    const price = { priceMinor: 600, currency: 'USD' }
    expect(backupCost(digitalOcean, 'weekly', price)).toEqual({ monthlyMinor: 120, currency: 'USD' })
    expect(backupCost(digitalOcean, 'daily',  price)).toEqual({ monthlyMinor: 180, currency: 'USD' })
    expect(backupCost(connectorFor('hetzner')!, 'daily', { priceMinor: 449, currency: 'EUR' }))
      .toEqual({ monthlyMinor: 90, currency: 'EUR' })
    // A machine Basecamp did not buy has no price on `Server.plan`.
    expect(backupCost(digitalOcean, 'daily', null)).toEqual({ unestimated: 'size price unknown' })
  })

  test('taken backups are newest first, whatever order DO listed them in', async () => {
    const b = await backupsOf({ droplet_id: 1, backup_enabled: true, backup_policy: { plan: 'daily', hour: 20 } }, [
      { id: 11, name: 'a', created_at: '2026-11-02T20:08:16Z', size_gigabytes: 61.5, type: 'backup' },
      { id: 12, name: 'b', created_at: '2026-11-03T20:08:16Z', size_gigabytes: 61.96, type: 'backup' },
    ])
    expect(b!.taken).toEqual([
      { id: '12', at: '2026-11-03T20:08:16Z', sizeGb: 61.96 },
      { id: '11', at: '2026-11-02T20:08:16Z', sizeGb: 61.5 },
    ])
  })

  test('a droplet DO no longer has is null; a refused read throws rather than reading as off', async () => {
    expect(await digitalOcean.backups(
      async () => ({ data: null, status: 404, error: { kind: 'client_error' } }), '1')).toBeNull()

    // A token without `image:read` is refused the list. *Off* there would tell
    // a person their box has no backups when it may have seven.
    await expect(digitalOcean.backups(async (req: { path: string }) =>
      req.path.includes('/policy')
        ? { data: { policy: { backup_enabled: true } }, status: 200 }
        : { data: { id: 'forbidden', message: 'You are not authorized' }, status: 403, error: { kind: 'auth_failed' } },
      '1')).rejects.toThrow(/^DigitalOcean: auth_failed \(forbidden\) — You are not authorized; the token needs the image:read scope$/)
  })

  test('a 403 names the scope the refused request needed, since DO names none', async () => {
    const denied = { data: { id: 'forbidden', message: 'You are not authorized' }, status: 403, error: { kind: 'client_error' } }
    for (const [path, scope] of [['/policy', 'droplet:read'], ['/backups?', 'image:read'], ['/actions', 'actions:read']]) {
      await expect(digitalOcean.backups(async (req: { path: string }) =>
        req.path.includes(path) ? denied : { data: {}, status: 200 }, '1'))
        .rejects.toThrow(`the token needs the ${scope} scope`)
    }
  })

  // What `setBackups` sends, given the policy the droplet keeps now.
  const setOn = async (kept: unknown, policy: any) => {
    const sent: any[] = []
    const ok = await digitalOcean.setBackups(async (req: any) => {
      if (req.method === 'POST') { sent.push(req.body); return { data: { action: {} }, status: 201 } }
      return { data: { policy: kept }, status: 200 }
    }, '1', policy)
    return { ok, sent }
  }
  const OFF  = { droplet_id: 1, backup_enabled: false }
  const KEPT = { droplet_id: 1, backup_enabled: true, backup_policy: {
    plan: 'weekly', weekday: 'SUN', hour: 16, window_length_hours: 4, retention_period_days: 28 } }

  test('the current policy picks the action: enable where none, change where another, nothing where the same', async () => {
    expect((await setOn(OFF, { plan: 'daily', hour: 20 })).sent)
      .toEqual([{ type: 'enable_backups', backup_policy: { plan: 'daily', hour: 20 } }])
    // A weekly plan carries its day as `weekday`, the spelling the read answers.
    expect((await setOn(KEPT, { plan: 'weekly', hour: 4, weekday: 'WED' })).sent)
      .toEqual([{ type: 'change_backup_policy', backup_policy: { plan: 'weekly', hour: 4, weekday: 'WED' } }])
    expect(await setOn(KEPT, { plan: 'weekly', hour: 16, weekday: 'SUN' })).toEqual({ ok: true, sent: [] })
    expect((await setOn(KEPT, null)).sent).toEqual([{ type: 'disable_backups' }])
    expect(await setOn(OFF, null)).toEqual({ ok: true, sent: [] })
  })

  test('a policy DigitalOcean cannot hold is refused by name, before anything is sent', async () => {
    const never = async () => { throw new Error('sent') }
    await expect(digitalOcean.setBackups(never, '1', { plan: 'daily', hour: 3 })).rejects.toThrow(/0, 4, 8.*not 3/)
    await expect(digitalOcean.setBackups(never, '1', { plan: 'daily', hour: null })).rejects.toThrow(/not no hour/)
    await expect(digitalOcean.setBackups(never, '1', { plan: 'weekly', hour: 4 })).rejects.toThrow(/names its day/)
    await expect(digitalOcean.setBackups(never, '1', { plan: 'daily', hour: 4, weekday: 'SUN' })).rejects.toThrow(/names no day/)
  })

  test('a droplet DO no longer has answers false; a refused action throws naming the scope it needed', async () => {
    expect(await digitalOcean.setBackups(
      async () => ({ data: null, status: 404, error: { kind: 'client_error' } }), '1', null)).toBe(false)
    await expect(digitalOcean.setBackups(async (req: any) => req.method === 'POST'
      ? { data: { id: 'forbidden', message: 'You are not authorized' }, status: 403, error: { kind: 'auth_failed' } }
      : { data: { policy: OFF }, status: 200 },
      '1', { plan: 'daily', hour: 20 })).rejects.toThrow(/^DigitalOcean: auth_failed \(forbidden\) — You are not authorized; the token needs the droplet:update scope$/)
  })
})

// ─── The seam ────────────────────────────────────────────────────────────

describe('an account is an address', () => {
  test('the target names the ACCOUNT, not the vendor', async () => {
    const target = await registerAtSink(account)
    expect(target).toBe(`provider:digitalocean:${account.id}`)
  })

  test('two accounts at one cloud are two addresses', async () => {
    // `FJS-1020` in one assertion: keyed on the vendor alone, the second
    // registration overwrites the first and one workspace spends the other's
    // token.
    const second = await (env.system as any).secret.create({ data: {
      workspaceId: ws.id, name: 'do-second', kind: 'providerKey',
      providerKind: 'digitalocean', data: JSON.stringify({ token: 'dop_v1_other' }),
    }})
    const a = await registerAtSink(account)
    const b = await registerAtSink(second)
    expect(a).not.toBe(b)
    expect(await app.conduit.resolve(a)).toBeTruthy()
    expect(await app.conduit.resolve(b)).toBeTruthy()
  })

  test('the descriptor carries a REF and the material is nowhere in it', async () => {
    const target     = await registerAtSink(account)
    const descriptor = await app.conduit.resolve(target)
    expect(descriptor.auth.ref).toBe(`secret:${account.id}#token`)
    expect(JSON.stringify(descriptor)).not.toContain('dop_v1_devtoken')
  })

  test('the token is resolved out of an @encrypted column and reaches the vendor', async () => {
    // The whole seam in one call: conduit reads `secret:<id>#token`, decrypts,
    // writes `Authorization: Bearer …`, and a real listener checks it.
    const target = await registerAtSink(account)
    const cat    = await digitalOcean.catalog(sendVia(app, target))
    expect(cat.regions.length).toBeGreaterThan(0)
    expect(priceIn(cat.sizes.find((s: any) => s.slug === 's-2vcpu-4gb'), 'nyc3')).toBe(2400)
  })

  test('an unavailable region is carried through as unavailable', async () => {
    const target = await registerAtSink(account)
    const cat    = await digitalOcean.catalog(sendVia(app, target))
    expect(cat.regions.find((r: any) => r.slug === 'ams2').available).toBe(false)
  })

  test('verify ASKS the vendor — and a token it rejects does not verify', async () => {
    // Paired, because a verify that answered false for everything would satisfy
    // any test that only checked the refusal.
    const good = await registerAtSink(account)
    expect(await digitalOcean.verify(sendVia(app, good))).toBe(true)

    const bad = await (env.system as any).secret.create({ data: {
      workspaceId: ws.id, name: 'do-revoked', kind: 'providerKey',
      providerKind: 'digitalocean', data: JSON.stringify({ token: 'dop_v1_wrong' }),
    }})
    expect(await digitalOcean.verify(sendVia(app, await registerAtSink(bad)))).toBe(false)
  })

  test('a cloud with no connector registers nothing, and is not an error', async () => {
    // A workspace may hold a key for something Basecamp cannot speak to. That
    // is a fact about the fleet, not a startup failure.
    //
    // The subject used to be `hetzner`, which had no connector until there was
    // one. `custom` is what the enum has left, and it is not a stand-in for a
    // missing case: it is the value meaning *no cloud*, which is the same
    // question asked of the one member that can never have an answer.
    const nowhere = await (env.system as any).secret.create({ data: {
      workspaceId: ws.id, name: 'somewhere-else', kind: 'providerKey',
      providerKind: 'custom', data: JSON.stringify({ token: 'x' }),
    }})
    // The raw call, not the throwing helper: a null IS the assertion here.
    expect(await registerAccount(app, nowhere, { address: SINK })).toBeNull()

    // The control, and it is what stops the row above passing for the wrong
    // reason: a `registerAccount` that answered null for everything would
    // satisfy it, and it is exactly what a mis-registered CONNECTORS map looks
    // like. The second cloud is asked, because the first one is asked
    // everywhere else in this file.
    const hz = await (env.system as any).secret.create({ data: {
      workspaceId: ws.id, name: 'hz', kind: 'providerKey',
      providerKind: 'hetzner', data: JSON.stringify({ token: 'x' }),
    }})
    expect(await registerAccount(app, hz, { address: SINK }))
      .toBe(`provider:hetzner:${hz.id}`)
  })

  test('a secret that is not a provider key is not an account', async () => {
    const key = await (env.system as any).secret.create({ data: {
      workspaceId: ws.id, name: 'deploy-key', kind: 'sshKey',
      data: JSON.stringify({ private: 'x' }),
    }})
    expect(await registerAccount(app, key, { address: SINK })).toBeNull()
  })
})

describe('the schema refuses an account that names no vendor', () => {
  test('a provider key without a providerKind is refused at the Data boundary', async () => {
    // Not a service check — the table itself. `asSystem()` cannot get past it
    // either, which is what makes it a rule rather than a convention.
    await expect((env.system as any).secret.create({ data: {
      workspaceId: ws.id, name: `nameless-${Math.random()}`, kind: 'providerKey',
      data: JSON.stringify({ token: 'x' }),
    }})).rejects.toThrow(/names the vendor/)
  })

  test('every other kind may leave it null', async () => {
    const row = await (env.system as any).secret.create({ data: {
      workspaceId: ws.id, name: `generic-${Math.random()}`, kind: 'generic',
      data: JSON.stringify({ v: 1 }),
    }})
    expect(row.providerKind).toBeNull()
  })
})

// ─── The guard ───────────────────────────────────────────────────────────

describe('spending money is refused by default', () => {
  test('a GET at a real vendor address is fine — a read costs no money', async () => {
    // The pair that makes the guard a guard rather than a blanket refusal. If
    // reads were blocked too, every assertion below would pass against a
    // mechanism that simply broke the connector.
    const target = await registerAccount(app, account, { address: 'https://api.digitalocean.com' })
    const send   = sendVia(app, target!)
    // It will fail at DigitalOcean — the token is not real — but it must fail
    // THERE, having been sent, rather than being refused here.
    const res = await send({ method: 'GET', path: '/v2/account' })
    expect(res.error?.kind).toBe('auth_failed')
  })

  test('a POST at a real vendor address is REFUSED before anything is sent', async () => {
    const target = await registerAccount(app, account, { address: 'https://api.digitalocean.com' })
    await expect(sendVia(app, target!)({ method: 'POST', path: '/v2/droplets', body: {} }))
      .rejects.toThrow(/has not said it means to/)
  })

  test('and so is a DELETE', async () => {
    const target = await registerAccount(app, account, { address: 'https://api.digitalocean.com' })
    await expect(sendVia(app, target!)({ method: 'DELETE', path: '/v2/droplets/1' }))
      .rejects.toThrow(/refusing to DELETE/)
  })

  test('a POST at a stand-in on localhost is allowed', async () => {
    // The other half of the pair: the guard must not make the sink unusable,
    // or every provisioning test would have to disable it and it would be
    // testing nothing.
    const target = await registerAtSink(account)
    const made   = await digitalOcean.create(sendVia(app, target!), {
      name: 'guard-ok', region: 'nyc3', size: 's-1vcpu-1gb', image: 'ubuntu-24-04-x64',
      userData: '#!/bin/bash\ntrue', mark: markFor('guard'),
    })
    expect(made.providerServerId).toBeTruthy()
  })

  test('the refusal names an address that is not loopback, whatever the host', async () => {
    // Fail-closed: the test is *is this a stand-in on my machine*, never *is
    // this one of the vendor origins I remembered to list*. A host nobody
    // recognizes is treated as real.
    const target = await registerAccount(app, account, { address: 'https://cloud.example.internal' })
    await expect(sendVia(app, target!)({ method: 'POST', path: '/v2/droplets', body: {} }))
      .rejects.toThrow(/cloud\.example\.internal/)
  })
})

// ─── Making and unmaking a machine ───────────────────────────────────────

describe('a machine is made, and can be unmade', () => {
  const spec = (over: Record<string, unknown> = {}) => ({
    name: 'prod-web-01', region: 'nyc3', size: 's-2vcpu-4gb', image: 'ubuntu-24-04-x64',
    userData: '#!/bin/bash\ntrue', mark: markFor('abc'), ...over,
  })

  test('a create sends the spec and answers the vendor id', async () => {
    sink.reset()
    const send = sendVia(app, await registerAtSink(account))

    const made = await digitalOcean.create(send, spec())
    expect(made.providerServerId).toBeTruthy()
    expect(sink.created).toHaveLength(1)
    expect(sink.created[0]).toMatchObject({ region: 'nyc3', size: 's-2vcpu-4gb' })
  })

  test('the user_data crosses whole — it is the entire install', async () => {
    sink.reset()
    const send = sendVia(app, await registerAtSink(account))
    await digitalOcean.create(send, spec({ userData: '#!/bin/bash\necho hello' }))
    expect((sink.created[0] as any).user_data).toContain('echo hello')
  })

  test('the MARK crosses as DO spells it, and it is the only thread back to an orphan', async () => {
    sink.reset()
    const send = sendVia(app, await registerAtSink(account))
    await digitalOcean.create(send, spec({ mark: markFor('xyz') }))
    // Flat colon-joined strings, which is DO's spelling and not the caller's:
    // the caller stated `{ fleet, serverId }` and never a tag.
    expect((sink.created[0] as any).tags).toEqual(['basecamp', 'basecamp:server:xyz'])
  })

  test('and it comes back OUT of the machine, which is what makes an orphan nameable', async () => {
    // The round trip, and the half that had no reader at all: the identity tag
    // was written and nothing ever read it, so a reconciliation sweep answered
    // a vendor id and a person had to go and look.
    sink.reset()
    const send = sendVia(app, await registerAtSink(account))
    const made = await digitalOcean.create(send, spec({ mark: markFor('round-trip') }))

    expect((await digitalOcean.machine(send, made.providerServerId))!.serverId).toBe('round-trip')
    // The control: the seeded droplet carries no tags, so a reader that
    // answered something for everything would report one here too.
    expect((await digitalOcean.machine(send, '901'))!.serverId).toBeNull()
  })

  test('a new machine is `starting` and has no address — never `running`', async () => {
    // A create answers before the machine is up at every cloud. A caller that
    // read the create response as *ready* would work against a fake and fail
    // against every real vendor.
    sink.reset()
    const send = sendVia(app, await registerAtSink(account))
    const made = await digitalOcean.create(send, spec())
    const seen = await digitalOcean.machine(send, made.providerServerId)
    expect(seen!.status).toBe('starting')
    expect(seen!.ipAddress).toBeNull()
  })

  test('once the cloud brings it up it is `running` WITH an address', async () => {
    sink.reset()
    const send = sendVia(app, await registerAtSink(account))
    const made = await digitalOcean.create(send, spec())
    sink.boot(made.providerServerId, '203.0.113.77')
    const seen = await digitalOcean.machine(send, made.providerServerId)
    expect(seen!.status).toBe('running')
    expect(seen!.ipAddress).toBe('203.0.113.77')
  })

  test('a size the region does not offer is refused BY THE VENDOR', async () => {
    // The picker filters sizes by region; this is what happens when something
    // gets past it. It must be an error, not a machine of the wrong shape.
    sink.reset()
    const send = sendVia(app, await registerAtSink(account))
    await expect(digitalOcean.create(send, spec({ size: 'c-4', region: 'fra1' })))
      .rejects.toThrow(/^DigitalOcean: refused \(unprocessable_entity\) — size c-4 is not offered in fra1$/)
  })

  test('an unavailable region is refused too', async () => {
    const send = sendVia(app, await registerAtSink(account))
    await expect(digitalOcean.create(send, spec({ region: 'ams2' })))
      .rejects.toThrow(/^DigitalOcean: refused \(unprocessable_entity\) — size s-2vcpu-4gb is not offered in ams2$/)
  })

  test('the refusal carries the vendor\'s OWN sentence, not just the status', async () => {
    // Conduit fills `error.message` with the status line; the reason is in the
    // body `sendVia` hands over as `data`.
    const send = sendVia(app, await registerAtSink(account))
    await expect(digitalOcean.create(send, spec({ region: 'ams2' })))
      .rejects.toThrow(/size s-2vcpu-4gb is not offered in ams2/)
    await expect(digitalOcean.create(send, spec({ size: 'nope' })))
      .rejects.toThrow(/unknown size nope/)
  })

  test('a destroy removes it, and running it AGAIN still answers true', async () => {
    // Idempotent on purpose: every path into a destroy is a job that may be
    // redelivered, and a destroy that throws the second time is one that cannot
    // be retried to completion.
    sink.reset()
    const send = sendVia(app, await registerAtSink(account))
    const made = await digitalOcean.create(send, spec())

    expect(await digitalOcean.destroy(send, made.providerServerId)).toBe(true)
    expect(await digitalOcean.machine(send, made.providerServerId)).toBeNull()
    expect(await digitalOcean.destroy(send, made.providerServerId)).toBe(true)
  })

  test('reconciliation finds a machine by tag — the orphan case', async () => {
    // The only question that can find what nothing on this side recorded, which
    // is why it is a LIST and not a lookup.
    sink.reset()
    const send = sendVia(app, await registerAtSink(account))
    await digitalOcean.create(send, spec({ mark: markFor('orphan') }))

    const found = await digitalOcean.marked(send, markFor('orphan'))
    expect(found).toHaveLength(1)

    // And the negative control: the seeded droplet carries no tag, so a search
    // that ignored the filter would return it too.
    expect(await digitalOcean.marked(send, markFor('nobody'))).toHaveLength(0)

    // The fleet mark is the OTHER question and it must answer differently: one
    // sweep covers every machine this app made, which is what reconciliation
    // has instead of the id it is trying to discover.
    expect(await digitalOcean.marked(send, fleetMark())).toHaveLength(1)
  })
})

// ─── Enrollment ──────────────────────────────────────────────────────────

describe('a machine claims its own credential', () => {
  test('a token matches its hash inside the window', async () => {
    const { mintEnrollToken, enrollTokenMatches } = await import('../src/providers/compute/enrollment.ts')
    const t = mintEnrollToken()
    expect(enrollTokenMatches(t.token, t.hash, t.expiresAt)).toBe(true)
  })

  test('a wrong token, an expired window and a missing hash all refuse', async () => {
    const { mintEnrollToken, enrollTokenMatches } = await import('../src/providers/compute/enrollment.ts')
    const t = mintEnrollToken()
    expect(enrollTokenMatches('bcen_wrong', t.hash, t.expiresAt)).toBe(false)
    expect(enrollTokenMatches(t.token, t.hash, new Date(Date.now() - 1))).toBe(false)
    expect(enrollTokenMatches(t.token, null, t.expiresAt)).toBe(false)
    expect(enrollTokenMatches(null, t.hash, t.expiresAt)).toBe(false)
  })

  test('the cloud-init carries the TOKEN and no credential', async () => {
    const { mintEnrollToken, cloudInit } = await import('../src/providers/compute/enrollment.ts')
    const t  = mintEnrollToken()
    const ci = cloudInit({ serverId: 's1', basecampUrl: 'https://basecamp', token: t.token, outpostPort: 8180 })

    // What must be in it: the one-time token and where to spend it. The URL is
    // assembled from variables now, because the same script is what a person
    // pastes on an imported machine — so the four inputs are set at the top
    // rather than baked through the body.
    expect(ci).toContain(t.token)
    expect(ci).toContain('SERVER_ID="s1"')
    expect(ci).toContain('BASECAMP_URL="https://basecamp"')
    expect(ci).toContain('"$BASECAMP_URL/servers/$SERVER_ID/enroll"')
    // What must NOT be: a credential. Metadata is readable by anything on the
    // box; the machine makes its key pair in the script instead.
    expect(ci).toContain('openssl genpkey -algorithm ed25519')
    expect(ci).not.toContain('OUTPOST_SECRET')
    // And the hash is not in there either — it is what the DATABASE keeps.
    expect(ci).not.toContain(t.hash)
  })

  // FJS-D564: the Outpost configures Caddy through its admin API and keeps no
  // copy of the routes, so the unit that runs it must be the one that resumes
  // the last saved config. The plain `caddy` unit loads a Caddyfile and starts
  // with no routes after every restart.
  test('the install runs Caddy as the resuming admin-API unit', async () => {
    const { installScript } = await import('../src/providers/compute/enrollment.ts')
    const script = installScript()
    expect(script).toContain('apt_install_missing caddy')
    expect(script).toContain('systemctl disable --now caddy.service')
    expect(script).toContain('rm -f /var/lib/caddy/.config/caddy/autosave.json')
    expect(script).toContain('systemctl enable --now caddy-api.service')
  })

  // FJS-1763: every signed command is refused past 300 seconds of skew, and an
  // imported machine is whatever its owner made, so the install may not lean on
  // the image shipping a sync daemon. Two daemons running is a fight, so the
  // one it installs displaces timesyncd.
  test('the install puts a time-sync daemon on the machine and enables it', async () => {
    const { installScript } = await import('../src/providers/compute/enrollment.ts')
    const script = installScript()
    expect(script).toMatch(/apt_install [^\n]*\bchrony\b/)
    expect(script).toContain('systemctl enable --now chrony.service')
  })

  // FJS-2712: the grader and the install are two statements of one setting, so
  // each control the install satisfies is marked in both and the marks agree in
  // both directions; one moved without the other is a box graded against a
  // step it never ran.
  test('every control hardened at install names a marker in the script, and no marker is without one', async () => {
    const { installScript } = await import('../src/providers/compute/enrollment.ts')
    const { HARDENED_AT_INSTALL, CONTROL_IDS } = await import('../src/domain/host/posture.ts')
    const script  = installScript()
    const markers = [...script.matchAll(/^# posture: (\S+)$/gm)].map(m => m[1])
    expect(HARDENED_AT_INSTALL.length).toBeGreaterThan(0)
    expect([...new Set(markers)].sort()).toEqual([...HARDENED_AT_INSTALL].sort())
    for (const id of markers) expect(CONTROL_IDS).toContain(id)
  })

  test('the install turns on security updates, closes password ssh and drops unasked inbound traffic', async () => {
    const { installScript } = await import('../src/providers/compute/enrollment.ts')
    const script = installScript()
    expect(script).toMatch(/apt_install [^\n]*\bunattended-upgrades\b/)
    expect(script).toContain('APT::Periodic::Unattended-Upgrade "1";')
    expect(script).toContain('Unattended-Upgrade::Automatic-Reboot "false";')
    expect(script).toContain('codename=${distro_codename}-security')
    // FJS-3462: the timer's first pass can be a day after enrollment.
    expect(script).toMatch(/^timeout \d+ systemctl start apt-daily-upgrade\.service/m)
    // FJS-3469: a systemd upgrade inside that pass ends systemctl's wait early,
    // and a systemctl call that lands in the re-exec is refused by the bus; the
    // wrapper retries it, and the wait runs under bash so it inherits the wrapper.
    expect(script).toMatch(/^systemctl\(\) \{$/m)
    expect(script).toContain('export -f systemctl')
    expect(script).toMatch(/^timeout \d+ bash -c 'while \[ "\$\(systemctl show -P ActiveState apt-daily-upgrade\.service\)" = activating \]/m)
    expect(script).toContain('/etc/ssh/sshd_config.d/10-basecamp.conf')
    expect(script).toContain('PasswordAuthentication no')
    expect(script).toContain('PermitRootLogin prohibit-password')
    expect(script).toContain('MaxAuthTries 3')
    expect(script).toMatch(/hook input priority 0; policy drop;/)
    // Docker's own rules live in the same nftables; a flush takes every
    // container's networking down with it.
    expect(script).not.toContain('flush ruleset')
    expect(script).toContain('$SSH_PORTS')
    expect(script).toContain('$OUTPOST_PORT')
  })

  // FJS-4830: a key this sshd skips is not a way in, so turning passwords off
  // for it shuts the box. OpenSSH 10.4 knows ssh-mldsa44-ed25519 and leaves it
  // off, so only `sshd -T` answers. The step runs in a real shell, its paths
  // moved under a temp directory and its sshd answering a fixed list.
  test('password ssh is closed only for a key the machine\'s own sshd accepts', async () => {
    const { installScript } = await import('../src/providers/compute/enrollment.ts')
    const { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } = await import('node:fs')
    const { join } = await import('node:path')
    const { tmpdir } = await import('node:os')
    const step = installScript().match(/^# posture: ssh\.root-key-only\n([\s\S]*?^fi$)/m)?.[1] ?? ''
    expect(step).toContain('10-basecamp.conf')

    const OLD  = 'pubkeyacceptedalgorithms ssh-ed25519-cert-v01@openssh.com,ssh-ed25519,ecdsa-sha2-nistp256,rsa-sha2-512,rsa-sha2-256'
    const NEW  = `${OLD},ssh-mldsa44-ed25519`
    const V8_2 = OLD.replace('pubkeyacceptedalgorithms', 'pubkeyacceptedkeytypes')
    const closes = (root: string, sshd = OLD, user = '') => {
      const dir = mkdtempSync(join(tmpdir(), 'enroll-ssh-'))
      try {
        for (const d of ['root/.ssh', 'home/sam/.ssh', 'etc']) mkdirSync(join(dir, d), { recursive: true })
        if (root) writeFileSync(join(dir, 'root/.ssh/authorized_keys'), root)
        if (user) writeFileSync(join(dir, 'home/sam/.ssh/authorized_keys'), user)
        const moved = step
          .replaceAll('/root/.ssh', `${dir}/root/.ssh`)
          .replaceAll('/home/*', `${dir}/home/*`)
          .replaceAll('/etc/ssh/sshd_config.d', `${dir}/etc`)
          .replaceAll('/run/sshd', `${dir}/run`)
        const stubs = `set -euo pipefail\nsystemctl() { :; }\nsshd() { [ "$1" = -t ] || printf '%s\\n' 'port 22' '${sshd}'; }\n`
        const ran = Bun.spawnSync(['bash', '-c', stubs + moved])
        expect(ran.exitCode).toBe(0)
        const closed = existsSync(join(dir, 'etc/10-basecamp.conf'))
        expect(ran.stderr.toString().includes('password login is left on')).toBe(!closed)
        return closed
      } finally { rmSync(dir, { recursive: true, force: true }) }
    }

    const ED = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA me@laptop\n'
    const PQ = 'ssh-mldsa44-ed25519 AAAAE3NzaC1tbGRzYTQ0LWVkMjU1MTk me@laptop\n'
    expect(closes(PQ)).toBe(false)
    expect(closes('mldsa44-ed25519 AAAAD21sZHNhNDQtZWQyNTUxOQ me@laptop\n')).toBe(false)
    expect(closes('ssh-dss AAAAB3NzaC1kc3MAAACBAP me@laptop\n')).toBe(false)
    expect(closes(PQ, NEW)).toBe(true)
    expect(closes(PQ + ED)).toBe(true)
    expect(closes(PQ, OLD, ED)).toBe(true)
    expect(closes(ED)).toBe(true)
    expect(closes(ED, V8_2)).toBe(true)
    // sshd names an RSA key by its signatures and authorized_keys by its type.
    expect(closes('ssh-rsa AAAAB3NzaC1yc2EAAAADAQAB me@laptop\n')).toBe(true)
    expect(closes('no-pty,command="echo hi there" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA\n')).toBe(true)
    expect(closes(`# ${ED}`)).toBe(false)
    expect(closes('')).toBe(false)
    // An sshd that answers nothing is not evidence of a way in.
    expect(closes(ED, '')).toBe(false)
  })

  // FJS-2772: a published port is DNAT'd and forwarded, never input, so the
  // inbound policy does not reach it. The forward chain drops every DNAT'd
  // connection whose host port is not in the set the Outpost fills on /deploy.
  test('the install drops forwarded traffic to a published port nothing declared', async () => {
    const { installScript } = await import('../src/providers/compute/enrollment.ts')
    const script  = installScript()
    const ruleset = script.match(/<<NFTEOF\n([\s\S]*?)\nNFTEOF/)?.[1] ?? ''
    expect(ruleset).toMatch(/set exposed \{\s*type inet_service/)
    expect(ruleset).toMatch(/hook forward priority -1; policy accept;/)
    expect(ruleset).toContain('ct original proto-dst @exposed accept')
    expect(ruleset).toMatch(/^\s*ct status dnat drop$/m)

    // The ruleset loads in a real nft, in a network namespace of its own.
    const filled = ruleset.replaceAll('$SSH_PORTS', '22').replaceAll('$OUTPOST_PORT', '8180')
    const probe  = Bun.spawnSync(['unshare', '-rn', 'nft', '-c', '-f', '-'], { stdin: new TextEncoder().encode(filled) })
    if (probe.exitCode === null || /not found|Operation not permitted|unshare failed/i.test(probe.stderr.toString())) return
    expect(probe.stderr.toString()).toBe('')
    expect(probe.exitCode).toBe(0)
  })

  // A read-only copy's `--internal` network blocks the internet but not the
  // bridge's gateway, which is the box: sshd, the Outpost and Caddy all answered
  // a copy before the install dropped its bridge. Drawn in a namespace of its
  // own: a veth named fjs-copy0 is the host's end, the other end a second
  // namespace standing in for the copy, under the install's own ruleset.
  test('the install drops a read-only copy dialing the box, and keeps the box dialing the copy', async () => {
    const { installScript } = await import('../src/providers/compute/enrollment.ts')
    const ruleset = (installScript().match(/<<NFTEOF\n([\s\S]*?)\nNFTEOF/)?.[1] ?? '')
      .replaceAll('$SSH_PORTS', '22').replaceAll('$OUTPOST_PORT', '8180')
    expect(ruleset).toMatch(/ct state established,related accept\n(?:.*\n)*?\s*iifname "fjs-copy0" drop/)

    const listen = (port: number) =>
      `'${process.execPath}' -e 'Bun.listen({ hostname: "0.0.0.0", port: ${port}, socket: { data() {} } }); setInterval(() => {}, 1e9)' &`
    const script = `
      set -e
      dial() { if timeout 1 bash -c "exec 3<>/dev/tcp/$1/$2" 2>/dev/null; then echo open; else echo closed; fi; }
      export -f dial
      ip link set lo up
      unshare -n sleep 30 & COPY=$!
      sleep 0.2
      ip link add fjs-copy0 type veth peer name copy0
      ip link set copy0 netns $COPY
      ip addr add 172.21.0.1/16 dev fjs-copy0; ip link set fjs-copy0 up
      nsenter -t $COPY -n sh -c 'ip link set lo up; ip addr add 172.21.0.2/16 dev copy0; ip link set copy0 up'
      nft -f - <<'RULES'
${ruleset}
RULES
      ${[22, 80, 443, 8180].map(listen).join('\n      ')}
      nsenter -t $COPY -n ${listen(8080)}
      sleep 0.5
      for port in 22 80 443 8180; do nsenter -t $COPY -n bash -c "dial 172.21.0.1 $port"; done
      dial 172.21.0.2 8080
      kill $(jobs -p) 2>/dev/null || true
    `
    const probe = Bun.spawnSync(['unshare', '-rn', 'bash', '-c', script])
    if (probe.exitCode === null || /not found|Operation not permitted|unshare failed/i.test(probe.stderr.toString())) return
    expect(probe.stderr.toString()).toBe('')
    // ssh, the web and the Outpost from the copy; then the box dialing the copy.
    expect(probe.stdout.toString().trim().split('\n')).toEqual(['closed', 'closed', 'closed', 'closed', 'open'])
  }, 20_000)

  // FJS-1761: the process that answers a network port must not be able to write
  // anywhere on the box. `/exec` leaves the unit through systemd-run (FJS-D602),
  // so the sandbox is not what stops an operator's recipe.
  test('outpost.service is sandboxed to its own directories', async () => {
    const { installScript } = await import('../src/providers/compute/enrollment.ts')
    const script = installScript()
    const unit = /cat > \/etc\/systemd\/system\/outpost\.service <<UNITEOF\n([\s\S]*?)\nUNITEOF/.exec(script)?.[1] ?? ''
    expect(unit).toContain('NoNewPrivileges=yes')
    expect(unit).toContain('ProtectSystem=strict')
    expect(unit).toContain('PrivateTmp=yes')
    expect(unit).toMatch(/^ReadWritePaths=.*\/var\/lib\/outpost/m)
    expect(unit).toMatch(/^ReadWritePaths=.*\/etc\/outpost/m)
    expect(unit).toContain('ConfigurationDirectory=outpost')
    expect(unit).toContain('ConfigurationDirectoryMode=0700')
    // The program is read, never written, once installed (FJS-D1826).
    expect(unit).not.toMatch(/^ReadWritePaths=.*(BUN_INSTALL|\/usr\/local\/lib\/outpost)/m)
    // These carried bct's systemd-analyze score from 7.9 to 5.3, under SANDBOX_MAX.
    for (const directive of ['ProtectKernelLogs=yes', 'ProtectClock=yes', 'PrivateDevices=yes', 'RestrictNamespaces=yes', 'SystemCallArchitectures=native'])
      expect(unit).toContain(directive)
    expect(unit).toMatch(/^RestrictAddressFamilies=.*AF_NETLINK/m)
  })

  // FJS-D1825: multipathd and fwupd have no work on a cloud machine. fwupd is
  // static on Ubuntu 24.04, so disable does nothing and it is masked.
  test('the install turns multipathd and fwupd off, from the one snippet the cli reuses', async () => {
    const { installScript, UNNEEDED_SERVICES_OFF } = await import('../src/providers/compute/enrollment.ts')
    expect(UNNEEDED_SERVICES_OFF).toContain('systemctl disable --now multipathd.service multipathd.socket')
    expect(UNNEEDED_SERVICES_OFF).toContain('systemctl mask --now fwupd.service fwupd-refresh.timer')
    for (const line of UNNEEDED_SERVICES_OFF.split('\n')) expect(line).toMatch(/\|\| true$/)
    expect(installScript()).toContain(UNNEEDED_SERVICES_OFF)
  })

  test('the install is a script bash can parse', async () => {
    const { installScript } = await import('../src/providers/compute/enrollment.ts')
    const run = Bun.spawnSync(['bash', '-n'], { stdin: new TextEncoder().encode(installScript()) })
    expect(run.stderr.toString()).toBe('')
    expect(run.exitCode).toBe(0)
  })

  // The install and its undo are two statements of one footprint, and the
  // undo is the one nobody runs until the box is being given back.
  test('every file the install writes, outpost-uninstall removes', async () => {
    const { installScript, uninstallScript } = await import('../src/providers/compute/enrollment.ts')
    const install = installScript()
    const undo    = uninstallScript()
    expect(install).toContain(`cat > /usr/local/sbin/outpost-uninstall <<'UNINSTALLEOF'\n${undo}UNINSTALLEOF`)

    // Worse undone than kept, and named by the script as left: security
    // updates, and the drop-in whose removal can turn password login back on.
    const KEPT    = ['/etc/apt/apt.conf.d/20auto-upgrades', '/etc/ssh/sshd_config.d/10-basecamp.conf']
    const written = [...install.matchAll(/(?:cat >|-o|-out|-keyout|^\s*>)\s+(\/[^\s;'"]+)/gm)].map(m => m[1])
    expect(written.length).toBeGreaterThan(8)
    const unit    = /^UNIT=(\S+)$/m.exec(undo)?.[1] ?? ''
    const targets = [...undo.matchAll(/^\s*rm -r?f ([^\n]+)$/gm)]
      .flatMap(m => m[1].replaceAll('$UNIT', unit).split(/\s+/))
    const removes = (p: string) => targets.some(t => p === t || p.startsWith(`${t}/`))
    expect(written.filter(p => !KEPT.includes(p) && !removes(p))).toEqual([])
    expect(KEPT.filter(removes)).toEqual([])
    for (const p of KEPT) expect(undo).toContain(p)

    const run = Bun.spawnSync(['bash', '-n'], { stdin: new TextEncoder().encode(undo) })
    expect(run.stderr.toString()).toBe('')
    expect(run.exitCode).toBe(0)
  })

  // FJS-1762: the install runs as root on every machine, so nothing in it may be
  // whatever an upstream returns that day. Docker comes from a signed apt
  // repository, Bun and the Outpost by a version Basecamp holds.
  test('the install pins what it runs and pipes no vendor script into a shell', async () => {
    const { installScript, BUN_VERSION, OUTPOST_VERSION } = await import('../src/providers/compute/enrollment.ts')
    const script = installScript()
    expect(script).not.toContain('get.docker.com')
    expect(script).toContain('download.docker.com/linux/$ID/gpg')
    expect(script).toContain('signed-by=/etc/apt/keyrings/docker.asc')
    expect(script).toContain(`bash -s "bun-v${BUN_VERSION}"`)
    // FJS-D1826: installed once into the program directory, so a restart finds
    // its code on disk instead of unpacking into the unit's private /tmp.
    // FJS-D1989: at the pin, from npm or else the release host, its own dependencies too.
    expect(script).toContain(`(cd /usr/local/lib/outpost \\\n  && bun -e '`)
    expect(script).toContain(`' ${OUTPOST_VERSION} https://registry.npmjs.org https://packages.frontierjs.com \\\n  && bun install)`)
    expect(script).not.toContain('bun add')
    const unit = /cat > \/etc\/systemd\/system\/outpost\.service <<UNITEOF\n([\s\S]*?)\nUNITEOF/.exec(script)?.[1] ?? ''
    expect(unit).not.toMatch(/bun x|bunx/)
    expect(unit).toMatch(/^ExecStart=\$BUN_INSTALL\/bin\/bun \/usr\/local\/lib\/outpost\/node_modules\/\.bin\/outpost$/m)
    expect(script.indexOf('&& bun install)')).toBeLessThan(script.indexOf('cat > /etc/systemd/system/outpost.service'))
    expect(BUN_VERSION).toMatch(/^\d+\.\d+\.\d+$/)
  })

  // The machine decides each package's host itself, from the Outpost's manifest;
  // a release URL spelled apart from packageTarball's is an install that 404s.
  // One stand-in answers for npm and the package host both.
  test('the install takes each framework package from npm, and from its release where npm lacks it', async () => {
    const { OUTPOST_MANIFEST, packageTarball } = await import('../src/providers/compute/enrollment.ts')
    const deps  = { '@frontierjs/litestone': '1.1.17', '@frontierjs/toolbelt': '0.1.11', 'left-alone': '1.0.0' }
    const stage = mkdtempSync(join(tmpdir(), 'outpost-tgz-'))
    mkdirSync(join(stage, 'package'))
    writeFileSync(join(stage, 'package/package.json'), JSON.stringify({ name: '@frontierjs/outpost', version: '0.1.14', dependencies: deps }))
    expect(Bun.spawnSync(['tar', '-czf', 'outpost.tgz', 'package'], { cwd: stage }).exitCode).toBe(0)

    let onNpm = new Set<string>()
    const server = Bun.serve({ port: 0, fetch(req) {
      const path = decodeURIComponent(new URL(req.url).pathname)
      if (path.startsWith('/npm/')) {
        const at = path.lastIndexOf('/'), name = path.slice(5, at), version = path.slice(at + 1)
        return onNpm.has(`${name}@${version}`)
          ? Response.json({ name, version, dependencies: name.endsWith('outpost') ? deps : {} })
          : new Response('', { status: 404 })
      }
      return path === '/host/@frontierjs/outpost@0.1.14/frontierjs-outpost-0.1.14.tgz'
        ? new Response(Bun.file(join(stage, 'outpost.tgz'))) : new Response('', { status: 404 })
    } })
    const npm = `http://localhost:${server.port}/npm`, host = `http://localhost:${server.port}/host`
    // Bun.spawn, not spawnSync: a blocked event loop never answers the stand-in.
    const install = async (version: string) => {
      const dir  = mkdtempSync(join(tmpdir(), 'pin-'))
      const proc = Bun.spawn([process.execPath, '-e', OUTPOST_MANIFEST, version, npm, host], { cwd: dir, stderr: 'pipe' })
      const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()])
      return { exitCode, stderr, manifest: () => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) }
    }
    try {
      onNpm = new Set(['@frontierjs/toolbelt@0.1.11'])
      const fromRelease = await install('0.1.14')
      expect(fromRelease.stderr).toBe('')
      expect(fromRelease.manifest()).toEqual({
        dependencies: { '@frontierjs/outpost': packageTarball('@frontierjs/outpost', '0.1.14', host) },
        overrides:    { '@frontierjs/litestone': packageTarball('@frontierjs/litestone', '1.1.17', host) },
      })

      onNpm = new Set(['@frontierjs/outpost@0.1.14', '@frontierjs/litestone@1.1.17', '@frontierjs/toolbelt@0.1.11'])
      expect((await install('0.1.14')).manifest()).toEqual({ dependencies: { '@frontierjs/outpost': '0.1.14' }, overrides: {} })

      const nowhere = await install('0.0.0-missing')
      expect(nowhere.exitCode).not.toBe(0)
      expect(nowhere.stderr).toContain('neither npm nor its GitHub Release has @frontierjs/outpost@0.0.0-missing')
    } finally { server.stop(true) }
  })

  // A published port with the proxy on is a nat rule and a docker-proxy
  // process, and the forward chain grades only the rule. The file goes in
  // before the install so no daemon ever starts without it.
  test('the install turns the docker userland proxy off before docker is installed', async () => {
    const { installScript } = await import('../src/providers/compute/enrollment.ts')
    const script = installScript()
    const daemon = script.indexOf('/etc/docker/daemon.json')
    const install = script.indexOf('apt_install_missing docker-ce')
    expect(daemon).toBeGreaterThan(-1)
    expect(install).toBeGreaterThan(daemon)
    const json = script.slice(daemon).match(/<<'DOCKEREOF'\n([\s\S]*?)\nDOCKEREOF/)![1]
    expect(JSON.parse(json)).toEqual({ 'userland-proxy': false })
  })

  // `fli deploy` reruns the install on every Basecamp update. An upgrade of
  // Docker there restarted all six containers on yuma-test (FJS-4927).
  test('the install never upgrades Docker or Caddy already on the box', async () => {
    const { installScript } = await import('../src/providers/compute/enrollment.ts')
    const script = installScript()
    expect(script).toContain('apt_install_missing() { apt_install --no-upgrade "$@"; }')
    const plain = script.split('\n').filter(l => /^\s*apt_install /.test(l)).join('\n')
    expect(plain).not.toMatch(/docker|containerd|caddy(\s|$)/)
  })

  // Basecamp's own box already holds the Caddy keyring from `fli deploy:setup`,
  // and gpg asks before overwriting it on a tty the install has none of.
  test('the install overwrites a keyring without asking', async () => {
    const { installScript } = await import('../src/providers/compute/enrollment.ts')
    for (const line of installScript().split('\n').filter(l => l.includes('gpg --dearmor')))
      expect(line).toContain('--batch --yes')
  })

  // The pin is moved by hand after a publish and never held to the workspace
  // (FJS-D1773): the tree's version is the one no host has at every graded commit.
  // A hand-move that gets ahead is still possible (FJS-3534), so an enrollment
  // asks npm and then the release host (FJS-D1989) before a machine is billed for.
  test('an enrollment is refused by name when no host holds the pinned Outpost, and let through when it cannot be asked', async () => {
    const { outpostUnpublished } = await import('../src/providers/compute/enrollment.ts')
    const asked: string[] = []
    const answering = (npm: number, release = npm) => (async (url: string, init?: RequestInit) => {
      asked.push(`${init?.method} ${url}`)
      return new Response('', { status: url.startsWith('https://registry.npmjs.org/') ? npm : release })
    }) as unknown as typeof fetch
    expect(await outpostUnpublished('0.0.0-missing', answering(404))).toContain('@frontierjs/outpost@0.0.0-missing and neither npm nor its GitHub Release has it')
    expect(asked).toEqual([
      'GET https://registry.npmjs.org/@frontierjs%2Foutpost/0.0.0-missing',
      'HEAD https://packages.frontierjs.com/@frontierjs/outpost@0.0.0-missing/frontierjs-outpost-0.0.0-missing.tgz',
    ])
    expect(await outpostUnpublished('0.0.0-npm', answering(200, 404))).toBe(null)
    expect(await outpostUnpublished('0.0.0-release', answering(404, 200))).toBe(null)
    expect(await outpostUnpublished('0.0.0-down', answering(503, 404))).toBe(null)
    expect(await outpostUnpublished('0.0.0-host-down', answering(404, 503))).toBe(null)
    const offline = (async () => { throw new Error('ENOTFOUND') }) as unknown as typeof fetch
    expect(await outpostUnpublished('0.0.0-offline', offline)).toBe(null)
  })

  // It writes into every app's volume, which outpost.service cannot reach, and
  // the config it reads is the file the Outpost rewrites. The build is the one
  // deploy:setup installs, so Basecamp's own box and its fleet run one binary.
  test('Litestream runs as its own sandboxed unit, on the config the Outpost writes', async () => {
    const { installScript } = await import('../src/providers/compute/enrollment.ts')
    const { litestreamInstall } = await import('@frontierjs/litestone/replicate')
    const script = installScript()
    expect(script).toContain(litestreamInstall())
    const unit = /cat > \/etc\/systemd\/system\/basecamp-litestream\.service <<UNITEOF\n([\s\S]*?)\nUNITEOF/.exec(script)?.[1] ?? ''
    expect(unit).toContain('ExecStart=/usr/local/bin/litestream replicate -config /etc/outpost/litestream.yml')
    expect(unit).toContain('ProtectSystem=strict')
    expect(unit).toMatch(/^ReadWritePaths=.*\/var\/lib\/outpost\/apps/m)
    expect(unit).toMatch(/^ReadWritePaths=.*\/var\/lib\/docker\/volumes/m)
    expect(unit).toContain('StateDirectory=litestream')
    expect(unit).toContain('RuntimeDirectory=litestream')
    expect(script).toContain('systemctl enable --now basecamp-litestream.service')
    expect(script).toMatch(/if \[ ! -f \/etc\/outpost\/litestream\.yml \]/)
  })

  // The install restated the Outpost's paths and nothing failed when the two
  // drifted; a write outside the unit's sandbox then fails only on a machine
  // (FJS-D1544).
  test('every Outpost path the install names is under a layout root', async () => {
    const { installScript } = await import('../src/providers/compute/enrollment.ts')
    const { layout }        = await import('@frontierjs/outpost/layout')
    const box     = layout()
    const roots   = [box.config, box.state, box.links, box.logs, box.program]
    const UNITS   = ['/etc/systemd/system/outpost.service', '/usr/local/sbin/outpost-uninstall']
    const named   = [...installScript().matchAll(/(?<=^|[\s='"])\/[\w./-]*(?:outpost|litestream\.yml|firewall\.nft)[\w./-]*/gm)]
      .map(m => m[0])
    expect(named.length).toBeGreaterThan(10)
    expect(named.filter(p => !UNITS.includes(p) && !roots.some(r => p === r || p.startsWith(`${r}/`)))).toEqual([])
    const links = { config: box.config, data: box.state, logs: box.logs, program: box.program }
    for (const [name, target] of Object.entries(links))
      expect(installScript()).toContain(`ln -sfn ${target} ${box.links}/${name}`)
  })

  // The enrollment answer is the machine's key. Over plain http to anything
  // but loopback it crosses the network readable (FJS-1603), so neither way a
  // machine is handed the install will point it there.
  test('the install is refused for a Basecamp that is not https, loopback aside', async () => {
    const { cloudInit, installCommand } = await import('../src/providers/compute/enrollment.ts')
    const opts = { serverId: 's1', token: 'bcen_x', outpostPort: 8180 }
    expect(() => cloudInit({ ...opts, basecampUrl: 'http://basecamp.example' })).toThrow(/must be https/)
    expect(() => installCommand({ ...opts, basecampUrl: 'http://203.0.113.9:8120' })).toThrow(/must be https/)
    expect(() => installCommand({ ...opts, basecampUrl: 'http://localhost:8120' })).not.toThrow()
    expect(() => installCommand({ ...opts, basecampUrl: 'https://basecamp.example' })).not.toThrow()
  })
})

// ─── The whole chain ─────────────────────────────────────────────────────

describe('a machine is provisioned, enrolls itself, and can be destroyed', () => {
  test('provision writes the row BEFORE the vendor is called', async () => {
    // The order is the design. A create that called the cloud first and crashed
    // before writing leaves a machine nobody here can name — and the row is
    // what the enrollment token, the tag and every later step hang off.
    sink.reset()
    await registerAtSink(account)

    const server = await env.as(owner).service('servers').call('provision', null, {
      name: 'prod-web-01', role: 'general', providerSecretId: account.id,
      region: 'nyc3', size: 's-2vcpu-4gb', image: 'ubuntu-24-04-x64',
    }) as any

    expect(server.status).toBe('provisioning')
    expect(server.providerSecretId).toBe(account.id)
    expect(server.registerMethod).toBe('provisioned')
    // Nothing has been created yet — the job has not run.
    expect(server.providerServerId).toBeNull()
    // The first service call in the file pays the cold start, and every test
    // after this one reads the row it writes: at the default 5 s a loaded
    // machine turns one timeout into nineteen failures (FJS-4123).
  }, 30_000)

  test("the VENDOR's price is copied onto the row, not the caller's", async () => {
    // `/cloud-spend/` reports what a fleet costs. A client that posted
    // `priceMinor` would be reporting its own arithmetic back to the person
    // paying the bill, so the number is read from the catalog here and the
    // caller sends only a size slug.
    const row = await (env.system as any).server.findFirst({ where: { name: 'prod-web-01' } })
    const plan = typeof row.plan === 'string' ? JSON.parse(row.plan) : row.plan

    expect(plan.priceMinor).toBe(2400)     // s-2vcpu-4gb, $24.00 at the sink
    expect(plan.currency).toBe('USD')
    // The two `view fleetByProvider` sums. Without these the report groups
    // every machine under zero vCPU and nothing says so.
    expect(plan.vcpu).toBe(2)
    expect(plan.ramGb).toBe(4)
    expect(plan.diskGb).toBe(80)
  })

  test('a size the vendor does not offer is refused HERE, before anything is written', async () => {
    // Paired with the provision above, which is the same call one slug over.
    // Refusing inside the job leaves a row stuck at `provisioning` and the
    // vendor's own wording in a log nobody reads.
    await expect(env.as(owner).service('servers').call('provision', null, {
      name: 'imaginary', role: 'general', providerSecretId: account.id,
      region: 'nyc3', size: 's-99vcpu-1tb', image: 'ubuntu-24-04-x64',
    })).rejects.toThrow(/not a size/)

    const row = await (env.system as any).server.findFirst({ where: { name: 'imaginary' } })
    expect(row).toBeNull()
  })

  test('a size the vendor does not offer IN THAT REGION is refused too', async () => {
    await expect(env.as(owner).service('servers').call('provision', null, {
      name: 'wrong-place', role: 'general', providerSecretId: account.id,
      region: 'ams2', size: 's-2vcpu-4gb', image: 'ubuntu-24-04-x64',
    })).rejects.toThrow(/does not offer/)
  })

  test('backups the vendor cannot hold are refused before anything is written', async () => {
    // DigitalOcean takes no backups without an hour; refused inside the job,
    // the machine would be bought without the backups the person asked for.
    await expect(env.as(owner).service('servers').call('provision', null, {
      name: 'no-hour', providerSecretId: account.id, region: 'nyc3', size: 's-2vcpu-4gb',
      image: 'ubuntu-24-04-x64', backups: { plan: 'daily' },
    })).rejects.toThrow(/hour/)
    // A plan no vendor is asked for is the schema's refusal, before the vendor's.
    await expect(env.as(owner).service('servers').call('provision', null, {
      name: 'no-hour', providerSecretId: account.id, region: 'nyc3', size: 's-2vcpu-4gb',
      image: 'ubuntu-24-04-x64', backups: { plan: 'hourly', hour: 4 },
    })).rejects.toThrow(/plan/)
    expect(await (env.system as any).server.findFirst({ where: { name: 'no-hour' } })).toBeNull()
  })

  test('the enrollment token is minted as a HASH, and the row never holds the token', async () => {
    const row = await (env.system as any).server.findFirst({ where: { name: 'prod-web-01' } })
    expect(row.enrollTokenHash).toMatch(/^[0-9a-f]{64}$/)
    expect(row.enrollExpiresAt).toBeTruthy()
    // A `Server` is readable by every member of the workspace, so a column
    // holding the live token would let any of them enroll as the machine.
    expect(JSON.stringify(row)).not.toContain('bcen_')
  })

  test('the create step tags the machine with its own row id', async () => {
    const row = await (env.system as any).server.findFirst({ where: { name: 'prod-web-01' } })

    await env.as(owner).service('servers').call('provisionStep', row.id, {
      step: 'create', enrollToken: 'bcen_test',
    })

    expect(sink.created).toHaveLength(1)
    // Two tags: the fleet one a sweep can search for, and the identity one that
    // turns a found machine back into this row. A vendor's tag filter is an
    // exact match, so the first is what makes reconciliation possible at all.
    expect((sink.created[0] as any).tags).toEqual(['basecamp', `basecamp:server:${row.id}`])
    // And the vendor's id is recorded — the window an orphan is born in.
    const after = await (env.system as any).server.findFirst({ where: { id: row.id } })
    expect(after.providerServerId).toBeTruthy()
  })

  test('polling does NOT move the row while the machine has no address', async () => {
    // Running-with-no-address cannot have enrolled, so moving on it would
    // report an install that has not started. Paired with the row below.
    const row = await (env.system as any).server.findFirst({ where: { name: 'prod-web-01' } })
    const seen = await env.as(owner).service('servers').call('provisionStep', row.id, { step: 'poll' }) as any
    expect(seen.status).toBe('provisioning')
  })

  test('…and DOES once the cloud brings it up with one', async () => {
    const row = await (env.system as any).server.findFirst({ where: { name: 'prod-web-01' } })
    sink.boot(String(row.providerServerId), '203.0.113.90')

    const seen = await env.as(owner).service('servers').call('provisionStep', row.id, { step: 'poll' }) as any
    expect(seen.status).toBe('installing')
    expect(seen.ipAddress).toBe('203.0.113.90')
  })

  test('sync records the vendor’s backup reading, and a refused read keeps the last one', async () => {
    const sys = env.system as any
    // A machine of its own: a sync moves status off the vendor's answer, and
    // `prod-web-01` is still at `installing` for the destroy below.
    const base = await sys.server.findFirst({ where: { name: 'prod-web-01' } })
    const made = await digitalOcean.create(sendVia(app, targetFor('digitalocean', account.id)), {
      name: 'backed-up', region: 'nyc3', size: 's-1vcpu-1gb', image: 'ubuntu-24-04-x64',
      userData: '#!/bin/bash\ntrue', mark: markFor('backed-up'),
    })
    const row = await sys.server.create({ data: {
      workspaceId: base.workspaceId, name: 'backed-up', slug: 'backed-up',
      providerKind: 'digitalocean', providerSecretId: account.id, providerServerId: made.providerServerId,
    } })
    const servers = env.as(owner).service('servers')
    const reading = async () => (await sys.server.findFirst({ where: { id: row.id } })).backupReading

    await servers.call('sync', row.id)
    const first = await reading()
    expect(first).toMatchObject({ enabled: false, plan: null, taken: [], cost: null })
    expect(first.readAt).toBeTruthy()
    // Not managed until a person sets it: a sync only reads.
    expect((await sys.server.findFirst({ where: { id: row.id } })).backupPolicy).toBeNull()

    // A token without `image:read`. Writing *off* here would show a box that
    // has seven backups as having none.
    sink.refuseScope('image:read')
    try { await servers.call('sync', row.id) } finally { sink.refuseScope(null) }
    expect(await reading()).toEqual(first)
    const events = await sys.serverEvent.findMany({ where: { serverId: row.id, kind: 'backupsReadFailed' } })
    expect(events).toHaveLength(1)
    expect(events[0].message).toMatch(/^Could not read this machine's backups from DigitalOcean: .*needs the image:read scope$/)
  })

  test('neither backup column is a person’s to patch, an owner included', async () => {
    const row     = await (env.system as any).server.findFirst({ where: { name: 'backed-up' } })
    const servers = env.as(owner).service('servers')
    // One key per patch, so each refusal is that column's and not its neighbor's.
    for (const data of [{ backupPolicy: { plan: 'daily', hour: 4 } }, { backupReading: { enabled: true } }]) {
      await expect(servers.patch(row.id, data)).rejects.toThrow(/is @system/)
    }
    const after = await (env.system as any).server.findFirst({ where: { id: row.id } })
    expect(after.backupPolicy).toBeNull()
    expect(after.backupReading.enabled).toBe(false)
  })

  test('setBackups tells the vendor, stores the policy, reads it back and says so on the trail', async () => {
    const sys     = env.system as any
    const row     = await sys.server.findFirst({ where: { name: 'backed-up' } })
    const servers = env.as(owner).service('servers')
    const stored  = async () => sys.server.findFirst({ where: { id: row.id } })

    await servers.call('setBackups', row.id, { choice: 'on', plan: 'weekly', hour: 16, weekday: 'SUN' })
    let after = await stored()
    expect(after.backupPolicy).toEqual({ plan: 'weekly', hour: 16, weekday: 'SUN' })
    expect(after.backupReading).toMatchObject({ enabled: true, plan: 'weekly', hour: 16, weekday: 'SUN' })
    const [set] = await sys.serverEvent.findMany({ where: { serverId: row.id, kind: 'backupsSet' } })
    expect(set.message).toBe('Machine backups set weekly, SUN at 16:00 UTC')

    // Off is not a managed state (`FJS-D1885`): the vendor stops, nothing is held.
    await servers.call('setBackups', row.id, { choice: 'off', deletes: 1, confirm: 'backed-up' })
    after = await stored()
    expect(after.backupPolicy).toBeNull()
    expect(after.backupReading).toMatchObject({ enabled: false, taken: [] })
    const off = (await sys.serverEvent.findMany({ where: { serverId: row.id, kind: 'backupsSet' } })).at(-1)
    expect(off.message).toBe('Machine backups turned off at DigitalOcean, which deletes the 1 backup it had taken; not managed')
    expect(off.metadata.deleted).toBe(1)
  })

  test('Off deletes the backups taken, so it is confirmed against a count read now', async () => {
    const sys     = env.system as any
    const row     = await sys.server.findFirst({ where: { name: 'backed-up' } })
    const servers = env.as(owner).service('servers')
    const sets    = () => sys.serverEvent.findMany({ where: { serverId: row.id, kind: 'backupsSet' } })
    await servers.call('setBackups', row.id, { choice: 'on', plan: 'daily', hour: 20 })
    const before = (await sets()).length

    await expect(servers.call('setBackups', row.id, { choice: 'off' })).rejects.toThrow(/says how many taken backups/)
    await expect(servers.call('setBackups', row.id, { choice: 'off', deletes: 1 }))
      .rejects.toThrow(/Type the machine's name .* 'backed-up'/)
    await expect(servers.call('setBackups', row.id, { choice: 'unmanaged', deletes: 0 })).rejects.toThrow(/takes no confirmation/)

    // A screen read before the backup was taken: refused, and the reading
    // stored so the screen shows the number to confirm again.
    await sys.server.update({ where: { id: row.id }, data: { backupReading: { enabled: true, taken: [] } } })
    const stale = await servers.call('setBackups', row.id, { choice: 'off', deletes: 0 }).catch((e: any) => e)
    expect(stale.status).toBe(409)
    expect(stale.message).toMatch(/DigitalOcean now holds 1 backup of backed-up, not 0/)
    let after = await sys.server.findFirst({ where: { id: row.id } })
    expect(after.backupReading.taken).toHaveLength(1)
    expect(after.backupReading.enabled).toBe(true)
    expect(after.backupPolicy).toEqual({ plan: 'daily', hour: 20, weekday: null })
    expect(await sets()).toHaveLength(before)

    // With none taken there is nothing to delete, and no name to type.
    await servers.call('setBackups', row.id, { choice: 'off', deletes: 1, confirm: 'backed-up' })
    await servers.call('setBackups', row.id, { choice: 'off', deletes: 0 })
    after = await sys.server.findFirst({ where: { id: row.id } })
    expect(after.backupReading).toMatchObject({ enabled: false, taken: [] })
  })

  test('unmanaged stops holding a policy and sends the vendor nothing', async () => {
    const sys     = env.system as any
    const row     = await sys.server.findFirst({ where: { name: 'backed-up' } })
    const servers = env.as(owner).service('servers')
    await servers.call('setBackups', row.id, { choice: 'on', plan: 'daily', hour: 20 })

    await servers.call('setBackups', row.id, { choice: 'unmanaged' })
    expect((await sys.server.findFirst({ where: { id: row.id } })).backupPolicy).toBeNull()
    // Still on at the vendor: a sync reads it as the machine left it.
    await servers.call('sync', row.id)
    expect((await sys.server.findFirst({ where: { id: row.id } })).backupReading).toMatchObject({ enabled: true, plan: 'daily' })
    await servers.call('setBackups', row.id, { choice: 'off', deletes: 1, confirm: 'backed-up' })
  })

  test('sync puts a managed policy back over a console change, and says what it found', async () => {
    const sys     = env.system as any
    const row     = await sys.server.findFirst({ where: { name: 'backed-up' } })
    const servers = env.as(owner).service('servers')
    const console = sendVia(app, targetFor('digitalocean', account.id))
    const restored = () => sys.serverEvent.findMany({ where: { serverId: row.id, kind: 'backupsRestored' } })
    await servers.call('setBackups', row.id, { choice: 'on', plan: 'daily', hour: 20 })

    await digitalOcean.setBackups(console, row.providerServerId, null)
    await servers.call('sync', row.id)
    expect((await sys.server.findFirst({ where: { id: row.id } })).backupReading)
      .toMatchObject({ enabled: true, plan: 'daily', hour: 20, pending: false })
    let [put] = await restored()
    expect(put.message).toBe('DigitalOcean had machine backups off; put back daily at 20:00 UTC')
    expect(put.metadata.found).toMatchObject({ enabled: false, plan: null })

    // A sync that agrees sends nothing and records nothing.
    await servers.call('sync', row.id)
    expect(await restored()).toHaveLength(1)

    await digitalOcean.setBackups(console, row.providerServerId, { plan: 'weekly', hour: 4, weekday: 'MON' })
    await servers.call('sync', row.id)
    put = (await restored()).find((e: any) => e.metadata.found.plan === 'weekly')
    expect(put.message).toBe('DigitalOcean had machine backups weekly, MON at 04:00 UTC; put back daily at 20:00 UTC')
    expect((await sys.server.findFirst({ where: { id: row.id } })).backupReading).toMatchObject({ plan: 'daily', hour: 20 })
    await servers.call('setBackups', row.id, { choice: 'off', deletes: 1, confirm: 'backed-up' })
  })

  test('a change still applying is not drift, and a push that fails is recorded once a sync', async () => {
    const sys     = env.system as any
    const row     = await sys.server.findFirst({ where: { name: 'backed-up' } })
    const servers = env.as(owner).service('servers')
    const events  = (kind: string) => sys.serverEvent.findMany({ where: { serverId: row.id, kind } })
    const before  = (await events('backupsRestored')).length

    // DO answered the switch and has not applied it: the read after it, and a
    // sync before it lands, both see *off* with the action running.
    sink.holdBackups()
    try {
      await servers.call('setBackups', row.id, { choice: 'on', plan: 'daily', hour: 20 })
      await servers.call('sync', row.id)
      expect((await sys.server.findFirst({ where: { id: row.id } })).backupReading)
        .toMatchObject({ enabled: false, pending: true })
    } finally { sink.holdBackups(false); sink.settleBackups() }
    expect(await events('backupsRestored')).toHaveLength(before)
    expect(await events('backupsRestoreFailed')).toHaveLength(0)
    await servers.call('sync', row.id)
    expect((await sys.server.findFirst({ where: { id: row.id } })).backupReading)
      .toMatchObject({ enabled: true, pending: false })
    expect(await events('backupsRestored')).toHaveLength(before)

    // A stored policy the vendor will not take: each sync tries once and says so.
    await sys.server.update({ where: { id: row.id }, data: { backupPolicy: { plan: 'daily', hour: 5 } } })
    await servers.call('sync', row.id)
    await servers.call('sync', row.id)
    const failed = await events('backupsRestoreFailed')
    expect(failed).toHaveLength(2)
    expect(failed[0].message).toMatch(/^DigitalOcean has machine backups daily at 20:00 UTC; could not put back daily at 05:00 UTC: .*0, 4, 8/)
    expect(failed[0].metadata.error).toMatch(/0, 4, 8/)
    await servers.call('setBackups', row.id, { choice: 'off', deletes: 1, confirm: 'backed-up' })
  })

  test('a switch the token may not make is a 502 naming the scope, and nothing is stored', async () => {
    const sys     = env.system as any
    const row     = await sys.server.findFirst({ where: { name: 'backed-up' } })
    const servers = env.as(owner).service('servers')
    const sets    = (await sys.serverEvent.findMany({ where: { serverId: row.id, kind: 'backupsSet' } })).length

    sink.refuseScope('droplet:update')
    try {
      const err = await servers.call('setBackups', row.id, { choice: 'on', plan: 'daily', hour: 20 }).catch((e: any) => e)
      expect(err.status).toBe(502)
      expect(err.message).toMatch(/DigitalOcean: auth_failed \(forbidden\) — .*; the token needs the droplet:update scope/)
    } finally { sink.refuseScope(null) }
    expect((await sys.server.findFirst({ where: { id: row.id } })).backupPolicy).toBeNull()
    expect(await sys.serverEvent.findMany({ where: { serverId: row.id, kind: 'backupsSet' } })).toHaveLength(sets)
  })

  test('a policy the vendor cannot hold is refused before anything is sent or stored', async () => {
    const sys     = env.system as any
    const row     = await sys.server.findFirst({ where: { name: 'backed-up' } })
    const servers = env.as(owner).service('servers')
    for (const [data, said] of [
      [{ choice: 'on', plan: 'daily', hour: 5 }, /opens a backup window at 0, 4/],
      [{ choice: 'on', plan: 'weekly', hour: 4 }, /names its day/],
      [{ choice: 'on' },                           /names a plan/],
      [{ choice: 'off', plan: 'daily' },           /takes no plan/],
    ] as const) {
      await expect(servers.call('setBackups', row.id, data)).rejects.toThrow(said)
    }
    const after = await sys.server.findFirst({ where: { id: row.id } })
    expect(after.backupPolicy).toBeNull()
    expect(after.backupReading.enabled).toBe(false)
  })

  test('setBackups wants an administrator: a developer is refused', async () => {
    const sys  = env.system as any
    const row  = await sys.server.findFirst({ where: { name: 'backed-up' } })
    const { grantsFor } = await import('../src/core/capabilities.ts')
    const dev  = await sys.user.create({ data: { email: `d-${row.id.slice(0, 6)}@x.co`, accountId: ws.accountId } })
    await sys.workspaceMember.create({ data: {
      workspaceId: ws.id, userId: dev.id, role: 'developer', capabilities: grantsFor('developer'),
    }})
    await expect(env.as(sessionContext({ id: dev.id, workspaceId: ws.id })).service('servers')
      .call('setBackups', row.id, { choice: 'on', plan: 'daily', hour: 20 })).rejects.toThrow(/Requires admin role/)
    expect((await sys.server.findFirst({ where: { id: row.id } })).backupPolicy).toBeNull()
  })

  test('a destroy without the typed name is REFUSED', async () => {
    // `docs/vision.md` constraint 5. The friction is the feature, and the thing
    // typed is the thing destroyed — so a stale screen cannot confirm the wrong
    // row.
    const row = await (env.system as any).server.findFirst({ where: { name: 'prod-web-01' } })
    await expect(env.as(owner).service('servers').call('destroy', row.id, {}))
      .rejects.toThrow(/Type the machine's name/)
    await expect(env.as(owner).service('servers').call('destroy', row.id, { confirm: 'wrong' }))
      .rejects.toThrow(/Type the machine's name/)

    // Still standing. A refusal that had moved the row would be worse than none.
    const after = await (env.system as any).server.findFirst({ where: { id: row.id } })
    expect(after.status).toBe('installing')
  })

  test('with the name it moves to `destroying` — and only the vendor lands `destroyed`', async () => {
    const row = await (env.system as any).server.findFirst({ where: { name: 'prod-web-01' } })
    const asked = await env.as(owner).service('servers').call('destroy', row.id, {
      confirm: 'prod-web-01',
    }) as any
    // Not `destroyed`. A machine this app believes is gone is one the cloud has
    // confirmed is gone, never one a button claimed.
    expect(asked.status).toBe('destroying')

    const done = await env.as(owner).service('servers').call('destroyStep', row.id) as any
    expect(done.status).toBe('destroyed')
  })

  describe('a destroy the cloud keeps refusing (FJS-5089)', () => {
    const servers = () => env.as(owner).service('servers')
    const jobs    = (id: string) => app.jobs.list({ queue: 'fleet' })
      .filter((j: any) => j.name === 'server:destroy' && JSON.parse(j.data).serverId === id)
    // An account of its own, so a refusal here opens no circuit another test sends through.
    const refusing = Bun.serve({ port: 0, fetch: () => Response.json({ id: 'unprocessable_entity', message: 'the droplet is locked' }, { status: 422 }) })
    let row: any, cloud: any

    // The queue is paused, so the ladder is walked by hand: each attempt runs
    // the handler, and the last one leaves the job as the worker would, dead.
    const attempt = (n: number) => app.runAs(owner.id, { tenant: ws.id }, () =>
      (serverDestroy as any).handler({
        app, actorId: owner.id, tenantId: ws.id, attempts: n, data: { serverId: row.id, workspaceId: ws.id },
      }))
    const failures = async () => (await servers().call('events', row.id) as any[]).filter(e => e.kind === 'destroyFailed')

    beforeAll(async () => {
      cloud = await (env.system as any).secret.create({ data: {
        workspaceId: ws.id, name: 'do-refuses', kind: 'providerKey',
        providerKind: 'digitalocean', data: JSON.stringify({ token: 'dop_v1_devtoken' }),
      }})
      await registerAtSink(cloud)
      row = await servers().call('provision', null, {
        name: 'wont-die', role: 'general', providerSecretId: cloud.id,
        region: 'nyc3', size: 's-1vcpu-1gb', image: 'ubuntu-24-04-x64',
      })
      await servers().call('provisionStep', row.id, { step: 'start' })
      row = await servers().call('provisionStep', row.id, { step: 'create' })
      await servers().call('destroy', row.id, { confirm: 'wont-die' })
      await registerAt(cloud, `http://localhost:${refusing.port}`)
    })
    afterAll(() => refusing.stop(true))

    test('files the failure on the last attempt, and the row stays at destroying', async () => {
      await expect(attempt(1)).rejects.toThrow()
      await expect(attempt(2)).rejects.toThrow()
      expect(await failures()).toHaveLength(0)
      await expect(attempt(3)).rejects.toThrow()

      expect(await failures()).toHaveLength(1)
      expect((await failures())[0].message).toMatch(/locked.*may still be running and billing/)
      expect((await servers().get(row.id) as any).status).toBe('destroying')
    })

    test('a second ask while the job is live queues nothing', async () => {
      await servers().call('destroy', row.id, { confirm: 'wont-die' })
      expect(jobs(row.id)).toHaveLength(1)
    })

    test('once the job is over, asking again queues another, and it lands destroyed', async () => {
      await app.jobs.cancel(jobs(row.id)[0].id)
      await expect(servers().call('destroy', row.id, { confirm: 'wrong' })).rejects.toThrow(/Type the machine's name/)
      const asked = await servers().call('destroy', row.id, { confirm: 'wont-die' }) as any
      expect(asked.status).toBe('destroying')
      expect(jobs(row.id).map((j: any) => j.status).sort()).toEqual(['cancelled', 'pending'])

      await registerAtSink(cloud)
      await attempt(1)
      expect((await servers().get(row.id) as any).status).toBe('destroyed')
      await expect(servers().call('destroy', row.id, { confirm: 'wont-die' })).rejects.toThrow()
    })

    test('asking again wants an administrator, as the first ask does', async () => {
      const sys = env.system as any
      const { grantsFor } = await import('../src/core/capabilities.ts')
      const dev = await sys.user.create({ data: { email: `d-${row.id.slice(0, 6)}@x.co`, accountId: ws.accountId } })
      await sys.workspaceMember.create({ data: {
        workspaceId: ws.id, userId: dev.id, role: 'developer', capabilities: grantsFor('developer'),
      }})
      const box = await servers().call('provision', null, {
        name: 'guarded', role: 'general', providerSecretId: cloud.id,
        region: 'nyc3', size: 's-1vcpu-1gb', image: 'ubuntu-24-04-x64',
      }) as any
      await servers().call('destroy', box.id, { confirm: 'guarded' })
      await expect(env.as(sessionContext({ id: dev.id, workspaceId: ws.id })).service('servers')
        .call('destroy', box.id, { confirm: 'guarded' })).rejects.toThrow(/may not destroy machines/)
    })
  })

  test('reconcile finds a machine at the vendor that this app does not know', async () => {
    // The orphan case, and the only question a lookup cannot ask.
    sink.reset()
    const send = sendVia(app, await registerAtSink(account))
    await digitalOcean.create(send, {
      name: 'ghost', region: 'nyc3', size: 's-1vcpu-1gb', image: 'ubuntu-24-04-x64',
      userData: '#!/bin/bash\ntrue', mark: markFor('never-recorded'),
    })

    const report = await env.as(owner).service('servers').call('reconcile', null, {
      providerSecretId: account.id,
    }) as any

    expect(report.orphans).toHaveLength(1)
    expect(report.orphans[0].providerServerId).toBeTruthy()
    // And it says WHICH row it thinks it is, which separates a machine whose
    // row was deleted on this side from one something else marked.
    expect(report.orphans[0].claimsServerId).toBe('never-recorded')
    // It REPORTS and never deletes: a machine it cannot account for might be a
    // create still in flight, and a sweep that destroyed what it did not
    // recognize would eventually destroy something real.
    expect(await digitalOcean.machine(send, report.orphans[0].providerServerId)).not.toBeNull()
  })

  test('…and a machine this app knows that the vendor no longer has', async () => {
    // The other direction: somebody destroyed it in the provider's own console.
    // One count alone says nothing about whether the comparison runs both ways.
    const server = await env.as(owner).service('servers').call('provision', null, {
      name: 'vanished', role: 'general', providerSecretId: account.id,
      region: 'nyc3', size: 's-1vcpu-1gb', image: 'ubuntu-24-04-x64',
    }) as any
    await (env.system as any).server.update({
      where: { id: server.id }, data: { providerServerId: '999999' },
    })

    const report = await env.as(owner).service('servers').call('reconcile', null, {
      providerSecretId: account.id,
    }) as any
    expect(report.missing.some((m: any) => m.name === 'vanished')).toBe(true)
  })
})

// ─── Linking a row to a machine Basecamp did not buy ─────────────────────

describe('adopt links an imported row to a machine, and Basecamp never destroys it', () => {
  let imported: any, other: any, ghost: any, shown: any
  const sys     = () => env.system as any
  const servers = () => env.as(owner).service('servers')
  const send    = () => sendVia(app, targetFor('digitalocean', account.id))

  test('a marked machine no row holds is linked, `registerMethod` is set to adopted and the trail says so', async () => {
    sink.reset()
    await registerAtSink(account)
    const base = await sys().server.findFirst({ where: {} })
    // The stand-in numbers its machines from the top again, so a row an
    // earlier test left holding id 1001 would be this test's "another row".
    await sys().server.updateMany({
      where: { providerServerId: { not: null } }, data: { providerServerId: null }, system: ['providerServerId'],
    })
    ghost = await digitalOcean.create(send(), {
      name: 'hub-box', region: 'nyc3', size: 's-1vcpu-1gb', image: 'ubuntu-24-04-x64',
      userData: '#!/bin/bash\ntrue', mark: markFor('never-recorded'),
    })
    imported = await sys().server.create({ data: { workspaceId: base.workspaceId, name: 'hub-box-row', slug: 'hub-box-row' } })
    other    = await sys().server.create({ data: { workspaceId: base.workspaceId, name: 'second-row', slug: 'second-row' } })
    const m = await digitalOcean.machine(send(), ghost.providerServerId) as any
    shown = { name: m.name, ipAddress: m.ipAddress, region: m.region }

    const linked = await servers().call('adopt', imported.id,
      { providerSecretId: account.id, providerServerId: ghost.providerServerId, shown }) as any
    expect(linked).toMatchObject({
      providerKind: 'digitalocean', providerSecretId: account.id, providerServerId: ghost.providerServerId, registerMethod: 'adopted',
    })
    // Linking touches no backups: null is *not managed*.
    expect(linked.backupPolicy).toBeNull()
    const [event] = await sys().serverEvent.findMany({ where: { serverId: imported.id, kind: 'adopted' } })
    expect(event.message).toMatch(/^Linked to DigitalOcean machine hub-box \(.+\)\. Basecamp did not buy it/)
    expect(event.metadata.provider_server_id).toBe(ghost.providerServerId)
    // No longer an orphan, and the vendor machine is untouched.
    const report = await servers().call('reconcile', null, { providerSecretId: account.id }) as any
    expect(report.orphans).toHaveLength(0)
  })

  test('a second adopt on the linked row is refused', async () => {
    await expect(servers().call('adopt', imported.id,
      { providerSecretId: account.id, providerServerId: ghost.providerServerId, shown }))
      .rejects.toThrow(/already linked/)
  })

  test('a machine another row holds is refused', async () => {
    await expect(servers().call('adopt', other.id,
      { providerSecretId: account.id, providerServerId: ghost.providerServerId, shown }))
      .rejects.toThrow(/already holds DigitalOcean machine/)
    expect((await sys().server.findFirst({ where: { id: other.id } })).providerServerId).toBeNull()
  })

  test('a machine marked as another live row is refused, and one the vendor lacks is not found', async () => {
    const claimed = await digitalOcean.create(send(), {
      name: 'claimed', region: 'nyc3', size: 's-1vcpu-1gb', image: 'ubuntu-24-04-x64',
      userData: '#!/bin/bash\ntrue', mark: markFor(imported.id),
    })
    const m = await digitalOcean.machine(send(), claimed.providerServerId) as any
    await expect(servers().call('adopt', other.id, {
      providerSecretId: account.id, providerServerId: claimed.providerServerId,
      shown: { name: m.name, ipAddress: m.ipAddress, region: m.region },
    })).rejects.toThrow(/marks this machine as 'hub-box-row'/)
    await expect(servers().call('adopt', other.id,
      { providerSecretId: account.id, providerServerId: '99999999', shown }))
      .rejects.toThrow(/has no machine/)
  })

  test('a screen that differs from the vendor is a 409 naming what the vendor shows now', async () => {
    const fresh = await digitalOcean.create(send(), {
      name: 'renamed', region: 'nyc3', size: 's-1vcpu-1gb', image: 'ubuntu-24-04-x64',
      userData: '#!/bin/bash\ntrue', mark: markFor('also-never-recorded'),
    })
    const err = await servers().call('adopt', other.id, {
      providerSecretId: account.id, providerServerId: fresh.providerServerId,
      shown: { ...shown, name: 'something-else' },
    }).catch((e: any) => e)
    expect(err.status).toBe(409)
    expect(err.message).toMatch(/now shows this machine as name 'renamed'/)
    expect((await sys().server.findFirst({ where: { id: other.id } })).registerMethod).not.toBe('adopted')
  })

  test('destroy on an adopted row is refused, the row does not move and the machine stands', async () => {
    await expect(servers().call('destroy', imported.id, { confirm: 'hub-box-row' }))
      .rejects.toThrow(/did not buy this machine, so it does not destroy it/)
    expect((await sys().server.findFirst({ where: { id: imported.id } })).status).not.toMatch(/destroy/)
    expect(await digitalOcean.machine(send(), ghost.providerServerId)).not.toBeNull()
  })

  test('nobody may write `registerMethod` by patch, an owner included', async () => {
    await expect(servers().patch(other.id, { registerMethod: 'adopted' })).rejects.toThrow(/is @system/)
  })

  // FJS-D1895: the hub host's backups are a checklist step outside the count,
  // so a host that can never finish it never holds home's card open.
  test('the setup checklist names the hub host\'s backups and never counts them', async () => {
    const { placeHub } = await import('../src/domain/host/host-machine.ts')
    const infra  = () => env.as(owner).service('infra')
    const step   = (r: any) => r.steps.find((s: any) => s.id === 'host-backups')
    const before = await infra().call('launch')
    expect(step(before)).toBeUndefined()

    if (!await sys().hubConfig.exists({ where: { id: 'hub' } })) await sys().hubConfig.create({ data: { id: 'hub' } })
    const hub = await placeHub(sys(), other)
    const unlinked = await infra().call('launch')
    expect(step(unlinked)).toMatchObject({ done: false, advisory: true, href: `/servers/${other.id}/` })
    expect(step(unlinked).detail).toMatch(/not linked to its cloud account/)
    // Neither the step nor the hub's own Project, Environment and App moves the count.
    expect([unlinked.done, unlinked.total]).toEqual([before.done, before.total])

    await sys().appServer.deleteMany({ where: { appId: hub.id } })
    await placeHub(sys(), imported)
    expect(step(await infra().call('launch'))).toMatchObject({ done: false, detail: expect.stringMatching(/^Not managed/) })

    await sys().server.update({ where: { id: imported.id }, system: ['backupPolicy', 'backupReading'],
      data: { backupPolicy: { plan: 'daily', hour: 20 }, backupReading: { enabled: true, plan: 'daily', readAt: new Date().toISOString() } } })
    const held = await infra().call('launch')
    expect(step(held)).toMatchObject({ done: true, detail: 'Backed up daily, held by Basecamp.' })
    expect([held.done, held.total]).toEqual([before.done, before.total])

    await sys().hubConfig.update({ where: { id: 'hub' }, data: { appId: null } })
  })
})

// ─── The enrollment route, over HTTP ─────────────────────────────────────

/**
 * The pure half of enrollment is graded above — a token matches its hash inside
 * the window, and does not outside it. This is the OTHER half, and it is the
 * one that matters: `FJS-349` was a route whose comment claimed a credential
 * check that existed nowhere, and every function it called was correct.
 *
 * So every row here goes down real HTTP, at a route with no session, no
 * signature and no principal — which is what this door is and is why it is the
 * only one in the app shaped like it.
 *
 * **What this does NOT prove** is that the secret handed back WORKS. That is the
 * describe below — for a while it was nobody's, and the gap was total: the
 * credential was minted, written to the machine and read by nothing.
 */
describe('a machine enrolls itself, over HTTP, holding nothing else', () => {
  let target: any, minted: string

  test('a provisioned machine is handed a token that is not in its own row', async () => {
    sink.reset()
    await registerAtSink(account)

    const server = await env.as(owner).service('servers').call('provision', null, {
      name: 'enrollee', role: 'general', providerSecretId: account.id,
      region: 'nyc3', size: 's-1vcpu-1gb', image: 'ubuntu-24-04-x64',
    }) as any

    // The token exists only in the return of the mint, which the provision job
    // carries into cloud-init. Re-derive it here the way the job does, so this
    // file is presenting a token a machine could actually be holding.
    const { mintEnrollToken, hashEnrollToken } = await import('../src/providers/compute/enrollment.ts')
    minted = mintEnrollToken().token
    await (env.system as any).server.update({
      where: { id: server.id },
      data:  { enrollTokenHash: hashEnrollToken(minted), enrollExpiresAt: new Date(Date.now() + 60_000) },
    })
    // The vendor said where it came up. `publicUrl` is the second thing the
    // exchange answers and it is read off this.
    await (env.system as any).server.update({
      where: { id: server.id }, data: { ipAddress: '203.0.113.7' },
    })
    target = await (env.system as any).server.findFirst({ where: { id: server.id } })

    expect(target.enrollTokenHash).toMatch(/^[0-9a-f]{64}$/)
    expect(JSON.stringify(target)).not.toContain(minted)
  })

  test('the exchange answers the hub key and the address the world reaches it at', async () => {
    const res = await env.http.post(`/servers/${target.id}/enroll`).send({ token: minted, cert: CERT, publicKey: MACHINE.publicKey })

    expect(res.status).toBe(200)
    const body = res.body as any
    const { hubSigningKeys } = await import('../src/core/credentials.ts')
    expect(body.hubKey).toBe((await hubSigningKeys()).publicKey)
    // Nothing that can sign: the machine's credential is the pair it made.
    expect(body.secret).toBeUndefined()
    expect(JSON.stringify(body)).not.toContain((await hubSigningKeys()).privateKey)
    expect(body.publicUrl).toBe('https://203.0.113.7:8180')
    expect(body.serverId).toBe(target.id)
  })

  test('the certificate it presented is kept on the row, to be pinned', async () => {
    const row = await (env.system as any).server.findFirst({ where: { id: target.id } })
    expect(row.outpostCert).toBe(CERT)
  })

  test('the public key it presented is kept on the row, and no Secret row is made', async () => {
    const row = await (env.system as any).server.findFirst({ where: { id: target.id } })
    expect(row.outpostPublicKey).toBe(MACHINE.publicKey)
    expect(await (env.system as any).secret.findFirst({ where: { name: `outpost:${target.slug}` } })).toBeNull()
  })

  test('the token is BURNED — the same request a second time is refused', async () => {
    // The claim the conditional update exists for. Paired with the 200 above:
    // a route that refused everybody would pass this row alone.
    const res = await env.http.post(`/servers/${target.id}/enroll`).send({ token: minted, cert: CERT, publicKey: MACHINE.publicKey })
    expect(res.status).toBe(401)
  })

  test('two machines presenting one token: exactly one is enrolled', async () => {
    // The race the burn is written for, and the only arrangement that can see
    // it. A read-then-write passes every row above and fails this one.
    const { mintEnrollToken, hashEnrollToken } = await import('../src/providers/compute/enrollment.ts')
    const server = await env.as(owner).service('servers').call('provision', null, {
      name: 'raced', role: 'general', providerSecretId: account.id,
      region: 'nyc3', size: 's-1vcpu-1gb', image: 'ubuntu-24-04-x64',
    }) as any
    const token = mintEnrollToken().token
    await (env.system as any).server.update({
      where: { id: server.id },
      data:  { enrollTokenHash: hashEnrollToken(token), enrollExpiresAt: new Date(Date.now() + 60_000) },
    })

    const other = await generateSigningKeys()
    const both = await Promise.all([
      env.http.post(`/servers/${server.id}/enroll`).send({ token, cert: CERT, publicKey: MACHINE.publicKey }),
      env.http.post(`/servers/${server.id}/enroll`).send({ token, cert: CERT, publicKey: other.publicKey }),
    ])
    const ok = both.filter(r => r.status === 200)
    expect(ok).toHaveLength(1)
    expect(both.filter(r => r.status === 401)).toHaveLength(1)

    // And the winner's key on the row: a loser that wrote after losing would
    // leave a machine holding a key nothing recognizes.
    const row = await (env.system as any).server.findFirst({ where: { id: server.id } })
    expect(row.outpostPublicKey).toBe(both[0].status === 200 ? MACHINE.publicKey : other.publicKey)
  })

  test('a wrong token, an unknown id and an expired window are ONE answer', async () => {
    // The disclosure claim, and it can only be made as a comparison. Each of
    // these refuses for a different reason and an unauthenticated caller must
    // not be able to tell which — a distinguishable *no such server* tells them
    // every id they guessed that WAS real.
    const { mintEnrollToken, hashEnrollToken } = await import('../src/providers/compute/enrollment.ts')

    const expired = await env.as(owner).service('servers').call('provision', null, {
      name: 'too-late', role: 'general', providerSecretId: account.id,
      region: 'nyc3', size: 's-1vcpu-1gb', image: 'ubuntu-24-04-x64',
    }) as any
    const stale = mintEnrollToken().token
    await (env.system as any).server.update({
      where: { id: expired.id },
      data:  { enrollTokenHash: hashEnrollToken(stale), enrollExpiresAt: new Date(Date.now() - 1_000) },
    })

    const answers = await Promise.all([
      env.http.post(`/servers/${target.id}/enroll`).send({ token: 'bcen_wrong', cert: CERT, publicKey: MACHINE.publicKey }),
      env.http.post('/servers/00000000-0000-0000-0000-000000000000/enroll').send({ token: 'bcen_wrong', cert: CERT, publicKey: MACHINE.publicKey }),
      env.http.post(`/servers/${expired.id}/enroll`).send({ token: stale, cert: CERT, publicKey: MACHINE.publicKey }),
      env.http.post(`/servers/${target.id}/enroll`).send({ cert: CERT, publicKey: MACHINE.publicKey }),
    ])

    const shapes = new Set(answers.map(r => `${r.status} ${JSON.stringify(r.body)}`))
    expect(shapes.size).toBe(1)
    expect([...shapes][0]).toContain('401')
  })

  test('an expired token does not enroll — the window is not decoration', async () => {
    // The row above proves the four answers are INDISTINGUISHABLE, which a
    // route answering 401 to everything would also satisfy. This one asks
    // whether the expired one was actually refused: its hash is still there.
    const row = await (env.system as any).server.findFirst({ where: { name: 'too-late' } })
    expect(row.enrollTokenHash).toBeTruthy()
    expect(row.outpostPublicKey).toBeNull()
  })

  // A machine with no certificate could never be sent a command, and one that
  // is not a certificate would be refused by conduit at the first heartbeat —
  // either way after the token was spent. So neither spends it.
  test('no certificate or public key, or a malformed one, is refused before the token is spent', async () => {
    const { mintEnrollToken, hashEnrollToken } = await import('../src/providers/compute/enrollment.ts')
    const sys   = env.system as any
    const token = mintEnrollToken().token
    const row   = await sys.server.create({ data: {
      workspaceId: target.workspaceId, name: 'no-cert', slug: `no-cert-${Math.random().toString(36).slice(2, 7)}`,
      role: 'general', providerKind: 'custom', registerMethod: 'imported',
      enrollTokenHash: hashEnrollToken(token), enrollExpiresAt: new Date(Date.now() + 60_000),
    }})

    expect((await env.http.post(`/servers/${row.id}/enroll`).send({ token })).status).toBe(400)
    expect((await env.http.post(`/servers/${row.id}/enroll`).send({ token, cert: 'not a cert', publicKey: MACHINE.publicKey })).status).toBe(400)
    expect((await env.http.post(`/servers/${row.id}/enroll`).send({ token, cert: CERT })).status).toBe(400)
    expect((await env.http.post(`/servers/${row.id}/enroll`).send({ token, cert: CERT, publicKey: 'not-a-key' })).status).toBe(400)
    expect((await sys.server.findFirst({ where: { id: row.id } })).enrollTokenHash).toBeTruthy()

    // Paired: the same token still works once a certificate comes with it.
    expect((await env.http.post(`/servers/${row.id}/enroll`).send({ token, cert: CERT, publicKey: MACHINE.publicKey })).status).toBe(200)
  })
})

// ─── Which key a machine signs with ──────────────────────────────────────

/**
 * A machine is verified against the public half of the pair it made, and
 * nothing else answers for it (`FJS-D1604`). Every row here is a PAIR and none
 * of them is provable alone: a fix that refused everybody passes *a shared
 * secret is refused*; one that changed nothing passes *the machine works*.
 */
describe('a machine signs with its OWN key, and only its own', () => {
  // A shared secret, which no machine holds any more: a signature under one
  // must not answer for a machine enrolled under a key pair.
  const FLEET = { secret: 'outpost-dev-secret' }

  type Key = { privateKey: string } | { secret: string }

  /** A heartbeat, signed the way an outpost signs one. */
  async function heartbeat(serverId: string, key: Key) {
    const { signRequest } = await import('@frontierjs/toolbelt/signature')
    const body = JSON.stringify({ outpost_version: '0.4.1', health: { cpu: 3, memory: 10 } })
    const path = `/servers/${serverId}`
    const headers = await signRequest({
      ...key, method: 'POST', path, serviceMethod: 'heartbeat', query: '', body,
      // The kit is pure — the clock and the nonce belong to the caller. A fresh
      // nonce per call, or the second heartbeat in a row is refused as a replay
      // and every assertion below reads as a key that did not work.
      timestamp: Math.floor(Date.now() / 1000), nonce: crypto.randomUUID(),
    })
    const req = env.http.post(path).set('x-service-method', 'heartbeat')
    for (const [k, v] of Object.entries(headers)) req.set(k, v as string)
    return req.send(JSON.parse(body))
  }

  /** A machine that enrolled, and the private key it went away holding. */
  async function enrolled(name: string) {
    const { mintEnrollToken, hashEnrollToken } =
      await import('../src/providers/compute/enrollment.ts')
    const sys = env.system as any
    const row = await sys.server.create({ data: {
      workspaceId: ws.id, name, slug: `${name}-${Math.random().toString(36).slice(2, 7)}`,
      role: 'general', providerKind: 'digitalocean',
      registerMethod: 'provisioned', ipAddress: '203.0.113.5',
    }})
    await sys.server.transition(row.id, 'provision')
    await sys.server.transition(row.id, 'reportProvisioned')
    const token = mintEnrollToken().token
    await sys.server.update({ where: { id: row.id }, data: {
      enrollTokenHash: hashEnrollToken(token), enrollExpiresAt: new Date(Date.now() + 60_000),
    }})
    const keys = await generateSigningKeys()
    await env.http.post(`/servers/${row.id}/enroll`).send({ token, cert: CERT, publicKey: keys.publicKey })
    return { id: row.id as string, key: { privateKey: keys.privateKey } }
  }

  test('an enrolled machine is accepted on the key it made', async () => {
    const m = await enrolled('own-key')
    const res = await heartbeat(m.id, m.key)
    expect(res.status).toBe(200)

    // And it MOVES. The point of the key is the machine coming online; a 200
    // that left the row at `installing` would be the door opening onto nothing.
    const after = await (env.system as any).server.findFirst({ where: { id: m.id } })
    expect(after.status).toBe('online')
  })

  test('issueEnrollment and provision are refused while the hub runs on the placeholder ENCRYPTION_KEY (FJS-D1798)', async () => {
    const { env: process_env, DEV_ENCRYPTION_KEY } = await import('../src/core/env.ts')
    const m    = await enrolled('placeholder-key')
    const real = process_env.ENCRYPTION_KEY
    try {
      ;(process_env as any).ENCRYPTION_KEY = DEV_ENCRYPTION_KEY
      await expect(env.as(owner).service('servers').call('issueEnrollment', m.id))
        .rejects.toThrow(/development placeholder.*before enrolling a machine/)
      await expect(env.as(owner).service('servers').call('provision', null, {
        name: 'no-key', role: 'general', providerSecretId: account.id, region: 'nyc3', size: 's-2vcpu-4gb', image: 'ubuntu-24-04-x64' }))
        .rejects.toThrow(/development placeholder/)
    } finally {
      ;(process_env as any).ENCRYPTION_KEY = real
    }
    expect(await env.as(owner).service('servers').call('issueEnrollment', m.id)).toMatchObject({ token: expect.any(String) })
  })

  test('a machine that enrolls AGAIN replaces its key, and the old one stops working', async () => {
    // A reinstalled box, or one that lost its key. `issueEnrollment` may be run
    // again by design, so the exchange accepts a second enrollment of the row.
    const { mintEnrollToken, hashEnrollToken } =
      await import('../src/providers/compute/enrollment.ts')
    const sys = env.system as any
    const m   = await enrolled('re-enrolled')

    const token = mintEnrollToken().token
    await sys.server.update({ where: { id: m.id }, data: {
      enrollTokenHash: hashEnrollToken(token), enrollExpiresAt: new Date(Date.now() + 60_000),
    }})
    const fresh = await generateSigningKeys()
    const res = await env.http.post(`/servers/${m.id}/enroll`).send({ token, cert: CERT, publicKey: fresh.publicKey })
    expect(res.status).toBe(200)
    expect((await sys.server.findFirst({ where: { id: m.id } })).outpostPublicKey).toBe(fresh.publicKey)

    // Paired, because either alone passes against the wrong fix — a route that
    // kept the old key would satisfy the first, one that broke both the second.
    expect((await heartbeat(m.id, { privateKey: fresh.privateKey })).status).toBe(200)
    expect((await heartbeat(m.id, m.key)).status).toBe(401)
  })

  test('…and REFUSED on the fleet key, which is the whole security property', async () => {
    // The fleet secret is one string every machine holds. Accepting it here
    // would leave any compromised box able to forge this machine's check-in —
    // which is the thing per-machine credentials exist to stop, and would be
    // stopped nowhere if the old key kept working beside the new one.
    const m = await enrolled('fleet-key-refused')
    const res = await heartbeat(m.id, FLEET)
    expect(res.status).toBe(401)

    const after = await (env.system as any).server.findFirst({ where: { id: m.id } })
    expect(after.status).toBe('installing')
  })

  test('a machine with NO credential is refused, fleet key and all', async () => {
    // The fleet key is not an authentication input any more. It was accepted
    // only while an imported machine had no way to get a credential of its own;
    // `issueEnrollment` is that way, so one string that opens every machine no
    // longer opens any.
    //
    // This is a machine an operator has not finished installing, which is a
    // different thing from one that is broken — the screen for it says so and
    // prints the command. Paired with that same machine working the moment it
    // enrolls, two rows down.
    const sys = env.system as any
    const row = await sys.server.create({ data: {
      workspaceId: ws.id, name: 'imported', slug: `imported-${Math.random().toString(36).slice(2, 7)}`,
      status: 'pending', role: 'general', providerKind: 'custom',
      registerMethod: 'imported', ipAddress: '10.0.1.9',
    }})
    expect(row.outpostPublicKey ?? null).toBeNull()
    expect((await heartbeat(row.id as string, FLEET)).status).toBe(401)
  })

  test('a machine that does not exist is refused, not rescued by the fleet key', async () => {
    const res = await heartbeat('00000000-0000-0000-0000-000000000000', FLEET)
    expect(res.status).toBe(401)
  })

  test('a machine whose public key is cleared is refused, its old key and a shared secret alike', async () => {
    const m = await enrolled('key-cleared')
    await (env.system as any).server.update({ where: { id: m.id }, data: { outpostPublicKey: null } })

    expect((await heartbeat(m.id, m.key)).status).toBe(401)
    expect((await heartbeat(m.id, FLEET)).status).toBe(401)
  })

  test('and the OUTBOUND target signs with the hub key the machine pinned', async () => {
    // Basecamp signs its calls TO a machine — `/exec`, `/deploy`,
    // `/system/prune` — and the Outpost verifies with the hub key it was
    // answered at enrollment (`FJS-D1604`).
    const m = await enrolled('outbound-key')

    // The heartbeat is what registers the target, and it carries the URL.
    const { signRequest } = await import('@frontierjs/toolbelt/signature')
    const body = JSON.stringify({
      outpost_version: '0.4.1', health: { cpu: 1, memory: 1 },
      outpost_url: 'https://127.0.0.1:8180',
    })
    const path = `/servers/${m.id}`
    const headers = await signRequest({
      ...m.key, method: 'POST', path, serviceMethod: 'heartbeat', query: '', body,
      timestamp: Math.floor(Date.now() / 1000), nonce: crypto.randomUUID(),
    })
    const req = env.http.post(path).set('x-service-method', 'heartbeat')
    for (const [k, v] of Object.entries(headers)) req.set(k, v as string)
    expect((await req.send(JSON.parse(body))).status).toBe(200)

    const target = await app.conduit.resolve(`outpost:${m.id}`)
    // A REF, never the material.
    expect(target.auth).toEqual({ type: 'signed', signer: 'ed25519', ref: 'hub:signing', params: { audience: m.id } })
    // And pinned to the certificate it enrolled with (FJS-1603).
    expect(target.pinned_cert).toBe(CERT)

    // A target stored without the machine's name, at the same address and pin,
    // is written again: the machine refuses every command signed under it.
    await app.conduit.register({ ...target, auth: { type: 'signed', signer: 'ed25519', ref: 'hub:signing' } })
    const beat = env.http.post(path).set('x-service-method', 'heartbeat')
    for (const [k, v] of Object.entries(await signRequest({
      ...m.key, method: 'POST', path, serviceMethod: 'heartbeat', query: '', body,
      timestamp: Math.floor(Date.now() / 1000), nonce: crypto.randomUUID(),
    }))) beat.set(k, v as string)
    expect((await beat.send(JSON.parse(body))).status).toBe(200)
    expect((await app.conduit.resolve(`outpost:${m.id}`)).auth.params).toEqual({ audience: m.id })

    // A machine that then reports plain http loses its target rather than
    // keeping one that would carry commands in the clear.
    const plain = JSON.stringify({ outpost_version: '0.4.1', health: { cpu: 1, memory: 1 },
      outpost_url: 'http://127.0.0.1:8180' })
    const again = env.http.post(path).set('x-service-method', 'heartbeat')
    for (const [k, v] of Object.entries(await signRequest({
      ...m.key, method: 'POST', path, serviceMethod: 'heartbeat', query: '', body: plain,
      timestamp: Math.floor(Date.now() / 1000), nonce: crypto.randomUUID(),
    }))) again.set(k, v as string)
    expect((await again.send(JSON.parse(plain))).status).toBe(200)
    expect(await app.conduit.resolve(`outpost:${m.id}`)).toBeNull()
  })

  // FJS-4117. The hub key derives from ENCRYPTION_KEY, so a dev hub holding a
  // restored database is a fully authorized second hub: outside production an
  // Outpost that is not on this machine gets no signed target, under the
  // condition that opens a vendor write.
  test('outside production a machine that is not here gets no signed target, unless spending is allowed', async () => {
    const { env: hubEnv } = await import('../src/core/env.ts')
    const { retireUnreachableOutposts } = await import('../src/providers/compute/accounts.ts')
    const { signRequest } = await import('@frontierjs/toolbelt/signature')
    const beat = async (m: { id: string, key: { privateKey: string } }, url: string) => {
      const body = JSON.stringify({ outpost_version: '0.4.1', health: { cpu: 1, memory: 1 }, outpost_url: url })
      const path = `/servers/${m.id}`
      const req  = env.http.post(path).set('x-service-method', 'heartbeat')
      for (const [k, v] of Object.entries(await signRequest({
        ...m.key, method: 'POST', path, serviceMethod: 'heartbeat', query: '', body,
        timestamp: Math.floor(Date.now() / 1000), nonce: crypto.randomUUID(),
      }))) req.set(k, v as string)
      expect((await req.send(JSON.parse(body))).status).toBe(200)
    }
    const real = 'https://203.0.113.5:8180'

    const m = await enrolled('not-here')
    await beat(m, real)
    expect(await app.conduit.resolve(`outpost:${m.id}`)).toBeNull()

    // A target a restored database already carries goes at boot, and a machine
    // on this host stays.
    const desc = (id: string, address: string) => ({
      id: `outpost:${id}`, kind: 'outpost', protocol: 'http', address, pinned_cert: CERT,
      auth: { type: 'signed', signer: 'ed25519', ref: 'hub:signing' },
      registered_at: Date.now(), last_seen_at: Date.now(),
    }) as any
    await app.conduit.register(desc('restored-real', real))
    await app.conduit.register(desc('restored-here', 'https://127.0.0.1:8180'))
    expect(await retireUnreachableOutposts(app)).toBe(1)
    expect(await app.conduit.resolve('outpost:restored-real')).toBeNull()
    expect(await app.conduit.resolve('outpost:restored-here')).not.toBeNull()
    await app.conduit.deregister('outpost:restored-here')

    // The pair: with spending allowed the same heartbeat registers it.
    const before = (hubEnv as any).ALLOW_CLOUD_SPEND
    ;(hubEnv as any).ALLOW_CLOUD_SPEND = '1'
    try {
      await beat(m, real)
      expect((await app.conduit.resolve(`outpost:${m.id}`))?.address).toBe(real)
    } finally {
      ;(hubEnv as any).ALLOW_CLOUD_SPEND = before
    }
  })

  test('there is no outbound fleet-key branch left to take', async () => {
    // The control for the row above, and the claim is an absence: a target is
    // registered by `heartbeat` and nowhere else, heartbeat is behind the
    // signature guard, and that guard refuses a machine with no credential. So
    // a machine that could take a fleet-key branch cannot reach the code that
    // would offer one.
    //
    // Asserted by DOING it: a machine with no credential is refused, and no
    // target exists for it afterwards. Without this row, deleting the branch is
    // a claim about reachability that nothing checks.
    const sys = env.system as any
    const row = await sys.server.create({ data: {
      workspaceId: ws.id, name: 'no-target',
      slug: `no-target-${Math.random().toString(36).slice(2, 7)}`,
      status: 'pending', role: 'general', providerKind: 'custom',
      registerMethod: 'imported', ipAddress: '10.0.1.11',
    }})
    expect((await heartbeat(row.id as string, FLEET)).status).toBe(401)
    expect(await app.conduit.resolve(`outpost:${row.id}`).catch(() => null)).toBeNull()
  })

  test('every refusal is the SAME sentence, whatever the reason', async () => {
    // The caller here is unauthenticated by definition. *No such machine* and
    // *that signature is wrong* must not be distinguishable, or a stranger
    // learns which server ids are real by reading the difference.
    const m = await enrolled('one-sentence')
    const answers = await Promise.all([
      heartbeat('00000000-0000-0000-0000-000000000000', FLEET),
      heartbeat(m.id, FLEET),
      heartbeat(m.id, { privateKey: MACHINE.privateKey }),
    ])
    const shapes = new Set(answers.map(r => `${r.status} ${JSON.stringify(r.body)}`))
    expect(shapes.size).toBe(1)
    expect([...shapes][0]).toContain('401')
  })
})

// ─── The grant table against the schema ──────────────────────────────────

/**
 * Every capability name the SCHEMA implies, read off the parse.
 *
 * The shape matters and is the reason the first version of this file passed
 * while grading nothing: an attribute is `{ kind }`, never `{ name }`, and
 * moves hang off `attributes[].transitions` rather than off the model. Reading
 * the wrong key found zero moves, so *every move is granted* was vacuously true
 * — a tripwire that fires on nothing, which is the exact failure it exists to
 * catch, one level up.
 */
async function schemaCapabilities() {
  const { parseFile } = await import('@frontierjs/litestone')
  const { schema }    = parseFile(SCHEMA) as any

  const human = new Set<string>()   // what a role must be able to hold
  const all   = new Set<string>()   // every name the schema can justify

  for (const model of schema.models) {
    const attrs    = (model.attributes ?? []) as any[]
    const isCapped = attrs.some(a => a.kind === 'capabilities')

    for (const verb of ['create', 'update', 'delete']) all.add(`${model.name}.${verb}`)
    for (const f of model.fields ?? [])
      if ((f.attributes ?? []).some((a: any) => a.kind === 'capability'))
        all.add(`${model.name}.${f.name}`)

    for (const attr of attrs) {
      if (attr.kind !== 'transitions') continue
      for (const [name, move] of Object.entries(attr.transitions ?? {}) as [string, any][]) {
        all.add(`${model.name}.${name}`)
        // `@system` moves are the machine reporting on itself. A move nobody
        // asks for is nobody's grant — `core/capabilities.ts` says so, and
        // granting them would put eleven entries in a role editor of which
        // eight are noise.
        if (isCapped && !move.system) human.add(`${model.name}.${name}`)
      }
    }
    if (isCapped) for (const verb of ['create', 'update', 'delete']) human.add(`${model.name}.${verb}`)
  }
  return { human, all }
}

describe('the grant table and the schema are one vocabulary', () => {
  test('the parse actually finds moves — the tripwire is armed', async () => {
    // The control for the two rows below, and it is not ceremony: both of them
    // pass against an empty set, which is what a wrong key silently produces.
    const { human } = await schemaCapabilities()
    expect(human.has('Server.provision')).toBe(true)
    expect(human.has('Server.drain')).toBe(true)
    // …and a machine's own move is NOT in it.
    expect(human.has('Server.checkIn')).toBe(false)
  })

  test('every human move on a capability model is somebody\'s grant', async () => {
    // `ROLE_GRANTS` is a hand-kept table and `@@transitions` is the schema, and
    // nothing held them together. Adding `provision` and `destroy` was the
    // measurement: both landed, both were gated, and every caller was refused
    // by name — an OWNER included — because the grid had never heard of them.
    const { human }     = await schemaCapabilities()
    const { grantsFor } = await import('../src/core/capabilities.ts')
    const held = new Set(grantsFor('owner'))
    expect([...human].filter(g => !held.has(g))).toEqual([])
  })

  test('and the reverse — the table names no capability the schema cannot justify', async () => {
    // A grant for a move that was renamed or deleted is dead weight in a role
    // editor forever, and reads as a capability somebody has.
    const { all }       = await schemaCapabilities()
    const { grantsFor } = await import('../src/core/capabilities.ts')
    expect(grantsFor('owner').filter(g => !all.has(g))).toEqual([])
  })
})

// ─── The Hetzner dialect ─────────────────────────────────────────────────
//
// The same tier as `the DigitalOcean dialect` above, over a vendor that
// disagrees in every way a connector can. Each of these is one of the
// disagreements, and each of them reached the boundary.

describe('the Hetzner dialect', () => {
  const catalogOf = (types: unknown[], locations: unknown[] = [], images: unknown[] = []) =>
    hetzner.catalog(canned({
      '/v1/locations':    { locations },
      '/v1/server_types': { server_types: types },
      '/v1/images':       { images },
    }))

  const priceRow = (net: number) => ({ net: net.toFixed(10), gross: (net * 1.19).toFixed(10) })

  test('a price is a STRING, and it is per location', async () => {
    // DigitalOcean states one number for a size and lists the regions that have
    // it. Hetzner states a price per location, so one number would have had to
    // be chosen here — and whichever was chosen is the figure quoted on the
    // wizard's cost line and copied onto `Server.plan`.
    const cat = await catalogOf([{
      name: 'cpx11', architecture: 'x86', description: 'CPX 11', cores: 2, memory: 2, disk: 40,
      prices: [
        { location: 'nbg1', price_monthly: priceRow(4.35) },
        { location: 'hel1', price_monthly: priceRow(4.85) },
      ],
    }])
    expect(cat.sizes[0].prices).toEqual({ nbg1: 518, hel1: 577 })
    expect(cat.sizes[0].currency).toBe('EUR')
  })

  test('the price read is GROSS, which is what this account is billed', async () => {
    // Paired with the row above by being the same call read the other way: net
    // and gross differ by the account's own VAT, so a connector reading the
    // wrong one is off by nineteen percent and still looks like a price.
    const cat = await catalogOf([{
      name: 'cpx11', architecture: 'x86', cores: 2, memory: 2, disk: 40,
      prices: [{ location: 'nbg1', price_monthly: { net: '4.3500000000', gross: '5.1765000000' } }],
    }])
    expect(cat.sizes[0].prices.nbg1).toBe(518)   // gross
    expect(cat.sizes[0].prices.nbg1).not.toBe(435)  // net, the other plausible read
  })

  test('EUR is not USD, and the divisor is the currency’s', async () => {
    // The first non-dollar currency to cross this boundary, which is what
    // `minorUnits(currency)` was always for. Both are 2 here — the assertion is
    // that the CODE travels, so a screen dividing by a hundred is dividing by
    // the euro’s exponent and not by a constant that happens to match.
    const cat = await catalogOf([{
      name: 'cax11', architecture: 'arm', cores: 2, memory: 1.9, disk: 40,
      prices: [{ location: 'fsn1', price_monthly: priceRow(3.79) }],
    }])
    expect(cat.sizes[0].currency).toBe('EUR')
    expect(cat.sizes[0].prices.fsn1).toBe(451)
  })

  test('memory is GIGABYTES AS A FLOAT, where DigitalOcean sends whole megabytes', async () => {
    // `1.9` is a value Hetzner really sends. A connector copying DO’s read
    // would carry 1.9 MB into a picker rendering `0 GB`, which is a size nobody
    // would choose and nothing would report as broken.
    const cat = await catalogOf([{
      name: 'cax11', architecture: 'arm', cores: 2, memory: 1.9, disk: 40,
      prices: [{ location: 'fsn1', price_monthly: priceRow(3.79) }],
    }])
    expect(cat.sizes[0].memoryMb).toBe(1946)
    expect(Math.round(cat.sizes[0].memoryMb / 1024)).toBe(2)
  })

  test('a type priced nowhere is not offered, because it cannot be quoted', async () => {
    // The keys of `prices` are the availability list, so a type with an empty
    // one is a size the picker would offer and the cost line could not fill.
    const cat = await catalogOf([
      { name: 'ghost', architecture: 'x86', cores: 1, memory: 1, disk: 20, prices: [] },
      { name: 'cpx11', architecture: 'x86', cores: 2, memory: 2, disk: 40,
        prices: [{ location: 'nbg1', price_monthly: priceRow(4.35) }] },
    ])
    expect(cat.sizes.map((s: any) => s.slug)).toEqual(['cpx11'])
  })

  test('an architecture the connector does not know is not offered, never read as x86', async () => {
    // An amd64 image on a box of another architecture does not run, so a size
    // with a word nobody has seen is refused rather than defaulted.
    const cat = await catalogOf([
      { name: 'rx11', architecture: 'riscv', cores: 2, memory: 2, disk: 40,
        prices: [{ location: 'fsn1', price_monthly: priceRow(2.99) }] },
      { name: 'cax11', architecture: 'arm', cores: 2, memory: 4, disk: 40,
        prices: [{ location: 'fsn1', price_monthly: priceRow(3.79) }] },
    ])
    expect(cat.sizes.map((s: any) => [s.slug, s.arch])).toEqual([['cax11', 'arm']])
  })

  test('a location is a region, and every one Hetzner lists is available', async () => {
    // Not a stub: Hetzner publishes no per-location availability flag, because
    // what can be created where is per server TYPE. That availability is the
    // price map, and this field is the vendor saying the location exists.
    const cat = await catalogOf([], [
      { name: 'nbg1', description: 'Nuremberg DC Park 1' },
      { name: 'hel1', description: 'Helsinki DC Park 1' },
    ])
    expect(cat.regions.map((r: any) => r.slug)).toEqual(['nbg1', 'hel1'])
    expect(cat.regions.every((r: any) => r.available)).toBe(true)
    expect(cat.regions[0].label).toBe('Nuremberg DC Park 1')
  })

  test('nine state words are normalized, and `migrating` is not `running`', async () => {
    const state = async (st: string) => (await hetzner.machine(
      canned({ '/v1/servers/': { server: { id: 1, status: st, public_net: { ipv4: null } } } }), '1',
    ))!.status

    expect(await state('initializing')).toBe('starting')
    expect(await state('starting')).toBe('starting')
    expect(await state('running')).toBe('running')
    expect(await state('stopping')).toBe('stopping')
    expect(await state('off')).toBe('off')
    expect(await state('deleting')).toBe('deleting')
    expect(await state('rebuilding')).toBe('rebuilding')
    // A machine being moved between hosts is reachable and must not be given
    // work, which is the distinction the state exists for.
    expect(await state('migrating')).toBe('rebuilding')
    // Hetzner has an `unknown` of its own, and a word nobody has seen lands in
    // the same place — recorded as unrecognized rather than guessed at.
    expect(await state('unknown')).toBe('unknown')
    expect(await state('teleporting')).toBe('unknown')
  })

  test('the address is one nested object, not a list filtered by type', async () => {
    const withIp = await hetzner.machine(canned({ '/v1/servers/': { server: {
      id: 7, status: 'running',
      public_net: { ipv4: { id: 1, ip: '198.51.100.7' } },
      datacenter: { name: 'nbg1-dc3', location: { name: 'nbg1' } },
    } } }), '7')
    expect(withIp!.ipAddress).toBe('198.51.100.7')
    // Nested one deeper than DO's too: a datacenter is IN a location, and the
    // location is what a catalog names.
    expect(withIp!.region).toBe('nbg1')

    // Still building. Paired, because a reader that answered null for both
    // would satisfy any test that only asked about the empty case.
    const building = await hetzner.machine(canned({ '/v1/servers/': { server: {
      id: 8, status: 'initializing', public_net: { ipv4: null },
    } } }), '8')
    expect(building!.ipAddress).toBeNull()
  })

  test('a 404 is `it is gone`, and any other failure is `we could not ask`', async () => {
    const gone = canned({}, 404)
    expect(await hetzner.machine(gone, '1')).toBeNull()

    // The pair: a 500 must NEVER read as gone, because the caller turns a null
    // into a `reportDestroyed` move on a machine that is still running.
    const broken = async () => ({ data: null, status: 500, error: { kind: 'server_error' } })
    await expect(hetzner.machine(broken as any, '1')).rejects.toThrow(/Hetzner/)
  })

  test('only available system images are asked for', async () => {
    // A deprecated image is a create the vendor refuses. Asserted on the PATH,
    // because the stand-in would have to be trusted to filter otherwise and
    // the real vendor is the thing being asked.
    const paths: string[] = []
    await hetzner.catalog(async (req: any) => {
      paths.push(req.path)
      return { data: { locations: [], server_types: [], images: [] }, status: 200 }
    })
    const images = paths.find(p => p.startsWith('/v1/images'))!
    expect(images).toContain('type=system')
    expect(images).toContain('status=available')
    // And Hetzner's page maximum is 50, a quarter of DigitalOcean's. A page
    // size copied from the other connector is accepted and silently clamped,
    // which is a list that looks complete and is not.
    expect(paths.every(p => p.includes('per_page=50'))).toBe(true)
  })

  // Longest prefix first: `canned` takes the first key a path starts with.
  const hzBackupsOf = (backup_window: string | null, images: unknown[] = [], actions: unknown[] = []) => hetzner.backups(canned({
    '/v1/servers/9/actions': { actions },
    '/v1/servers/9':         { server: { id: 9, status: 'running', backup_window } },
    '/v1/images':            { images },
  }), '9')

  test("the server's window is the whole policy: daily, seven kept, and a window across midnight", async () => {
    // Hetzner has no policy endpoint and one plan. `"22-02"` is four hours,
    // not minus twenty.
    expect(await hzBackupsOf('22-02')).toMatchObject({
      enabled: true, plan: 'daily', hour: 22, weekday: null, windowHours: 4, retentionDays: 7,
    })
    expect(await hzBackupsOf(null)).toEqual({
      enabled: false, plan: null, hour: null, weekday: null,
      windowHours: null, retentionDays: null, taken: [], pending: false,
    })
  })

  test('a running enable or disable reads as pending, and only running actions are asked for', async () => {
    const paths: string[] = []
    const read  = canned({ '/v1/servers/9/actions': { actions: [{ id: 4, command: 'enable_backup', status: 'running' }] },
                           '/v1/servers/9': { server: { id: 9, backup_window: null } }, '/v1/images': { images: [] } })
    const b = await hetzner.backups(async (req: any) => { paths.push(req.path); return read(req) }, '9')
    expect(b!.pending).toBe(true)
    expect(paths.find(p => p.includes('/actions'))).toContain('status=running')
    expect((await hzBackupsOf(null, [], [{ id: 5, command: 'poweroff', status: 'running' }]))!.pending).toBe(false)
  })

  test('taken backups are the images bound to the server, and one still creating is not taken', async () => {
    const paths: string[] = []
    const b = await hetzner.backups(async (req: any) => {
      paths.push(req.path)
      return req.path.startsWith('/v1/servers/')
        ? { data: { server: { id: 9, backup_window: '06-10' } }, status: 200 }
        : { data: { images: [
            { id: 31, type: 'backup', status: 'available', created: '2026-11-02T06:10:00+00:00', image_size: 2.4, bound_to: 9 },
            { id: 32, type: 'backup', status: 'available', created: '2026-11-03T06:10:00+00:00', image_size: null, bound_to: 9 },
            { id: 33, type: 'backup', status: 'creating',  created: '2026-11-04T06:01:00+00:00', image_size: null, bound_to: 9 },
          ] }, status: 200 }
    }, '9')
    expect(paths.find(p => p.startsWith('/v1/images'))).toContain('type=backup&bound_to=9')
    expect(b!.taken).toEqual([
      { id: '32', at: '2026-11-03T06:10:00+00:00', sizeGb: null },
      { id: '31', at: '2026-11-02T06:10:00+00:00', sizeGb: 2.4 },
    ])
  })

  const hzSetOn = async (backup_window: string | null, policy: any) => {
    const sent: string[] = []
    const ok = await hetzner.setBackups(async (req: any) => {
      if (req.method === 'POST') { sent.push(req.path); return { data: { action: {} }, status: 201 } }
      return { data: { server: { id: 9, backup_window } }, status: 200 }
    }, '9', policy)
    return { ok, sent }
  }

  test('daily at a window of Hetzner’s choosing is the one policy, switched on and off', async () => {
    expect((await hzSetOn(null, { plan: 'daily', hour: null })).sent).toEqual(['/v1/servers/9/actions/enable_backup'])
    expect(await hzSetOn('22-02', { plan: 'daily', hour: null })).toEqual({ ok: true, sent: [] })
    expect((await hzSetOn('22-02', null)).sent).toEqual(['/v1/servers/9/actions/disable_backup'])
    expect(await hzSetOn(null, null)).toEqual({ ok: true, sent: [] })
  })

  test('a weekly plan or an hour is refused by name, since Hetzner would keep neither', async () => {
    const never = async () => { throw new Error('sent') }
    await expect(hetzner.setBackups(never, '9', { plan: 'weekly', hour: null, weekday: 'SUN' })).rejects.toThrow(/daily only/)
    await expect(hetzner.setBackups(never, '9', { plan: 'daily', hour: 4 })).rejects.toThrow(/leave the hour empty/)
  })

  test('a 403 on a write is a Read token, Hetzner having no finer scope to name', async () => {
    await expect(hetzner.setBackups(async (req: any) => req.method === 'POST'
      ? { data: { error: { code: 'forbidden', message: 'insufficient permissions' } }, status: 403, error: { kind: 'auth_failed' } }
      : { data: { server: { id: 9, backup_window: null } }, status: 200 },
      '9', { plan: 'daily', hour: null })).rejects.toThrow(/^Hetzner: auth_failed \(forbidden\) — insufficient permissions; the token needs Read & Write$/)
  })
})

// ─── Hetzner, through the real seam ──────────────────────────────────────

describe('Hetzner answers through conduit, and is marked with LABELS', () => {
  const hzSpec = (over: Record<string, unknown> = {}) => ({
    name: 'hz-web-01', region: 'nbg1', size: 'cpx11', image: 'ubuntu-24.04',
    userData: '#!/bin/bash\ntrue', mark: markFor('hz-abc'), ...over,
  })

  test('the token is resolved out of an @encrypted column and reaches the vendor', async () => {
    const cat = await hetzner.catalog(sendVia(app, await registerAtHz(hzAccount)))
    expect(cat.regions.map((r: any) => r.slug)).toContain('nbg1')
    // Priced differently in two locations at the stand-in, which is the whole
    // reason `prices` is a map.
    const cpx11 = cat.sizes.find((s: any) => s.slug === 'cpx11')
    expect(priceIn(cpx11, 'nbg1')).toBe(518)
    expect(priceIn(cpx11, 'hel1')).toBe(577)
    // And a type sold in one location only, which is what makes *a size this
    // region does not have* answerable without arranging anything.
    expect(priceIn(cat.sizes.find((s: any) => s.slug === 'cax11'), 'nbg1')).toBeNull()
  })

  test('the mark crosses as a LABEL MAP, and DO’s spelling would be refused', async () => {
    // The finding this whole phase exists for. `basecamp:server:<id>` is a
    // legal DigitalOcean tag and is NOT a legal Hetzner label key, so a
    // `MachineSpec` carrying a flat list of tag strings could not be written
    // here at all — which is why the caller states a mark and each connector
    // states the spelling.
    hzSink.reset()
    const send = sendVia(app, await registerAtHz(hzAccount))

    await hetzner.create(send, hzSpec({ mark: markFor('hz-xyz') }))
    expect((hzSink.created[0] as any).labels).toEqual({ basecamp: '', 'basecamp.server': 'hz-xyz' })

    // The negative control, and it is the vendor's own refusal rather than
    // this repo's opinion of it: the stand-in applies Hetzner's key grammar,
    // so the spelling the other connector uses is a 400 here.
    await expect(send({ method: 'POST', path: '/v1/servers', body: {
      name: 'bad-label', server_type: 'cpx11', image: 'ubuntu-24.04', location: 'nbg1',
      labels: { 'basecamp:server:abc': '' },
    }})).resolves.toMatchObject({ status: 400 })
  })

  test('the mark comes back OUT, so an orphan at Hetzner names itself too', async () => {
    hzSink.reset()
    const send = sendVia(app, await registerAtHz(hzAccount))
    const made = await hetzner.create(send, hzSpec({ mark: markFor('hz-round') }))

    expect((await hetzner.machine(send, made.providerServerId))!.serverId).toBe('hz-round')
    // The control: the seeded machine carries no labels, so a reader answering
    // something for everything would report one here.
    expect((await hetzner.machine(send, '7701'))!.serverId).toBeNull()
  })

  test('a sweep selects on EXISTENCE and a lookup on EQUALITY', async () => {
    // Hetzner's selector grammar, which is not DO's exact-match tag filter —
    // and the two questions have to stay different: a sweep has no id, which is
    // the whole reason it is a list.
    hzSink.reset()
    const send = sendVia(app, await registerAtHz(hzAccount))
    await hetzner.create(send, hzSpec({ mark: markFor('hz-one') }))
    await hetzner.create(send, hzSpec({ name: 'hz-web-02', mark: markFor('hz-two') }))

    expect(await hetzner.marked(send, fleetMark())).toHaveLength(2)
    expect(await hetzner.marked(send, markFor('hz-one'))).toHaveLength(1)
    // The seeded machine has no labels at all, so a selector that was ignored
    // would return three.
    expect(await hetzner.marked(send, markFor('nobody'))).toHaveLength(0)
  })

  test('a create names a type the location does not sell and is refused BY THE VENDOR', async () => {
    const send = sendVia(app, await registerAtHz(hzAccount))
    await expect(hetzner.create(send, hzSpec({ size: 'cax11', region: 'nbg1' })))
      .rejects.toThrow(/^Hetzner: refused \(invalid_input\) — server type cax11 is not available in nbg1$/)
    // Paired with the same call one location over, which the vendor accepts.
    await expect(hetzner.create(send, hzSpec({ size: 'cax11', region: 'fsn1' })))
      .resolves.toMatchObject({ providerServerId: expect.any(String) })
  })

  test('a refused create carries the vendor\'s OWN sentence, not just the status', async () => {
    const send = sendVia(app, await registerAtHz(hzAccount))
    await expect(hetzner.create(send, hzSpec({ size: 'cax11', region: 'nbg1' })))
      .rejects.toThrow(/not available in nbg1/)
  })

  test('a destroy answers 200 WITH A BODY, where DigitalOcean answers 204 with none', async () => {
    // A connector reading a body unconditionally works against one vendor and
    // throws against the other, and neither dialect tier can see it.
    hzSink.reset()
    const send = sendVia(app, await registerAtHz(hzAccount))
    const made = await hetzner.create(send, hzSpec())

    expect(await hetzner.destroy(send, made.providerServerId)).toBe(true)
    expect(await hetzner.machine(send, made.providerServerId)).toBeNull()
    // Idempotent, for DigitalOcean's reason: every path in is a job that may be
    // redelivered.
    expect(await hetzner.destroy(send, made.providerServerId)).toBe(true)
  })

  test('verify ASKS the vendor, and a token it rejects does not verify', async () => {
    expect(await hetzner.verify(sendVia(app, await registerAtHz(hzAccount)))).toBe(true)

    const bad = await (env.system as any).secret.create({ data: {
      workspaceId: ws.id, name: 'hz-bad', kind: 'providerKey',
      providerKind: 'hetzner', data: JSON.stringify({ token: 'nope' }),
    }})
    expect(await hetzner.verify(sendVia(app, await registerAtHz(bad)))).toBe(false)
  })

  test('the spend guard covers the second cloud without knowing there was one', async () => {
    // It is on the TRANSPORT, so a vendor added later is guarded by a rule
    // nobody remembered to apply to it. The pair is that the stand-in still
    // works — a guard that refused loopback too would look identical from every
    // test that only asked about the refusal.
    const real = await registerAccount(app, hzAccount, { address: 'https://api.hetzner.cloud' })
    await expect(sendVia(app, real!)({ method: 'POST', path: '/v1/servers', body: {} }))
      .rejects.toThrow(/refusing to POST/)
    await expect(hetzner.create(sendVia(app, await registerAtHz(hzAccount)), hzSpec()))
      .resolves.toMatchObject({ providerServerId: expect.any(String) })
  })
})

// ─── Two clouds, one vocabulary ──────────────────────────────────────────
//
// The oracle, and the reason a second cloud was built at all. Everything above
// grades a connector against its own stand-in, which can only ever say that a
// connector is consistent with itself. This runs ONE script against both and
// asserts they answer in the same words — which is the difference between
// `ComputeConnector` being a translation layer and being a second spelling of
// DigitalOcean.
//
// Table-driven with a `test` per cloud rather than a loop inside one test, so a
// failure names the vendor instead of the iteration that got there first.

describe('two clouds, one vocabulary', () => {
  // The accounts are read through a FUNCTION: the table is built when the
  // describe is defined, which is before `beforeAll` has created either row.
  const clouds = () => [
    { kind: 'digitalocean' as ComputeProvider, connector: digitalOcean, account: () => account, address: SINK,
      region: 'nyc3', size: 's-1vcpu-1gb', image: 'ubuntu-24-04-x64', currency: 'USD',
      backupPolicy: { plan: 'daily' as const, hour: 20 },
      hold: sink.holdBackups, settle: sink.settleBackups, boot: sink.boot, created: sink.created,
      reset: async () => sink.reset() },
    { kind: 'hetzner' as ComputeProvider, connector: hetzner, account: () => hzAccount, address: HZ_SINK,
      region: 'nbg1', size: 'cpx11', image: 'ubuntu-24.04', currency: 'EUR',
      // Hetzner picks the window, so the policy names no hour.
      backupPolicy: { plan: 'daily' as const, hour: null },
      hold: hzSink.holdBackups, settle: hzSink.settleBackups, boot: hzSink.boot, created: hzSink.created,
      reset: async () => hzSink.reset() },
  ]

  for (const c of clouds()) {
    test(`${c.kind}: the registry answers the connector this account's kind names`, () => {
      // A mis-keyed `CONNECTORS` map is invisible until something provisions:
      // every read would be routed to the wrong dialect and answer plausibly
      // shaped nonsense.
      expect(connectorFor(c.kind)).toBe(c.connector)
      expect(c.connector.kind).toBe(c.kind)
      expect(c.connector.label.length).toBeGreaterThan(0)
    })

    test(`${c.kind}: a descriptor carries a REF and never the material`, async () => {
      const secret = c.account()
      const d = c.connector.descriptor({
        accountId: secret.id, ref: `secret:${secret.id}#token`, address: c.address,
      })
      expect(d.id).toBe(targetFor(c.kind, secret.id))
      expect((d.auth as any).type).toBe('bearer')
      expect((d.auth as any).ref).toBe(`secret:${secret.id}#token`)
      // The material is resolved at send time. A descriptor holding it is what
      // `GET /conduitTargets` would then hand out.
      expect(JSON.stringify(d)).not.toContain('dop_v1_devtoken')
      expect(JSON.stringify(d)).not.toContain(HZ_TOKEN)
    })

    test(`${c.kind}: a catalog is regions, sizes and images in this app's shapes`, async () => {
      const cat = await c.connector.catalog(sendVia(app, await registerAt(c.account(), c.address)))

      expect(cat.regions.length).toBeGreaterThan(0)
      expect(cat.sizes.length).toBeGreaterThan(0)
      expect(cat.images.length).toBeGreaterThan(0)

      for (const r of cat.regions) {
        expect(typeof r.slug).toBe('string')
        expect(r.slug.length).toBeGreaterThan(0)
        expect(typeof r.label).toBe('string')
        expect(typeof r.available).toBe('boolean')
      }

      const listed = new Set(cat.regions.map((r: any) => r.slug))
      for (const s of cat.sizes) {
        expect(s.currency).toMatch(/^[A-Z]{3}$/)
        expect(s.vcpu).toBeGreaterThan(0)
        expect(s.memoryMb).toBeGreaterThan(0)
        expect(s.diskGb).toBeGreaterThan(0)
        // The cross-field invariant, and the one an oracle is for: a price map
        // keyed by anything but a region slug is a size the wizard offers and
        // cannot filter, and every assertion inside one connector passes with
        // the keys wrong.
        expect(Object.keys(s.prices).length).toBeGreaterThan(0)
        for (const [region, minor] of Object.entries(s.prices)) {
          expect(listed.has(region)).toBe(true)
          expect(Number.isInteger(minor)).toBe(true)
          expect(minor as number).toBeGreaterThan(0)
        }
      }

      for (const i of cat.images) {
        expect(i.slug.length).toBeGreaterThan(0)
        expect(typeof i.label).toBe('string')
      }
    })

    test(`${c.kind}: a machine is made, named by its mark, and unmade`, async () => {
      // The whole lifecycle in this app's own words, with nothing in it naming
      // a vendor. If the boundary is a layer, this test does not know which
      // cloud it is running against — and it does not.
      await c.reset()
      const send   = sendVia(app, await registerAt(c.account(), c.address))
      const serial = `parity-${c.kind}`

      const made = await c.connector.create(send, {
        name: `parity-01`, region: c.region, size: c.size, image: c.image,
        userData: '#!/bin/bash\ntrue', mark: markFor(serial),
      })
      expect(made.providerServerId).toBeTruthy()

      // A create returns before the machine is up, at both vendors. A caller
      // treating the create response as *ready* would work against neither.
      const fresh = await c.connector.machine(send, made.providerServerId)
      expect(fresh!.status).toBe('starting')
      expect(fresh!.ipAddress).toBeNull()
      expect(fresh!.region).toBe(c.region)
      // The mark, read back out of whatever the vendor stores it in.
      expect(fresh!.serverId).toBe(serial)

      // Both questions, at both clouds: the sweep and the lookup.
      expect((await c.connector.marked(send, fleetMark()))
        .map((m: any) => m.providerServerId)).toContain(made.providerServerId)
      expect(await c.connector.marked(send, markFor(serial))).toHaveLength(1)

      // A machine is bought with its backups off, at both vendors, when the
      // spec names none (`FJS-D1864`).
      expect(await c.connector.backups(send, made.providerServerId)).toEqual({
        enabled: false, plan: null, hour: null, weekday: null,
        windowHours: null, retentionDays: null, taken: [], pending: false,
      })

      // Accepted and not applied yet: the reading is the old state, and says
      // so. A second ask meanwhile is refused, as both vendors refuse one.
      c.hold()
      try {
        expect(await c.connector.setBackups(send, made.providerServerId, c.backupPolicy)).toBe(true)
        expect(await c.connector.backups(send, made.providerServerId))
          .toMatchObject({ enabled: false, pending: true })
        await expect(c.connector.setBackups(send, made.providerServerId, c.backupPolicy)).rejects.toThrow(/pending|locked/)
      } finally { c.hold(false); c.settle() }
      expect(await c.connector.backups(send, made.providerServerId))
        .toMatchObject({ enabled: true, pending: false })
      expect(await c.connector.setBackups(send, made.providerServerId, null)).toBe(true)

      // On, then off, read back after each: the switch is what the vendor
      // then says, not what the call answered.
      // Off deletes the backups taken, at both vendors.
      expect(await c.connector.setBackups(send, made.providerServerId, c.backupPolicy)).toBe(true)
      const on = await c.connector.backups(send, made.providerServerId)
      expect(on).toMatchObject({ enabled: true, plan: 'daily', windowHours: 4, retentionDays: 7 })
      expect(on!.taken).toHaveLength(1)
      expect(await c.connector.setBackups(send, made.providerServerId, null)).toBe(true)
      expect(await c.connector.backups(send, made.providerServerId)).toMatchObject({ enabled: false, taken: [] })

      expect(await c.connector.destroy(send, made.providerServerId)).toBe(true)
      expect(await c.connector.machine(send, made.providerServerId)).toBeNull()
      expect(await c.connector.backups(send, made.providerServerId)).toBeNull()
      expect(await c.connector.setBackups(send, made.providerServerId, c.backupPolicy)).toBe(false)
      expect((await c.connector.marked(send, fleetMark()))
        .map((m: any) => m.providerServerId)).not.toContain(made.providerServerId)
    })
  }

  for (const c of clouds()) {
    test(`${c.kind}: a machine provisioned with backups on is running with them`, async () => {
      // DigitalOcean takes the policy in the create and Hetzner only on a
      // server that exists, so the poll that sees the machine up is where
      // both agree; at DigitalOcean it reads and sends nothing. The policy is
      // the connector's default, the one the provision form and fli send.
      const policy = c.connector.defaults.backups
      await c.reset()
      await registerAt(c.account(), c.address)
      const servers = env.as(owner).service('servers')
      const sys     = env.system as any

      const row = await servers.call('provision', null, {
        name: `kept-${c.kind}`, providerSecretId: c.account().id,
        region: c.region, size: c.size, image: c.image, backups: policy,
      }) as any
      expect((await sys.server.findFirst({ where: { id: row.id } })).backupPolicy)
        .toEqual(policy)

      await servers.call('provisionStep', row.id, { step: 'create', enrollToken: 'bcen_test' })
      const made = (await sys.server.findFirst({ where: { id: row.id } })).providerServerId
      expect(c.created[0].backups ?? false).toBe(c.kind === 'digitalocean')

      const send = sendVia(app, targetFor(c.kind, c.account().id))
      c.boot(String(made))
      const seen = await servers.call('provisionStep', row.id, { step: 'poll' }) as any
      expect(seen.status).toBe('installing')
      expect(await c.connector.backups(send, String(made)))
        .toMatchObject({ enabled: true, plan: 'daily', hour: policy.hour ?? expect.any(Number) })
      expect(seen.backupReading).toMatchObject({ enabled: true, plan: 'daily' })

      const events = await sys.serverEvent.findMany({ where: { serverId: row.id }, orderBy: { createdAt: 'asc' } })
      expect(events.find((e: any) => e.kind === 'provisionRequested').message).toMatch(/machine backups daily/)
      expect(events.find((e: any) => e.kind === 'backupsSet').message).toMatch(/^Machine backups set daily.* on the new machine$/)
    })
  }

  test('a refused start leaves the provision standing and says the next sync asks again', async () => {
    sink.reset()
    await registerAtSink(account)
    const servers = env.as(owner).service('servers')
    const sys     = env.system as any
    const row = await servers.call('provision', null, {
      name: 'kept-refused', providerSecretId: account.id, region: 'nyc3', size: 's-1vcpu-1gb',
      image: 'ubuntu-24-04-x64', backups: { plan: 'daily', hour: 20 },
    }) as any
    await servers.call('provisionStep', row.id, { step: 'create', enrollToken: 'bcen_test' })
    sink.boot(String((await sys.server.findFirst({ where: { id: row.id } })).providerServerId))

    sink.refuseScope('droplet:read')
    let seen: any
    try { seen = await servers.call('provisionStep', row.id, { step: 'poll' }) } finally { sink.refuseScope(null) }
    expect(seen.status).toBe('installing')
    expect(seen.backupPolicy).toEqual({ plan: 'daily', hour: 20 })
    const failed = await sys.serverEvent.findMany({ where: { serverId: row.id, kind: 'backupsRestoreFailed' } })
    expect(failed).toHaveLength(1)
    expect(failed[0].message).toMatch(/^DigitalOcean did not start machine backups daily at 20:00 UTC on the new machine; the next sync asks again: .*droplet:read/)
    expect(await sys.serverEvent.findMany({ where: { serverId: row.id, kind: 'backupsSet' } })).toHaveLength(0)
  })

  test('and the two are NOT the same vendor answering twice', async () => {
    // The control the whole describe needs. Every assertion above is satisfied
    // by two connectors pointed at one dialect, which is exactly what a
    // copy-pasted second vendor would be — so the differences have to be
    // asserted as differences, in the places the vocabulary deliberately keeps.
    const doCat = await digitalOcean.catalog(sendVia(app, await registerAtSink(account)))
    const hzCat = await hetzner.catalog(sendVia(app, await registerAtHz(hzAccount)))

    expect(doCat.sizes[0].currency).toBe('USD')
    expect(hzCat.sizes[0].currency).toBe('EUR')
    // Disjoint region names, disjoint size slugs: two real price lists.
    const doRegions = new Set(doCat.regions.map((r: any) => r.slug))
    expect(hzCat.regions.every((r: any) => !doRegions.has(r.slug))).toBe(true)
    // And the availability flag means something at one vendor and is a constant
    // at the other, which is a difference the boundary carries rather than hides.
    expect(doCat.regions.some((r: any) => !r.available)).toBe(true)
    expect(hzCat.regions.every((r: any) => r.available)).toBe(true)
  })
})

// ─── What a machine is told to route ─────────────────────────────────────

describe('the hostnames a release routes', () => {
  // FJS-D564: each name here becomes a Caddy route and a certificate request,
  // so the read is graded against the real schema: a deleted row, a redirect
  // and another app's name must not reach the machine.
  test('are the app\'s live, non-redirecting Domains, and nothing else', async () => {
    const { routedHosts } = await import('../src/domain/release/runtime.ts')
    const sys  = env.system as any
    const tag  = Math.random().toString(36).slice(2, 8)
    const proj = await sys.project.create({ data: { workspaceId: ws.id, name: 'P', slug: `p-${tag}` } })
    const e    = await sys.environment.create({ data: { workspaceId: ws.id, projectId: proj.id, name: 'E', slug: `e-${tag}` } })
    const mk   = (name: string) => sys.app.create({ data: { workspaceId: ws.id, environmentId: e.id, name, slug: `${name}-${tag}`,
      source: { kind: 'image', image: 'nginx:alpine' } } })
    const web = await mk('web'), api = await mk('api')
    const domain = (appId: string, hostname: string, extra = {}) =>
      sys.domain.create({ data: { workspaceId: ws.id, appId, hostname: `${hostname}-${tag}.test`, ...extra } })

    await domain(web.id, 'shop')
    await domain(web.id, 'store')
    await domain(web.id, 'www', { redirectTo: `https://shop-${tag}.test` })
    await domain(api.id, 'api')
    const gone = await domain(web.id, 'old')
    await sys.domain.delete({ where: { id: gone.id } })

    expect(await routedHosts(app.db, web.id)).toEqual([`shop-${tag}.test`, `store-${tag}.test`])
    // The redirect is sent beside them (FJS-1615), a bare hostname read as https.
    const { routedRedirects } = await import('../src/domain/release/runtime.ts')
    await domain(web.id, 'bare', { redirectTo: `shop-${tag}.test` })
    expect(await routedRedirects(app.db, web.id)).toEqual([
      { host: `bare-${tag}.test`, to: `https://shop-${tag}.test` },
      { host: `www-${tag}.test`,  to: `https://shop-${tag}.test` },
    ])
    expect(await routedRedirects(app.db, api.id)).toEqual([])
    expect(await routedHosts(app.db, api.id)).toEqual([`api-${tag}.test`])
  })
})
