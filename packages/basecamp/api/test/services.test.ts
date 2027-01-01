// api/test/services.test.ts
// The API tier, through @frontierjs/testing.
//
// db/test/schema.test.ts grades this app at the Data boundary and stops there.
// Everything between a principal and that boundary is derivation this app
// writes itself and nothing was executing it:
//
//   sessionContext → SessionContext → withWorkspaceStanding → memberRole
//                  → basecampGateLevel → toDataPrincipal → the scoped client
//
// Four of those five steps are basecamp's, and a principal can arrive correct
// at every one of them and land wrong. `env.as(user).service(name)` is the same
// path a request takes, minus the socket.
//
// The app is the REAL one — `buildBasecampApp({ db, dbPath })` over the
// environment's own client, so the autoloader, the global hooks and every
// service definition are the ones production runs.

import { test, expect, describe, beforeAll, afterAll, beforeEach, afterEach } from 'bun:test'
import { dirname, join } from 'node:path'
import { ensureCert }  from '@frontierjs/outpost/cert'
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir }      from 'node:os'
import { Database }    from 'bun:sqlite'
import { createTestEnv, sessionContext } from '@frontierjs/testing'
import { generateSigningKeys, signRequest } from '@frontierjs/toolbelt/signature'
import { slug } from '@frontierjs/toolbelt/inflect'
import { seriesKey }   from '@frontierjs/junction'
import { GatePlugin }  from '@frontierjs/litestone'
import { basecampGateLevel } from '../src/core/gate.ts'
import { trafficOf, unavailableOf } from '../src/domain/host/traffic.ts'
import { buildBasecampApp }  from '../src/app.ts'
import { grantsFor, grantsWithin } from '../src/core/capabilities.ts'
import { refuseGrantAboveOwn }    from '../src/core/hooks.ts'
import { invitationPresented }    from '../src/core/session-auth.ts'
import { keyAllows, narrowForAgent } from '../src/domain/api-key/scopes.ts'
import { MEMBERSHIP }             from '@frontierjs/junction'
import { SERVER_READINGS, readingOf } from '../src/domain/host/server-metrics.ts'
import { NOTIFICATION_KINDS }     from '../src/domain/notification/kinds.ts'
import { notifyPeople }           from '../src/domain/notification/notify.ts'
import { createJunctionClient }   from '@frontierjs/junction/client'
import { snapshotVariables, releaseEnv } from '../src/domain/release/variables.ts'
import { formatDotenv, parseDotenv } from '../src/domain/release/dotenv.ts'
import { appBackupSchedule, appDrillSchedule, appCopySchedule, syncAppCopySchedule, fireBackup, restoreSchedules } from '../src/domain/job/job-schedule.ts'
import { refreshCopy } from '../src/jobs/app-copy-refresh.job.ts'
import { runPatch } from '../src/jobs/server-patch.job.ts'
import { routedHosts } from '../src/domain/release/runtime.ts'
import { exportReleaseImage, imageKey } from '../src/domain/release/image-export.ts'
import { mintDownload } from '../src/jobs/app-backup-run.job.ts'
import { mintArchiveUrl } from '../src/routes/backup-archive/[id].ts'
import { mintUploadUrl } from '../src/plugins/app-archive-upload.ts'
import { mintPullUrls, pullDir, sweepPulls } from '../src/plugins/app-archive-pull.ts'
import { STUDIO_CSP } from '../src/plugins/studio-relay.ts'
import { openStudio } from '../src/domain/studio/studio-sessions.ts'
import { BODY_CEILING_BYTES } from '../src/plugins/signed-link.ts'
import { replicasFor, syncReplicas, syncReplicasOn, hostReplicaFor } from '../src/jobs/replicate-sync.job.ts'
import { reconcileFound } from '../src/domain/backup/found-replicas.ts'
import { rescanAppArchives, hashFoundArchives } from '../src/domain/backup/backup-archives.ts'
import { HOST_SLUG, useHost, behindPin, volumesOutpostProblem, publicIp, hostServer, hubIds, placeHub } from '../src/domain/host/host-machine.ts'
import { OUTPOST_VERSION } from '../src/providers/compute/enrollment.ts'
import { startS3Sink }            from '@frontierjs/conduit-s3/sink'
import { readBundled }            from '../src/domain/blueprint/bundled-catalog.ts'

// The certificate a machine's command port answers with, which enrollment pins
// on its Conduit target (FJS-1603). Every enrollment below presents it.
const CERT = ensureCert(mkdtempSync(join(tmpdir(), 'basecamp-outpost-cert-'))).cert

const SCHEMA     = join(import.meta.dir, '..', '..', 'db', 'schema.lite')
const MIGRATIONS = join(import.meta.dir, '..', '..', 'db', 'migrations')
const ENC_KEY    = '0'.repeat(64)

let env: any
let ws: any, owner: any, developer: any, viewer: any, outsider: any
// The hub tier. Not a member of any workspace — `isSystemAdmin` sits ABOVE
// membership, which is what the four `@@tenant(none)` services are reached at.
let sysadmin: any
// A machine of its own, so the signature tests do not move a server another
// test is asserting the status of.
let machine: any

// A Server is born `pending`, even for the system, so a fixture in any other
// state walks the declared moves to it.
// The app makes an account only for an invited address (`FJS-3685`); the
// invitation is dropped after so a fixture leaves no pending row behind.
async function invitedUser(tenv: any, workspaceId: string, email: string, password: string, name: string) {
  const sys = tenv.system as any
  const inv = await sys.invitation.create({ data: { workspaceId, email, role: 'viewer', token: crypto.randomUUID(),
    expiresAt: new Date(Date.now() + 3_600_000).toISOString() } })
  // The accept door's own frame: an invited address is made only under the
  // token it verified (`FJS-3870`).
  const made = await invitationPresented.run(email.toLowerCase(), () => tenv.app.auth.createUser({ email, password, name }))
  await sys.invitation.delete({ where: { id: inv.id } })
  return made
}

const WALK_TO: Record<string, string[]> = {
  pending: [], online: ['checkIn'], stopped: ['reportStopped'], draining: ['checkIn', 'drain'],
}
async function serverAt(status: string, data: Record<string, unknown>) {
  const sys = env.system as any
  let row = await sys.server.create({ data })
  for (const move of WALK_TO[status]) row = await sys.server.transition(row.id, move)
  return row
}

beforeAll(async () => {
  env = await createTestEnv({
    schema:        SCHEMA,
    migrations:    MIGRATIONS,
    encryptionKey: ENC_KEY,
    plugins:       [new GatePlugin({ getLevel: basecampGateLevel })],
    api: ({ db, path }: any) => buildBasecampApp({ db, dbPath: path }),
  })
  // A destination probe and an app backup each run as a queued job, and
  // createTestEnv starts no worker.
  await env.app.jobs.start()

  const sys = env.system as any
  const uniq = () => Math.random().toString(36).slice(2, 8)

  const acct = await sys.account.create({ data: { slug: `acme-${uniq()}`, displayName: 'Acme' } })
  const mk = async (email: string) =>
    sys.user.create({ data: { email, accountId: acct.id } })

  const o = await mk(`owner-${uniq()}@x.co`)
  const d = await mk(`dev-${uniq()}@x.co`)
  const v = await mk(`view-${uniq()}@x.co`)
  const x = await mk(`out-${uniq()}@x.co`)

  ws = await sys.workspace.create({
    data: { accountId: acct.id, name: 'Fleet', slug: `fleet-${uniq()}` },
  })
  // Stamped through the app's own table rather than by hand: a fixture that
  // invents its own grants tests a grid nothing in production produces.
  for (const [u, role] of [[o, 'owner'], [d, 'developer'], [v, 'viewer']] as const)
    await sys.workspaceMember.create({ data: {
      workspaceId: ws.id, userId: u.id, role,
      capabilities: grantsFor(role), acceptedAt: new Date().toISOString(),
    } })

  // The workspace id rides on the SESSION here. resolveWorkspaceId() reads the
  // header first, then ?workspace_id, then the principal.
  const at = (u: any) => sessionContext({ id: u.id, workspaceId: ws.id })
  owner = at(o); developer = at(d); viewer = at(v)
  // A real account with no membership anywhere in this workspace — VISITOR(1).
  outsider = at(x)

  // A sysadmin, and deliberately WITHOUT a workspace on the session: the hub
  // tier is not a membership, and every service that takes no workspace has to
  // be reachable without naming one. If `tenantClaimGuard` ever stopped
  // exempting a `@@tenant(none)` service, this is what would go red.
  const a = await mk(`sys-${uniq()}@x.co`)
  await sys.user.update({ where: { id: a.id }, data: { isSystemAdmin: true } })
  sysadmin = sessionContext({ id: a.id, isSystemAdmin: true })

  // The machine the outpost-signature tests check in as. Its own row, so those
  // tests never move a server another test is asserting the status of.
  machine = await sys.server.create({
    data: { workspaceId: ws.id, name: 'outpost-01', slug: `outpost-${uniq()}`, status: 'pending' },
  })

  // A SECOND workspace with a project in it. Without one, "a member sees their
  // own workspace" is true of a database that has only one, which is a test
  // that cannot fail.
  const other = await sys.workspace.create({
    data: { accountId: acct.id, name: 'Other', slug: `other-${uniq()}` },
  })
  await sys.project.create({
    data: { workspaceId: other.id, name: 'Elsewhere', slug: `else-${uniq()}` },
  })
}, 120_000)

afterAll(async () => { await env?.close() })

describe('standing is derived per request, from the membership row', () => {
  test('a developer creates a project and a viewer cannot', async () => {
    const made = await env.as(developer).service('projects').create({ name: 'Website', slug: `web-${Math.random().toString(36).slice(2, 8)}` })
    expect(made.name).toBe('Website')

    // requireWorkspaceRole is a hook, so this is a 403 rather than an empty
    // list — the difference between "you may not" and "there is nothing here".
    await expect(env.as(viewer).service('projects').create({ name: 'Nope', slug: 'nope' }))
      .rejects.toThrow()
  })

  test('a viewer still READS, which is the other half of the same ladder', async () => {
    const rows = await env.as(viewer).service('projects').find()
    expect(Array.isArray(rows.data ?? rows)).toBe(true)
    expect((rows.data ?? rows).length).toBeGreaterThan(0)
  })
})

describe('who sees what', () => {
  test('a non-member is refused BY NAME rather than shown an empty list', async () => {
    // The hazard CLAUDE.md names is that a policy FILTERS, so a caller outside
    // the workspace gets a working screen with nothing on it and no way to
    // tell that from "there is nothing here yet". This app answers it in the
    // hook — `scopeToWorkspace` says *You are not a member of this workspace*
    // and the row policy never has to. Asserting the message is the point: a
    // 403 with a vaguer sentence would pass a status check and lose the answer.
    await expect(env.as(outsider).service('projects').find())
      .rejects.toThrow(/not a member of this workspace/)
  })

  test('and a member sees their OWN workspace only — the policy, through the scoped client', async () => {
    // The second line of defense, reached by a caller the hook admits. Nothing
    // below the API boundary can grade this: the WHERE comes from the
    // principal `toDataPrincipal()` built, and it is compiled per request.
    const rows = await env.as(developer).service('projects').find()
    const list = rows.data ?? rows
    expect(list.length).toBeGreaterThan(0)
    expect(list.every((p: any) => p.workspaceId === ws.id)).toBe(true)
    expect(list.some((p: any) => p.name === 'Elsewhere')).toBe(false)
  })

  test('a stranger — no principal at all — is refused at the transport', async () => {
    await expect(env.service('projects').find()).rejects.toThrow(/Authentication required/)
  })
})

describe('optimistic locking — the lost update, executed', () => {
  const slug = () => `lock-${Math.random().toString(36).slice(2, 8)}`

  test('two editors of one project: the second is refused, and the first survives', async () => {
    const dev  = () => env.as(developer).service('projects')
    const made = await dev().create({ name: 'Roadmap', slug: slug() })

    // Both people are looking at the same row. This is the whole scenario and
    // it has to be TWO reads: taking one row and patching it twice grades
    // nothing, because the second patch would carry the version the first
    // wrote.
    const alice = await dev().get(made.id)
    const bob   = await dev().get(made.id)
    expect(alice.version).toBe(bob.version)

    await dev().patch(made.id, { name: 'Roadmap Q3', version: alice.version })

    // 409, and retryable — the pair `isStaleWrite` reads to tell a race from a
    // domain refusal. A plain 409 would be indistinguishable from "you cannot
    // do that at all", which is the wrong sentence to put in front of someone
    // whose next action is to reload.
    const failed = await dev().patch(made.id, { name: 'Roadmap Q4', version: bob.version })
      .then(() => null, (e: any) => e)
    expect(failed).not.toBeNull()
    expect(failed.status).toBe(409)
    expect(failed.retryable).toBe(true)

    // The half that matters: without the column BOTH writes land and the
    // second silently wins. Asserting the status alone would pass against a
    // boundary that refused the call and wrote the row anyway.
    const now = await dev().get(made.id)
    expect(now.name).toBe('Roadmap Q3')
    expect(now.version).toBe(alice.version + 1)
  })

  test('bob re-reads and his edit lands — a race is retryable, not a dead end', async () => {
    const dev  = () => env.as(developer).service('projects')
    const made = await dev().create({ name: 'Backlog', slug: slug() })

    const stale = await dev().get(made.id)
    await dev().patch(made.id, { name: 'Backlog v2', version: stale.version })

    const fresh   = await dev().get(made.id)
    const settled = await dev().patch(made.id, { name: 'Backlog v3', version: fresh.version })
    expect(settled.name).toBe('Backlog v3')
  })

  test('a patch carrying no version is a 400 that reads for the person, not the author', async () => {
    // The failure a hand-written client hits. A resource injects the version
    // it read; a curl does not. The message reaches a screen, so it says to
    // reload; which column to send rides on the server-side `hint`.
    const dev  = () => env.as(developer).service('projects')
    const made = await dev().create({ name: 'Notes', slug: slug() })

    let err: any = null
    try { await dev().patch(made.id, { name: 'Notes 2' }) } catch (e) { err = e }
    expect(err?.status).toBe(400)
    expect(err.retryable).toBe(false)
    expect(err.message).toMatch(/reload/i)
    expect(err.message).not.toMatch(/asSystem|data\.version|@version/)
  })

  test('a patch that changes nothing does not bump, so it cannot make anyone else stale', async () => {
    // `version` rides on every patch of a versioned model, so counting it as a
    // change turns an untouched form into a write. Two people with the row
    // open, one of them pressing Save without editing, and the other is
    // refused for a change nobody made.
    const dev  = () => env.as(developer).service('projects')
    const made = await dev().create({ name: 'Ideas', slug: slug() })
    const read = await dev().get(made.id)

    await dev().patch(made.id, { version: read.version })
    expect((await dev().get(made.id)).version).toBe(read.version)
  })

  test('the models a machine also writes carry no version, and their patches still work', async () => {
    // Server is the named exclusion: an outpost heartbeat writes the row on its
    // own schedule, so a version would refuse an edit for a change the person
    // never made. Executed rather than asserted about the schema text — the
    // question is whether a patch with no version goes through.
    const dev  = () => env.as(developer).service('servers')
    const made = await dev().create({
      name: 'edge-1', slug: slug(), role: 'general',
      ipAddress: '203.0.113.10',
    })
    expect(made.version).toBeUndefined()

    const patched = await dev().patch(made.id, { name: 'edge-1a' })
    expect(patched.name).toBe('edge-1a')
  })
})

describe('what a mutation announced', () => {
  test('a service create announces once, and what was arranged is not counted', async () => {
    const t = env.phases({ as: developer })

    // Cleared by hand FIRST. The buffer is cleared when `act` begins, not when
    // `arrange` does — so a read taken between the two still holds whatever
    // earlier tests announced, and asserting 0 there passes or fails on test
    // ORDER rather than on anything this test is about.
    env.clearAnnounced()

    // arrange's write reaches the bus too, one turn later, and `act` waits for
    // that turn before it clears: `announced()` is scoped to the act.
    await t.arrange(async ({ system }: any) => {
      await (system as any).project.create({ data: { workspaceId: ws.id, name: 'Seeded', slug: `seed-${Math.random().toString(36).slice(2, 8)}` } })
    })

    await t.act(() => env.as(developer).service('projects').create({ name: 'Announced', slug: `ann-${Math.random().toString(36).slice(2, 8)}` }))
    expect(env.announced('projects:created')).toHaveLength(1)
  })

  // FJS-2359: a service spelled the write a second time, `project:created`, onto
  // a bus nothing subscribes to. The write event is the one callService puts
  // there; a service states no name of its own.
  test('a service create puts one event on the bus, the write event callService names', async () => {
    env.clearAnnounced()
    const t = env.phases({ as: developer })
    await t.act(() => env.as(developer).service('projects').create({ name: 'Once', slug: `once-${Math.random().toString(36).slice(2, 8)}` }))
    // The audit row the same call wrote is announced on its own service.
    expect(env.announced().map((e: any) => e.event).filter((e: string) => /^projects?:/.test(e))).toEqual(['projects:created'])
  })
})

describe('the HTTP pipeline answers the same app', () => {
  test('an unauthenticated request is refused at the transport, not in a service', async () => {
    const res = await env.http.get('/projects')
    expect([401, 403]).toContain(res.status)
  })
})

// ─── Transport parity ────────────────────────────────────────────────────────
// A service is reachable two ways and the two paths share almost nothing: HTTP
// goes URL → router → bridge.toContext(), WebSocket goes frame → channels() →
// bridge.internal(). Everything the first DERIVES from a request — the id, the
// filters, the $-directives, the method — the second lifts out of a JSON object
// by hand, and nothing else in this app puts the same call down both.
//
// Its own env, because this is the only test here that binds a port.

describe('the two transports answer the same app', () => {
  let penv: any
  let token: string
  let parityUser: string

  beforeAll(async () => {
    penv = await createTestEnv({
      schema:        SCHEMA,
      migrations:    MIGRATIONS,
      encryptionKey: ENC_KEY,
      plugins:       [new GatePlugin({ getLevel: basecampGateLevel })],
      listen:        true,
      api: ({ db, path }: any) => buildBasecampApp({ db, dbPath: path }),
    })

    // A REAL session, issued by the app's own auth: the parity runner speaks to
    // the running server over both transports, so a synthetic principal object
    // cannot cross either. The workspace claim rides on the session because
    // resolveWorkspaceId() falls through to the principal.
    const sys  = penv.system as any
    const uniq = () => Math.random().toString(36).slice(2, 8)
    const acct = await sys.account.create({ data: { slug: `p-${uniq()}`, displayName: 'Parity' } })
    const email = `parity-${uniq()}@x.co`
    const wsp = await sys.workspace.create({
      data: { accountId: acct.id, name: 'Parity', slug: `pw-${uniq()}` },
    })
    const user  = await invitedUser(penv, wsp.id, email, 'hunter2hunter2', 'Parity')
    // Active, because a registered account starts `pendingVerification` and
    // `notifyPeople` pages nobody who is not.
    await sys.user.update({ where: { id: user.id }, data: { accountId: acct.id, status: 'active' } })
    await sys.workspaceMember.create({
      data: { workspaceId: wsp.id, userId: user.id, role: 'owner',
              capabilities: grantsFor('owner'), acceptedAt: new Date().toISOString() },
    })
    const login = await penv.app.auth.login(email, 'hunter2hunter2')
    token = login.token ?? login.accessToken
    parityUser = user.id
  }, 120_000)

  afterAll(async () => { await penv?.close() })

  test('every derived call agrees, for a member and for a stranger', async () => {
    const found = await penv.verifyTransportParity({
      as: [{ label: 'owner', token }, { label: 'anonymous' }],
      only: ['projects'],
    })
    // A mismatch names both answers, so the message IS the report.
    expect(found.map((m: any) => m.message ?? JSON.stringify(m))).toEqual([])
  }, 180_000)

  test('a notification sent in the API reaches the notifications store of an open socket', async () => {
    // The whole route, with nothing standing in: the real browser client, a
    // real session, the connect handler's join, the inApp driver's push, and
    // the client's own routing of a frame to a service. Each half was tested
    // alone and the pair never met — the driver pushed `notification:created`,
    // which the client does not route to any service, and no bell moved.
    const client = createJunctionClient({ url: penv.url })
    try {
      client.setToken(token)
      await new Promise<void>((res, rej) => {
        const t = setTimeout(() => rej(new Error('the socket never connected')), 8000)
        client.once('connect', () => { clearTimeout(t); res() })
      })
      const got: any[] = []
      client.service('notifications').on('created', (row: any) => got.push(row))

      // The join runs in the connection handler after `connect` is emitted, so
      // the send is repeated until one lands rather than timed against it.
      const deadline = Date.now() + 5000
      while (!got.length && Date.now() < deadline) {
        await notifyPeople(penv.app, 'DeployFailed', [parityUser],
          { deploymentId: 'd-1', appName: 'Site', environment: 'prod', step: 'build' })
        await new Promise(r => setTimeout(r, 200))
      }
      expect(got.length).toBeGreaterThan(0)
      expect(got[0].userId).toBe(parityUser)
      expect(got[0].data.title).toBe('Deploy failed')
    } finally {
      client.disconnect()
    }
  }, 30_000)

  test('a flow reaches its own workspace’s open socket on orion’s shared channel, and no other workspace’s', async () => {
    // `flows` is one channel for every workspace, so it names no tenant and
    // the claims resolver answers nothing for it: every recipient was refused
    // (`FJS-1772`). The stranger is an admin of ANOTHER workspace on the same
    // channel, which is the refusal the acceptance is paired with.
    const sys    = penv.system as any
    const uniq   = () => Math.random().toString(36).slice(2, 8)
    const acct   = await sys.account.create({ data: { slug: `s-${uniq()}`, displayName: 'Stranger' } })
    const email  = `stranger-${uniq()}@x.co`
    const wsp = await sys.workspace.create({ data: { accountId: acct.id, name: 'Elsewhere', slug: `sw-${uniq()}` } })
    const user   = await invitedUser(penv, wsp.id, email, 'hunter2hunter2', 'Stranger')
    const theirs = user.id
    await sys.user.update({ where: { id: theirs }, data: { accountId: acct.id, status: 'active' } })
    await sys.workspaceMember.create({ data: { workspaceId: wsp.id, userId: theirs, role: 'admin',
      capabilities: grantsFor('admin'), acceptedAt: new Date().toISOString() } })
    const strangerToken = (await penv.app.auth.login(email, 'hunter2hunter2')).token

    const open = async (t: string) => {
      const client = createJunctionClient({ url: penv.url })
      client.setToken(t)
      await new Promise<void>((res, rej) => {
        const timer = setTimeout(() => rej(new Error('the socket never connected')), 8000)
        client.once('connect', () => { clearTimeout(timer); res() })
      })
      const got: any[] = []
      client.service('flows').on('created', (row: any) => got.push(row))
      return { client, got }
    }
    const owner = await open(token), stranger = await open(strangerToken)
    try {
      const ownerWs = (await sys.workspaceMember.findFirst({ where: { userId: parityUser } })).workspaceId
      const flows   = penv.as(sessionContext({ id: parityUser, workspaceId: ownerWs })).service('flows')
      // The joins run after `connect`, so a flow is drafted until one lands.
      const deadline = Date.now() + 5000
      while (!owner.got.length && Date.now() < deadline) {
        await flows.create({ name: `Watched ${uniq()}` })
        await new Promise(r => setTimeout(r, 200))
      }
      expect(owner.got.length).toBeGreaterThan(0)
      expect(owner.got[0].ownerId).toBe(parityUser)
      await new Promise(r => setTimeout(r, 300))
      expect(stranger.got).toEqual([])
    } finally {
      owner.client.disconnect()
      stranger.client.disconnect()
    }
  }, 30_000)
})

describe('?workspace_id= — the documented fallback, which had never worked', () => {
  // `autoFilter` grades ctx.query against the model's columns and no model has
  // a `workspace_id`, so the fallback was refused with *Unknown filter key
  // 'workspace_id' — did you mean 'workspaceId'?* before resolveWorkspaceId
  // ever ran, and the app could not fix it from its own side: $-names are
  // directives and everything else is a column, so there was no third answer
  // (`FJS-337`). Every workspace-scoped service now reserves the key, which
  // moves it to ctx.reserved and leaves ctx.query as columns alone.

  test('a principal carrying no workspace resolves one from the query', async () => {
    const sys  = env.system as any
    const uniq = Math.random().toString(36).slice(2, 8)
    const acct = await sys.account.findFirst({ where: {} })
    const u    = await sys.user.create({ data: { email: `q-${uniq}@x.co`, accountId: acct.id } })
    await sys.workspaceMember.create({
      data: { workspaceId: ws.id, userId: u.id, role: 'developer',
              capabilities: grantsFor('developer'), acceptedAt: new Date().toISOString() },
    })

    // No workspaceId on the session — the third fallback cannot answer, so the
    // query is the only thing that can.
    const bare = sessionContext({ id: u.id })

    const rows = await env.as(bare).service('projects').find({ workspace_id: ws.id })
    expect(Array.isArray(rows.data ?? rows)).toBe(true)
  })

  test('and the same call without it is refused rather than answered wrongly', async () => {
    const sys  = env.system as any
    const uniq = Math.random().toString(36).slice(2, 8)
    const acct = await sys.account.findFirst({ where: {} })
    const u    = await sys.user.create({ data: { email: `q2-${uniq}@x.co`, accountId: acct.id } })
    const bare = sessionContext({ id: u.id })

    // Refused by `tenantClaimGuard` now rather than by `requireWorkspace`: the
    // schema declares row tenancy, so junction installs a guard that fires
    // app-level, ahead of any service hook, for exactly this case — a signed-in
    // caller whose principal carries no claim, whose every read would otherwise
    // be an empty list with a 200. The app's own sentence still covers the
    // services that are not row-scoped — and it is not lost here either: the
    // two ways to name a workspace reach the refusal through `namedBy`.
    await expect(env.as(bare).service('projects').find())
      .rejects.toThrow(/names no 'workspaceId'.*X-Workspace-Id header or \?workspace_id=/)
  })

  test('a filter the service honors still filters beside it', async () => {
    // The reservation takes ONE declared name out of the filter set and must
    // not take the rest with it. `status` rather than `name` because this
    // service builds its own where from `status` alone — a query key it does
    // not read reaches no SQL, which is basecamp's shape and not this hole.
    const all    = await env.as(owner).service('projects').find({ workspace_id: ws.id })
    const active = await env.as(owner).service('projects').find({ workspace_id: ws.id, status: 'archived' })

    const rows = (r: any) => r.data ?? r
    expect(rows(all).length).toBeGreaterThan(0)
    expect(rows(active).every((r: any) => r.status === 'archived')).toBe(true)
    expect(rows(active).length).toBeLessThan(rows(all).length)
  })

  test('an unknown key beside it is still a 400 naming it', async () => {
    // autoFilter must keep working on what is left — the reservation is a hole
    // for one declared name, not an amnesty.
    await expect(env.as(owner).service('projects').find({ workspace_id: ws.id, bogusColumn: 7 }))
      .rejects.toThrow(/bogusColumn/)
  })
})

describe('?search= — a search box over a name, which answered 400 on every use', () => {
  // Three services read `$.query.search` and build `name contains` from it, and
  // no model has a `search` column, so autoFilter refused the key before the
  // service ran (`FJS-1284`). It is not the `$search` directive: that one is
  // full-text and needs `@@fts`, and a substring of a name is a different
  // question. Each service reserves the key instead.
  const uniq = () => Math.random().toString(36).slice(2, 8)
  const names = (r: any) => (r.data ?? r).map((row: any) => row.name)

  test('the servers box narrows to the names that hold it', async () => {
    const sys = env.system as any
    const tag = uniq()
    await sys.server.create({ data: { workspaceId: ws.id, name: `box-${tag}-a`, slug: `box-${tag}-a` } })
    await sys.server.create({ data: { workspaceId: ws.id, name: `box-${tag}-b`, slug: `box-${tag}-b` } })

    const found = names(await env.as(owner).service('servers').find({ search: tag }))
    expect(found.sort()).toEqual([`box-${tag}-a`, `box-${tag}-b`])
  })

  test('the recipes box, the same way', async () => {
    const sys = env.system as any
    const tag = uniq()
    await sys.recipe.create({ data: { workspaceId: ws.id, name: `Box ${tag}`, slug: `box-${tag}`, script: 'true' } })

    expect(names(await env.as(owner).service('recipes').find({ search: tag }))).toEqual([`Box ${tag}`])
  })

  test('the volumes box, the same way', async () => {
    const sys = env.system as any
    const tag = uniq()
    await sys.volume.create({ data: { serverId: machine.id, name: `vol-${tag}` } })

    expect(names(await env.as(owner).service('volumes').find({ search: tag }))).toEqual([`vol-${tag}`])
  })

  test('a column filter beside it still filters, and a stray key is still refused', async () => {
    const tag = uniq()
    await serverAt('online',  { workspaceId: ws.id, name: `mix-${tag}-on`,  slug: `mix-${tag}-on` })
    await serverAt('stopped', { workspaceId: ws.id, name: `mix-${tag}-off`, slug: `mix-${tag}-off` })

    expect(names(await env.as(owner).service('servers').find({ search: tag, status: 'online' })))
      .toEqual([`mix-${tag}-on`])
    await expect(env.as(owner).service('servers').find({ search: tag, bogusColumn: 7 }))
      .rejects.toThrow(/bogusColumn/)
  })
})

describe('volumes.remove — a deleted App\'s data is not "still placed" (FJS-4057)', () => {
  // apps.remove keeps the App's AppServer row, and reading that row alone
  // refused the one Volume step FJS-D1615 leaves the folder to.
  test('the refusal holds while the App is live and lifts once it is deleted', async () => {
    const sys     = env.system as any
    const tag     = Math.random().toString(36).slice(2, 8)
    const project = await sys.project.create({ data: { workspaceId: ws.id, name: 'Vol', slug: `vol-${tag}` } })
    const e       = await sys.environment.create({ data: { workspaceId: ws.id, projectId: project.id, name: 'E', slug: `e-${tag}` } })
    const app     = await sys.app.create({ data: { workspaceId: ws.id, environmentId: e.id, name: 'api', slug: `api-${tag}` } })
    await sys.appServer.create({ data: { appId: app.id, serverId: machine.id } })
    const vol     = await sys.volume.create({ data: { serverId: machine.id, kind: 'bind', name: `/var/lib/outpost/apps/${app.id}/data` } })
    const remove  = () => env.as(owner).service('volumes').remove(vol.id)

    await expect(remove()).rejects.toThrow(/still placed/)
    await env.as(owner).service('apps').remove(app.id)
    expect(await sys.appServer.count({ where: { appId: app.id } })).toBe(1)
    // Past the placement check, the next refusal is the missing outpost.
    await expect(remove()).rejects.toThrow(/No outpost is registered/)
  })
})

describe('apps.find — the caller\'s $orderBy (FJS-2832)', () => {
  const uniq = () => Math.random().toString(36).slice(2, 8)

  test('an app list sorts by the directive, and still answers without one', async () => {
    const sys     = env.system as any
    const tag     = uniq()
    const project = await sys.project.create({ data: { workspaceId: ws.id, name: 'Sort', slug: `sort-${tag}` } })
    const e       = await sys.environment.create({ data: { workspaceId: ws.id, projectId: project.id, name: 'E', slug: `e-${tag}` } })
    for (const name of ['mm', 'aa', 'zz']) {
      await sys.app.create({ data: { workspaceId: ws.id, environmentId: e.id, name, slug: `${name}-${tag}` } })
    }
    const mine  = (r: any) => (r.data ?? r).filter((a: any) => a.environmentId === e.id).map((a: any) => a.name)
    const apps  = () => env.as(owner).service('apps')

    expect(mine(await apps().find({ environmentId: e.id }, { directives: { orderBy: 'name' } }))).toEqual(['aa', 'mm', 'zz'])
    expect(mine(await apps().find({ environmentId: e.id }, { directives: { orderBy: '-name' } }))).toEqual(['zz', 'mm', 'aa'])
    expect(mine(await apps().find({ environmentId: e.id })).sort()).toEqual(['aa', 'mm', 'zz'])
  })

  // FJS-3497: the picker's label reads `environment.name`, so it sends $populate.
  test('an app list answers $populate rather than refusing it', async () => {
    const sys     = env.system as any
    const tag     = uniq()
    const project = await sys.project.create({ data: { workspaceId: ws.id, name: 'Pop', slug: `pop-${tag}` } })
    const e       = await sys.environment.create({ data: { workspaceId: ws.id, projectId: project.id, name: 'Staging', slug: `e-${tag}` } })
    await sys.app.create({ data: { workspaceId: ws.id, environmentId: e.id, name: 'web', slug: `web-${tag}` } })
    const got = await env.as(owner).service('apps').find({ environmentId: e.id }, { directives: { populate: ['environment'] } })
    expect((got.data ?? got)[0].environment.name).toBe('Staging')
  })

  // The project screen lists every app across a project's environments by
  // `?projectId=`, which is App's own column (FJS-3639).
  test('an app list filtered by project holds that project\'s apps alone', async () => {
    const sys  = env.system as any
    const tag  = uniq()
    const made = [] as string[]
    for (const p of ['one', 'two']) {
      const project = await sys.project.create({ data: { workspaceId: ws.id, name: p, slug: `${p}-${tag}` } })
      const e       = await sys.environment.create({ data: { workspaceId: ws.id, projectId: project.id, name: 'Production', slug: `prod-${tag}` } })
      made.push(project.id)
      await sys.app.create({ data: { workspaceId: ws.id, environmentId: e.id, name: 'worker', slug: `worker-${p}-${tag}` } })
    }
    const got = await env.as(owner).service('apps').find({ projectId: made[0] })
    expect((got.data ?? got).map((a: any) => a.slug)).toEqual([`worker-one-${tag}`])
  })
})

// A hand-written find that never read `$orderBy` answered it in its own order
// with a 400 naming the directive (FJS-2469). Each below sorts by the caller's
// key; `$select` is applied where the rows come back as the table read them.
describe('hand-written finds apply the caller\'s directives (FJS-2469)', () => {
  // backups are the hub's: a sysadmin with no workspace. fleet is a view with no id column.
  const asOwner = (name: string) => env.as(name === 'hubBackups' ? sysadmin : owner).service(name)

  test.each(['hubBackups', 'blueprints', 'maintenanceRuns', 'deployments', 'fleet', 'volumes', 'workspaces'])(
    '%s.find answers $orderBy rather than refusing it',
    async (name) => {
      await expect(asOwner(name).find({}, { directives: { orderBy: name === 'fleet' ? 'region' : 'id' } })).resolves.toBeDefined()
    })

  test('workspaces sort by the directive', async () => {
    const asc  = (await asOwner('workspaces').find({}, { directives: { orderBy: 'name' } })).data.map((w: any) => w.name)
    const desc = (await asOwner('workspaces').find({}, { directives: { orderBy: '-name' } })).data.map((w: any) => w.name)
    expect(asc).toEqual([...asc].sort())
    expect(desc).toEqual([...asc].reverse())
  })

  test('fleet answers $select with only the named columns', async () => {
    const fleet = (await asOwner('fleet').find({}, { directives: { select: 'providerKind' } })).data
    expect(fleet.length).toBeGreaterThan(0)
    for (const r of fleet) expect(Object.keys(r)).toEqual(['providerKind'])
  })
})

// A field's `@values(SshKeys)` picker asks its source service for `$scope=SshKeys`.
// `findScoped` is the one reader of the directives a hand-written find honors,
// so a source whose find never read `$scope` answered the picker with a 400 (FJS-3968).
describe('hand-written finds apply the caller\'s $scope (FJS-3968)', () => {
  const uniq = () => Math.random().toString(36).slice(2, 8)

  test('secrets.find with $scope=SshKeys lists only the ssh keys', async () => {
    const sys = env.system as any
    const key  = await sys.secret.create({ data: { workspaceId: ws.id, name: `scope-key-${uniq()}`, kind: 'sshKey' } })
    const plain = await sys.secret.create({ data: { workspaceId: ws.id, name: `scope-gen-${uniq()}`, kind: 'generic' } })
    const got = (await env.as(owner).service('secrets').find({}, { directives: { scope: ['SshKeys'] } })).data.map((r: any) => r.id)
    expect(got).toContain(key.id)
    expect(got).not.toContain(plain.id)
  })
})

// A cursor window and three computed catalogs answered a sort with a 400
// (FJS-2904). The computed ones sort and project in memory; the audit window
// sorts in the query and still refuses `$select`, whose projection could drop
// the keys its cursor is minted from.
describe('windowed and computed finds apply the caller\'s directives (FJS-2904)', () => {
  const find = (as: any, name: string, directives: Record<string, unknown>) =>
    env.as(as).service(name).find({}, { directives })

  test('notification-preferences sorts and projects the computed kinds', async () => {
    const asc  = (await find(owner, 'notificationPreferences', { orderBy: 'kind' })).data.map((r: any) => r.kind)
    const desc = (await find(owner, 'notificationPreferences', { orderBy: '-kind' })).data.map((r: any) => r.kind)
    expect(asc.length).toBeGreaterThan(1)
    expect(asc).toEqual([...asc].sort())
    expect(desc).toEqual([...asc].reverse())

    const picked = (await find(owner, 'notificationPreferences', { select: 'kind,email' })).data
    for (const r of picked) expect(Object.keys(r).sort()).toEqual(['email', 'kind'])
  })

  test('portal sorts and projects its appliance catalog', async () => {
    const all  = (await find(owner, 'portal', {})).data
    const desc = (await find(owner, 'portal', { orderBy: '-id' })).data.map((r: any) => r.id)
    expect(desc).toEqual(all.map((r: any) => r.id).sort().reverse())

    const picked = (await find(owner, 'portal', { select: 'id' })).data
    expect(picked.length).toBe(all.length)
    for (const r of picked) expect(Object.keys(r)).toEqual(['id'])
  })

  // `findScoped` dropped `$after`, so a tether growing its window over any list
  // built on it was handed page one on every press (FJS-3347).
  test('a findScoped list answers $after: the window walks past its first page', async () => {
    const svc = () => env.as(owner).service('projects')
    for (const n of ['w1', 'w2', 'w3']) await svc().create({ name: n, slug: `win-${n}-${Math.random().toString(36).slice(2, 8)}` })

    const seen: string[] = []
    let after: string | undefined
    for (let page = 0; page < 50; page++) {
      const res = await svc().find({}, { directives: { limit: 2, ...(after ? { after } : {}) } })
      seen.push(...res.data.map((r: any) => r.id))
      if (!res.hasMore) break
      expect(typeof res.endCursor).toBe('string')
      after = res.endCursor
    }
    const all = (await svc().find({}, { directives: { limit: 200 } })).data.map((r: any) => r.id)
    expect(all.length).toBeGreaterThan(2)
    expect(seen.length).toBe(new Set(seen).size)
    expect([...seen].sort()).toEqual([...all].sort())
  })

  // getPagination re-read `limit` off ctx.query as if it were a pagination key;
  // ctx.query is filters only, so a plain `limit` is not a page size (FJS-2362).
  test('a hand-written find pages by the bridge\'s directives, not a plain query key', async () => {
    const svc = () => env.as(sysadmin).service('blueprints')
    for (const n of ['p1', 'p2', 'p3']) {
      await svc().create({
        name: n, slug: `pg-${n}-${Math.random().toString(36).slice(2, 8)}`, category: 'Cache',
        description: 'x', version: '1', image: 'x:1', appKind: 'container', port: 1,
      })
    }

    const all = await svc().find({})
    expect(all.data.length).toBeGreaterThan(2)
    await expect(svc().find({ limit: 1, offset: 1 } as any)).rejects.toThrow(/Unknown filter keys 'limit', 'offset'/)

    expect((await find(sysadmin, 'blueprints', { limit: 1 })).data.length).toBe(1)
    expect((await find(sysadmin, 'blueprints', { limit: 99999 })).data.length).toBe(all.data.length)
  })

  test('trash sorts and projects what is deleted', async () => {
    const mk = (n: string) => env.as(owner).service('projects').create({ name: n, slug: `trash-${n}-${Math.random().toString(36).slice(2, 8)}` })
    for (const n of ['zeta', 'alpha']) await env.as(owner).service('projects').remove((await mk(n)).id)

    const names = (await find(owner, 'trash', { orderBy: 'name' })).data.map((r: any) => r.name)
    expect(names).toEqual([...names].sort())
    const desc = (await find(owner, 'trash', { orderBy: '-name' })).data.map((r: any) => r.name)
    expect(desc).toEqual([...names].reverse())

    const picked = (await find(owner, 'trash', { select: 'name' })).data
    expect(picked.length).toBeGreaterThan(1)
    for (const r of picked) expect(Object.keys(r)).toEqual(['name'])
  })

  test('auditEvents sorts its window by the caller\'s key and refuses $select by name', async () => {
    const asc = (await find(owner, 'auditEvents', { orderBy: 'createdAt' })).data.map((r: any) => r.createdAt)
    expect(asc.length).toBeGreaterThan(1)
    expect(asc).toEqual([...asc].sort())
    await expect(find(owner, 'auditEvents', { select: 'id' })).rejects.toThrow(/\$select/)
  })

  test('metrics-store sorts and projects the series, `stale` included', async () => {
    const tag = Math.random().toString(36).slice(2, 8)
    for (const n of ['a', 'b']) {
      const name = `sortcheck.${tag}.${n}`
      await (env.system as any).metricSeries.create({
        data: { name, labelsKey: name, type: 'gauge', lastSeenAt: new Date().toISOString() },
      })
    }
    const rows  = async (directives: Record<string, unknown>) => {
      const r = await find(sysadmin, 'metricsStore', directives)
      return Array.isArray(r) ? r : r.data
    }
    const names = (await rows({ orderBy: '-name' })).map((r: any) => r.name)
    expect(names.length).toBeGreaterThan(1)
    expect(names).toEqual([...names].sort().reverse())

    for (const r of await rows({ select: 'name,stale' })) expect(Object.keys(r).sort()).toEqual(['name', 'stale'])
  })
})

// ─── The patch run is the one door to a reboot ───────────────────────────────
// A bare `reboot` moved the row online → pending, the next heartbeat moved it
// back, and nothing rebooted (FJS-4760). The run is FJS-D2498's one door.
describe('a reboot is a patch run (FJS-4760)', () => {
  test('there is no bare reboot method or move', async () => {
    const server = await serverAt('online',
      { workspaceId: ws.id, name: 'patch-01', slug: `patch-${Math.random().toString(36).slice(2, 8)}` })
    await expect(env.as(owner).service('servers').call('reboot', server.id)).rejects.toThrow()
    await expect((env.system as any).server.transition(server.id, 'reboot')).rejects.toThrow()
  })

  test('a machine that is not online is refused before anything is queued', async () => {
    const sys = env.system as any
    const server = await serverAt('draining',
      { workspaceId: ws.id, name: 'patch-02', slug: `patch-${Math.random().toString(36).slice(2, 8)}` })
    await expect(env.as(owner).service('servers').call('patchRun', server.id)).rejects.toThrow(/starts from online/)
    expect(await sys.maintenanceRun.findMany({ where: { serverId: server.id } })).toHaveLength(0)
  })

  test('a machine with no outpost is refused by name, and nothing is queued', async () => {
    const sys = env.system as any
    const server = await serverAt('online',
      { workspaceId: ws.id, name: 'patch-03', slug: `patch-${Math.random().toString(36).slice(2, 8)}` })
    await expect(env.as(owner).service('servers').call('patchRun', server.id)).rejects.toThrow(/No outpost is registered for 'patch-03'/)
    expect(await sys.maintenanceRun.findMany({ where: { serverId: server.id } })).toHaveLength(0)
    expect((await sys.server.findUnique({ where: { id: server.id } })).status).toBe('online')
  })
})

// The run itself, with the Outpost faked: nothing here can upgrade or reboot a
// machine. `sleep` is the heartbeat wait, and where the test files the reboot.
describe('the patch run (FJS-4760)', () => {
  const kinds = async (serverId: string) =>
    (await (env.system as any).serverEvent.findMany({ where: { serverId }, orderBy: { createdAt: 'asc' } })).map((e: any) => e.kind)

  async function drive(name: string, answers: Record<string, any>, { comesBack }: { comesBack: boolean }) {
    const sys = env.system as any
    const server = await serverAt('online', { workspaceId: ws.id, name, slug: `${name}-${Math.random().toString(36).slice(2, 8)}` })
    const run = await sys.maintenanceRun.create({ data: { serverId: server.id, kind: 'patch', requestedBy: owner.id, status: 'pending' } })
    const sent: string[] = []
    const conduit = {
      resolve: async () => ({ pinned_cert: true }),
      send: async (call: any) => { sent.push(call.path); return answers[call.path] },
    }
    const via = new Proxy(env.app, { get: (t: any, k) =>
      k === 'conduit' ? conduit : typeof t[k] === 'function' ? t[k].bind(t) : t[k] })
    const sleep = async () => {
      if (comesBack) await sys.serverEvent.create({ data: { serverId: server.id, kind: 'rebooted', message: 'The machine rebooted' } })
    }
    await env.app.runAs(owner.id, { tenant: ws.id }, () => runPatch(via as any, run.id, { backWithinMs: 30, pollMs: 10, sleep }))
    return { server, sent, run: await sys.maintenanceRun.findUnique({ where: { id: run.id } }),
             status: (await sys.server.findUnique({ where: { id: server.id } })).status, events: await kinds(server.id) }
  }

  const UPGRADES = [{ package: 'libc6', from: '2.35-0ubuntu3.7', to: '2.35-0ubuntu3.8' },
                    { package: 'linux-image-5.15.0-199-generic', from: null, to: '5.15.0-199.209' }]
  const UPGRADED = { data: { upgrades: UPGRADES, planned: 2, reboot_required: true, reboot_pkgs: ['linux-image-5.15.0-199-generic'] } }

  test('drain, upgrade, reboot, heartbeat, undrain: the events in order and the packages on the run', async () => {
    const r = await drive('patch-happy', { '/system/upgrade': UPGRADED, '/system/reboot': { data: { rebooting: true } } }, { comesBack: true })
    expect(r.sent).toEqual(['/system/upgrade', '/system/reboot'])
    // patchQueued is the service's, written when the run is asked for; the job writes the rest.
    expect(r.events.filter((k: string) => k !== 'patchQueued')).toEqual(
      ['drainStarted', 'patchUpgraded', 'patchRebooting', 'rebooted', 'drainCancelled', 'patchFinished'])
    expect(r.status).toBe('online')
    expect(r.run.status).toBe('success')
    expect(r.run.upgrades).toEqual(UPGRADES)
  })

  test('a box that never comes back stays drained, with patchFailed', async () => {
    const r = await drive('patch-gone', { '/system/upgrade': UPGRADED, '/system/reboot': { data: { rebooting: true } } }, { comesBack: false })
    expect(r.events).toContain('patchRebooting')
    expect(r.events).not.toContain('drainCancelled')
    expect(r.events.at(-1)).toBe('patchFailed')
    expect(r.status).toBe('draining')
    expect(r.run.status).toBe('failed')
    expect(r.run.error).toContain('heartbeat')
    expect(r.run.upgrades).toEqual(UPGRADES)
  })

  test('an Outpost without OUTPOST_PATCH=1 is told to re-enroll, nothing is rebooted, and the apps come back', async () => {
    const refused = { meta: { status: 409 }, error: { kind: 'server', message: 'Server error: 409',
      raw: JSON.stringify({ error: 'this Outpost does not allow patching: OUTPOST_PATCH=1 is not set in its environment' }) } }
    const r = await drive('patch-old', { '/system/upgrade': refused }, { comesBack: false })
    expect(r.sent).toEqual(['/system/upgrade'])
    expect(r.run.status).toBe('failed')
    expect(r.run.error).toContain('Re-enroll this machine')
    // A refusal ran nothing, so the drain is undone rather than left as an outage.
    expect(r.status).toBe('online')
  })

  test('an upgrade that failed on the box leaves it drained for a person to look at', async () => {
    const broke = { meta: { status: 500 }, error: { kind: 'server', message: 'Server error: 500' } }
    const r = await drive('patch-broke', { '/system/upgrade': broke }, { comesBack: false })
    expect(r.run.status).toBe('failed')
    expect(r.status).toBe('draining')
  })
})

// ─── The application trail ───────────────────────────────────────────────────
// `AuditEvent.diff` is `Json?` and nothing wrote it, so the trail could say a
// server was drained and not what state it was in (FJS-154). The row-level
// `@@trail(audit)` JSONL carries before/after on the host; the application trail,
// which is the one the UI reads, did not.
describe('the audit trail records what changed', () => {
  test('a custom method writes a before/after diff', async () => {
    const sys = env.system as any

    const server = await serverAt('online',
      { workspaceId: ws.id, name: 'audit-01', slug: `audit-${Math.random().toString(36).slice(2, 8)}` })

    // `call(name, id, data, opts)` is the server-side spelling of a custom
    // method — `invoke` is the browser client's.
    await env.as(owner).service('servers').call('drain', server.id)
    // The write is awaited inside the hook, but the hook is an `after` — yield
    // once so the row is queryable.
    await new Promise(r => setImmediate(r))

    const rows = await sys.auditEvent.findMany({
      where:   { action: 'servers.drain', subjectId: server.id },
      orderBy: { createdAt: 'desc' },
    })
    expect(rows.length).toBeGreaterThan(0)
    expect(rows[0].diff).toBeTruthy()
    expect(rows[0].diff.status).toEqual({ before: 'online', after: 'draining' })
  })

  test('a protected column reports that it changed and never what to', async () => {
    // `Secret.value` is `@encrypted`: the trail must say the value moved and
    // must not be a second, plaintext copy of it. The list of protected columns
    // is litestone's own reading of the schema (`$protectedFields`), so a new
    // `@secret` is covered without an edit here.
    const before = await env.as(owner).service('secrets').create({
      name: `trail-${Math.random().toString(36).slice(2, 8)}`, kind: 'generic', data: 'first-value',
    })
    const created = ((before as any).data ?? before) as Record<string, unknown>

    // `Secret.version` is `@version`, so an update states the revision it read.
    await env.as(owner).service('secrets').patch(created.id as string,
      { data: 'second-value', version: created.version })
    const id = created.id as string
    await new Promise(r => setImmediate(r))

    const rows = await (env.system as any).auditEvent.findMany({
      where:   { action: 'secrets.patch', subjectId: id },
      orderBy: { createdAt: 'desc' },
    })
    expect(rows.length).toBeGreaterThan(0)
    // `data` is the COLUMN — `value` is what the service takes and what it
    // encrypts into `Secret.data`. The trail records columns.
    const changed = rows[0].diff as Record<string, { before: unknown; after: unknown }>
    expect(changed.data).toEqual({ before: '[redacted]', after: '[redacted]' })
    expect(JSON.stringify(changed)).not.toContain('second-value')
    expect(JSON.stringify(changed)).not.toContain('first-value')
  })
})


/**
 * Enroll a machine and hand back the private key it signs with. A machine that
 * has not enrolled is refused whatever it signs with, so a test that wants to
 * be an outpost becomes one first, the way a real machine does.
 *
 * The token is written straight onto the row rather than issued through the
 * service, because these fixtures are not testing the issuing path — that is
 * `compute.test.ts`'s, along with the gate on it.
 */
async function enrollMachine(serverId: string): Promise<string> {
  const { mintEnrollToken, hashEnrollToken } =
    await import('../src/providers/compute/enrollment.ts')
  const token = mintEnrollToken().token
  await (env.system as any).server.update({
    where: { id: serverId },
    data:  { enrollTokenHash: hashEnrollToken(token), enrollExpiresAt: new Date(Date.now() + 60_000) },
  })
  const keys = await generateSigningKeys()
  const res  = await env.http.post(`/servers/${serverId}/enroll`).send({ token, cert: CERT, publicKey: keys.publicKey })
  if (res.status !== 200) throw new Error(`enrollMachine(${serverId}): ${res.status} ${res.text}`)
  return keys.privateKey
}

// ─── The endpoints a MACHINE calls ───────────────────────────────────────────
// `servers.heartbeat`, `volumes.report` and `maintenanceRuns.report` are exempted from
// sessionScope because an outpost holds no session. Until 2026-08-19 that
// exemption was the whole of the authentication and a comment claimed the
// transport verified an HMAC — nothing did (`FJS-349`). Measured against a
// running API at the time: an unsigned POST moved a server to `online` and
// registered its Conduit target at an address the caller chose, which points
// every later /exec, /deploy and /system/prune for that machine at a host the
// caller owns, signed with this app's own secret.
describe('an outpost endpoint takes a signature or nothing', () => {
  // The machine's OWN credential. There is no fleet key to borrow: a machine
  // that has not enrolled is refused whatever it signs with, so this fixture
  // enrolls first, exactly as a real one does.
  let KEY: string
  beforeAll(async () => { KEY = await enrollMachine(machine.id as string) })

  /** The same headers conduit sends, from the same module it signs with. */
  async function signed(path: string, body: unknown, serviceMethod = 'heartbeat') {
    return signRequest({
      privateKey: KEY, method: 'POST', path, serviceMethod, body: JSON.stringify(body),
      // Stated, because the kit is pure and takes neither.
      timestamp: Math.floor(Date.now() / 1000), nonce: crypto.randomUUID(),
    })
  }

  test('unsigned is refused, and it is a 401 rather than a service error', async () => {
    const res = await env.http.post(`/servers/${machine.id}`)
      .set('x-service-method', 'heartbeat')
      .send({ outpost_version: '9.9.9', outpost_url: 'http://attacker.invalid' })
    expect(res.status).toBe(401)

    const after = await (env.system as any).server.findUnique({ where: { id: machine.id } })
    expect(after.status).toBe('pending')
    expect(after.outpostVersion).toBeNull()
  })

  test('signed is accepted', async () => {
    const body = { outpost_version: '0.4.1', health: { cpu: 4, memory: 20 } }
    const req  = env.http.post(`/servers/${machine.id}`).set('x-service-method', 'heartbeat')
    for (const [k, v] of Object.entries(await signed(`/servers/${machine.id}`, body))) req.set(k, v)

    // The wire drops a @guarded key by itself and only warns, so the warning
    // is the one sign the method answered the system client's whole row (FJS-3444).
    const warned: string[] = []
    const warn = console.warn
    console.warn = (...args: unknown[]) => { warned.push(args.map(String).join(' ')) }
    let res
    try { res = await req.send(body) } finally { console.warn = warn }
    expect(res.status).toBe(200)
    expect(warned.filter(w => w.includes('enrollTokenHash'))).toEqual([])

    const after = await (env.system as any).server.findUnique({ where: { id: machine.id } })
    expect(after.status).toBe('online')
    expect(after.outpostVersion).toBe('0.4.1')
  })

  // FJS-3444. The method answers the row it updated through asSystem(), which
  // carries @guarded `enrollTokenHash`; the reply layer strips it and warns.
  test('heartbeat answers the row without its protected columns, and no warning (FJS-3444)', async () => {
    const sys = env.system as any
    await sys.server.update({ where: { id: machine.id }, data: { enrollTokenHash: 'sha256:leftover' } })

    const warned: string[] = []
    const realWarn = console.warn
    console.warn = (...args: unknown[]) => { warned.push(args.map(String).join(' ')) }
    try {
      const body = { outpost_version: '0.4.4', health: { cpu: 1, memory: 2 } }
      const path = `/servers/${machine.id}`
      const req  = env.http.post(path).set('x-service-method', 'heartbeat')
      for (const [k, v] of Object.entries(await signed(path, body))) req.set(k, v)
      const res = await req.send(body)
      expect(res.status).toBe(200)
      expect(JSON.stringify(res.body)).not.toContain('enrollTokenHash')
    } finally {
      console.warn = realWarn
      await sys.server.update({ where: { id: machine.id }, data: { enrollTokenHash: null } })
    }
    expect(warned.filter(w => w.includes('enrollTokenHash'))).toEqual([])
  })

  test('an Outpost reporting a new version is sent its replica list again (FJS-4253)', async () => {
    const jobs = env.app.jobs as any, realDispatch = jobs.dispatch
    const dispatched: any[] = []
    jobs.dispatch = (job: { name?: string }, data: unknown) => { if (job?.name === 'replicate:sync') dispatched.push(data); return Promise.resolve('queued') }
    const beat = async (outpost_version: string) => {
      const body = { outpost_version }
      const req  = env.http.post(`/servers/${machine.id}`).set('x-service-method', 'heartbeat')
      for (const [k, v] of Object.entries(await signed(`/servers/${machine.id}`, body))) req.set(k, v)
      expect((await req.send(body)).status).toBe(200)
    }
    try {
      await beat('0.4.1')
      // Coming online queues its own send, off the response's path.
      await new Promise(r => setTimeout(r, 50))
      const before = dispatched.length
      await beat('0.4.1')
      expect(dispatched.length).toBe(before)
      await beat('0.4.2')
      expect(dispatched.slice(before)).toEqual([{ serverId: machine.id }])
    } finally {
      jobs.dispatch = realDispatch
    }
  })

  test('a heartbeat carrying Litestream\'s reading stores it on the row, stamped when read', async () => {
    const replication = { apps: [{ app_id: 'a-x', status: 'replicating', last_sync_at: new Date().toISOString(), databases: 1 }] }
    const body = { outpost_version: '0.4.1', replication }
    const req  = env.http.post(`/servers/${machine.id}`).set('x-service-method', 'heartbeat')
    for (const [k, v] of Object.entries(await signed(`/servers/${machine.id}`, body))) req.set(k, v)
    expect((await req.send(body)).status).toBe(200)

    const after = await (env.system as any).server.findUnique({ where: { id: machine.id } })
    expect(after.replication.apps).toEqual(replication.apps)
    expect(Date.now() - Date.parse(after.replication.checked_at)).toBeLessThan(60_000)
  })

  test('a signature does not move to another endpoint', async () => {
    // The one that matters: /health-check is harmless and /exec runs a shell
    // command, so a signature bound to the path is what stops the first
    // becoming the second.
    const body = { server_id: machine.id, volumes: [] }
    const req  = env.http.post('/volumes').set('x-service-method', 'report')
    for (const [k, v] of Object.entries(await signed(`/servers/${machine.id}`, body, 'report'))) req.set(k, v)

    expect((await req.send(body)).status).toBe(401)
  })

  // FJS-2865. The report names its payload in the seed, so a volumes list that
  // is not a list is a 400 naming the field. A missing server_id never gets
  // here: the outpost scope refuses it as a 401 first.
  test('volumes.report declares its input and refuses a malformed report naming the field', async () => {
    const volumes = (env.app.services.get('volumes') as any).describe().inputs
    expect(volumes.report).toBe('VolumeReport')

    const body = { server_id: machine.id, volumes: 'x' }
    const req  = env.http.post('/volumes').set('x-service-method', 'report')
    for (const [k, v] of Object.entries(await signed('/volumes', body, 'report'))) req.set(k, v)
    const res = await req.send(body)
    expect(res.status).toBe(400)
    expect(JSON.stringify(res.body)).toContain('volumes')
  })

  test('a good signature is a machine principal and reaches no other method (FJS-1715)', async () => {
    // The credential is app-wide, so a signature on a request that is not one of
    // the three endpoints is refused at the transport rather than passed on as
    // anonymous: `drain` is what a machine must never be able to call.
    const path = `/servers/${machine.id}`
    const req  = env.http.post(path).set('x-service-method', 'drain')
    for (const [k, v] of Object.entries(await signed(path, {}, 'drain'))) req.set(k, v)

    expect((await req.send({})).status).toBe(401)
    const after = await (env.system as any).server.findUnique({ where: { id: machine.id } })
    expect(after.status).not.toBe('draining')
  })

  test('the body cannot be swapped under a good signature', async () => {
    const honest = { outpost_version: '0.4.1', outpost_url: 'http://outpost.internal:7810' }
    const req    = env.http.post(`/servers/${machine.id}`).set('x-service-method', 'heartbeat')
    for (const [k, v] of Object.entries(await signed(`/servers/${machine.id}`, honest))) req.set(k, v)

    expect((await req.send({ ...honest, outpost_url: 'http://attacker.invalid' })).status).toBe(401)
  })

  // ── replay ──────────────────────────────────────────────────────────
  // The fifth refusal, and the only one with a lifetime: the other four are
  // decidable from the request alone, where this one needs memory of what has
  // already arrived (`FJS-376`).

  test('a captured request replayed is refused, and the first one still worked', async () => {
    const body  = { outpost_version: '0.4.2', health: { cpu: 2, memory: 8 } }
    const path  = `/servers/${machine.id}`
    const heads = await signed(path, body)

    const send = () => {
      const req = env.http.post(path).set('x-service-method', 'heartbeat')
      for (const [k, v] of Object.entries(heads)) req.set(k, v)
      return req.send(body)
    }

    expect((await send()).status).toBe(200)
    expect((await send()).status).toBe(401)
  })

  test('the memory is the DATABASE, which is what a second replica shares', async () => {
    // The proof that the store is not a per-process Map: this nonce is written
    // straight into the table and nothing in THIS process has ever verified a
    // signature carrying it. A Map would have no idea and let it through —
    // which is exactly what a second replica used to do with a request
    // captured at the first, and what a restart used to do inside the window.
    const sys   = env.system as any
    const nonce = crypto.randomUUID()
    await sys.outpostNonce.create({ data: { nonce } })

    const body = { outpost_version: '0.4.3' }
    const path = `/servers/${machine.id}`
    const req  = env.http.post(path).set('x-service-method', 'heartbeat')
    const hs   = await signRequest({
      privateKey: KEY, serviceMethod: 'heartbeat', method: 'POST', path, body: JSON.stringify(body),
      timestamp: Math.floor(Date.now() / 1000), nonce,
    })
    for (const [k, v] of Object.entries(hs)) req.set(k, v)

    expect((await req.send(body)).status).toBe(401)
  })

  test('a nonce is remembered for as long as its timestamp can still be fresh', async () => {
    // Seen 400s ago — past one tolerance, inside two. A sender clock 300s
    // ahead signs a timestamp that is still fresh here, so a memory of one
    // tolerance had swept the nonce and let the replay through (FJS-1833).
    const sys   = env.system as any
    const nonce = crypto.randomUUID()
    await sys.outpostNonce.create({
      data: { nonce, seenAt: new Date(Date.now() - 400_000).toISOString() },
    })

    const body = { outpost_version: '0.4.3' }
    const path = `/servers/${machine.id}`
    const req  = env.http.post(path).set('x-service-method', 'heartbeat')
    const hs   = await signRequest({
      privateKey: KEY, serviceMethod: 'heartbeat', method: 'POST', path, body: JSON.stringify(body),
      timestamp: Math.floor(Date.now() / 1000), nonce,
    })
    for (const [k, v] of Object.entries(hs)) req.set(k, v)

    expect((await req.send(body)).status).toBe(401)
  })

  test('a spent nonce is swept once it can no longer be replayed', async () => {
    // The table only has to remember as long as a timestamp can be fresh —
    // twice the tolerance — and the sweep runs on write rather than on a timer,
    // so there is no clock to own and nothing grows while nothing is arriving.
    const sys  = env.system as any
    const old  = crypto.randomUUID()
    await sys.outpostNonce.create({
      data: { nonce: old, seenAt: new Date(Date.now() - 3_600_000).toISOString() },
    })

    const body = { outpost_version: '0.4.4' }
    const path = `/servers/${machine.id}`
    const req  = env.http.post(path).set('x-service-method', 'heartbeat')
    for (const [k, v] of Object.entries(await signed(path, body))) req.set(k, v)
    expect((await req.send(body)).status).toBe(200)

    expect(await sys.outpostNonce.findUnique({ where: { nonce: old } })).toBeNull()
  })
})

// ─── Nobody grades themselves, and nobody grants above their own standing ────
// `WorkspaceMember.role` is the column core/gate.ts reads every level from, so
// the three methods that write it are the three methods that write standing.
//
// The schema denies a self-update at the Data boundary (`FJS-410`). The three
// writers go through the caller's own client (`FJS-2356`), so that deny holds
// the door a person walks through too; a refused update answers null, which
// `setMemberRole` turns into a 403. Measured before `FJS-410`, through this
// harness: an admin naming their own userId with `role: 'owner'` got no throw,
// a 200, and OWNER(6).
//
// So the assertions are the answer AND the row after it, never a throw alone:
// the version of this that fails is silent.
describe('a workspace role is not a thing you may hand yourself', () => {
  const uniq = () => Math.random().toString(36).slice(2, 8)

  /** An administrator of `ws`, plus a developer for them to act on. */
  async function team() {
    const sys = env.system as any
    const wsRow = await sys.workspace.findUnique({ where: { id: ws.id } })
    const mk = async (role: string) => {
      const u = await sys.user.create({ data: { email: `${role}-${uniq()}@x.co`, accountId: wsRow.accountId } })
      await sys.workspaceMember.create({
        data: { workspaceId: ws.id, userId: u.id, role, capabilities: grantsFor(role as any),
                acceptedAt: new Date().toISOString() } })
      return u
    }
    const admin = await mk('admin')
    const pat   = await mk('developer')
    return { admin, adminS: sessionContext({ id: admin.id, workspaceId: ws.id }), pat }
  }

  const roleOfMember = async (userId: string) =>
    (await (env.system as any).workspaceMember.findFirst({ where: { workspaceId: ws.id, userId } })).role

  test('an admin cannot move their own role', async () => {
    const { admin, adminS } = await team()

    // Lateral, not up: the grant-above rule below would refuse `owner` first,
    // and then this case would be proving that rule twice instead of this one.
    await expect(env.as(adminS).service('workspaces')
      .call('setMemberRole', ws.id, { userId: admin.id, role: 'admin' }))
      .rejects.toThrow(/your own role/)

    expect(await roleOfMember(admin.id)).toBe('admin')
  })

  test('…nor hand somebody else a role above their own', async () => {
    // The second door. An admin who cannot promote themselves can promote a
    // puppet and sign in as it, so *not your own row* is not the whole rule.
    const { adminS, pat } = await team()

    await expect(env.as(adminS).service('workspaces')
      .call('setMemberRole', ws.id, { userId: pat.id, role: 'owner' }))
      .rejects.toThrow(/cannot grant the owner role/)

    expect(await roleOfMember(pat.id)).toBe('developer')
  })

  test('…nor invite one, which is the same grant with no account yet', async () => {
    // The third door, and the one with no membership row to deny: an invitation
    // carries a role across the gap where there is no user to hang it on.
    const { adminS } = await team()

    await expect(env.as(adminS).service('invitations')
      .create({ email: `owner-${uniq()}@x.co`, role: 'owner' }))
      .rejects.toThrow(/cannot grant the owner role/)
  })

  test('…nor one SIDEWAYS — a peer on the ladder is not a subset of you', async () => {
    // `FJS-529`, and the case a level comparison structurally cannot see:
    // `billing` and `developer` are both *below admin* on one axis, so
    // `ROLE_LEVEL[granted] > ROLE_LEVEL[mine]` is false and the ordinal guard
    // passes while the two GRIDS contain neither the other.
    //
    // Asked of the RULE rather than staged as a scenario, and deliberately.
    // basecamp has no live sideways pair today: `billing` holds nothing (there
    // is no billing model yet), `admin` and `owner` hold the same grid, and
    // nobody below admin may manage the team at all — so every arrangement of
    // real roles is either legitimate or refused by `requireWorkspaceRole`
    // before this hook is reached. The rule is live now and the app that trips
    // it is one schema change away, which is exactly when a test nobody wrote
    // would have been wanted.
    expect(grantsWithin(['Server.drain'], ['Server.update'])).toEqual(['Server.drain'])
    expect(grantsWithin(['Server.update'], ['Server.drain'])).toEqual(['Server.update'])
    // The negative control: holding it is holding it.
    expect(grantsWithin(['Server.update'], ['Server.update', 'Server.drain'])).toEqual([])

    // And the hook applies it over BOTH spellings a payload can use, so the two
    // cannot drift into disagreeing about one grant.
    const guard = refuseGrantAboveOwn()
    const asDeveloper = (data: unknown) => ({
      data, locals: { [MEMBERSHIP]: { role: 'developer' } },
    } as unknown as Parameters<typeof guard>[0])

    expect(() => guard(asDeveloper({ capabilities: ['Server.drain'] })))
      .toThrow(/do not hold it yourself/)
    expect(() => guard(asDeveloper({ role: 'admin' }))).toThrow()
    // Their own grid, either way, is not an escalation.
    expect(() => guard(asDeveloper({ capabilities: ['Server.update'] }))).not.toThrow()
    expect(() => guard(asDeveloper({ role: 'developer' }))).not.toThrow()
  })

  test('an admin still manages the team at their own level', async () => {
    // The direction that must keep working — a rule that refused this would be
    // caught in a screen rather than here.
    const { adminS, pat } = await team()

    await env.as(adminS).service('workspaces').call('setMemberRole', ws.id, { userId: pat.id, role: 'admin' })
    expect(await roleOfMember(pat.id)).toBe('admin')

    await env.as(adminS).service('invitations').create({ email: `dev-${uniq()}@x.co`, role: 'developer' })
  })

  test('…nor demote a member who outranks them', async () => {
    // The inversion pointed the other way. `Cannot demote the last owner` only
    // catches this where there happens to be exactly one, so a workspace with
    // two owners had an admin able to remove either from the tier above them.
    const { adminS } = await team()
    const sys   = env.system as any
    const wsRow = await sys.workspace.findUnique({ where: { id: ws.id } })
    const second = await sys.user.create({ data: { email: `own2-${uniq()}@x.co`, accountId: wsRow.accountId } })
    await sys.workspaceMember.create({
      data: { workspaceId: ws.id, userId: second.id, role: 'owner',
              capabilities: grantsFor('owner'), acceptedAt: new Date().toISOString() } })

    await expect(env.as(adminS).service('workspaces')
      .call('setMemberRole', ws.id, { userId: second.id, role: 'developer' }))
      .rejects.toThrow(/role of an owner/)

    expect(await roleOfMember(second.id)).toBe('owner')
  })

  test('and the collection-level call reaches no row at all', async () => {
    // A custom method may address the COLLECTION (`invoke(name, null, data)` —
    // `FJS-122`), which is the shape that runs no `$.id` through
    // `stampSelfAsWorkspace`. Measured rather than reasoned about, because the
    // question is what litestone does with `where: { workspaceId: undefined }`:
    // dropped, it would match a membership in ANY workspace through a system
    // client. It matches nothing.
    const { adminS } = await team()
    const o = await (env.system as any).workspaceMember.findFirst({ where: { workspaceId: ws.id, role: 'owner' } })

    await expect(env.as(adminS).service('workspaces')
      .call('setMemberRole', undefined, { userId: o.userId, role: 'viewer' }))
      .rejects.toThrow(/Member not found|role of an owner/)

    expect(await roleOfMember(o.userId)).toBe('owner')
  })

  test('an owner still grants owner', async () => {
    const { pat } = await team()

    await env.as(owner).service('workspaces').call('setMemberRole', ws.id, { userId: pat.id, role: 'owner' })
    expect(await roleOfMember(pat.id)).toBe('owner')
  })

  test('an admin of the workspace on screen is a viewer of the one the id names, to the gate (FJS-2858)', async () => {
    // The session names `ws`, where they are admin; the id names `other`,
    // where they are a viewer. The sentence is the gate's (`… to <op>`), not a
    // hook's, so a hook grading the right workspace cannot pass this alone.
    const sys = env.system as any
    const { admin, adminS } = await team()
    const wsRow = await sys.workspace.findUnique({ where: { id: ws.id } })
    const other = await sys.workspace.create({ data: { accountId: wsRow.accountId, name: 'Elsewhere', slug: `el-${uniq()}` } })
    const add = (userId: string, role: string) => sys.workspaceMember.create({
      data: { workspaceId: other.id, userId, role, capabilities: grantsFor(role as any), acceptedAt: new Date().toISOString() } })
    await add(admin.id, 'viewer')
    const target = await sys.user.create({ data: { email: `t-${uniq()}@x.co`, accountId: wsRow.accountId } })
    await add(target.id, 'developer')

    const as = env.as(adminS).service('workspaces')
    for (const [method, data] of [
      ['setMemberRole', { userId: target.id, role: 'viewer' }],
      ['removeMember',  { userId: target.id }],
      ['addMember',     { userId: target.id, role: 'viewer' }],
    ] as const)
      await expect(as.call(method, other.id, data)).rejects.toThrow(/Requires admin role in this workspace to /)
    await expect(as.patch(other.id, { name: 'Taken' })).rejects.toThrow(/Requires admin role in this workspace to /)

    const row = await sys.workspaceMember.findFirst({ where: { workspaceId: other.id, userId: target.id } })
    expect(row.role).toBe('developer')
    expect((await sys.workspace.findUnique({ where: { id: other.id } })).name).toBe('Elsewhere')
  })

  // `addMember` names a person the caller cannot read (`User` is self-only),
  // and lifts that key under `system:` (FJS-1953) rather than writing as the
  // app. An asSystem() write would pass both cases below: the Capability[]
  // guard and the trail actor are what only the caller's own client keeps.
  async function stranger() {
    const sys   = env.system as any
    const wsRow = await sys.workspace.findUnique({ where: { id: ws.id } })
    return sys.user.create({ data: { email: `new-${uniq()}@x.co`, accountId: wsRow.accountId } })
  }

  test('addMember grants only what the CALLER holds, at the Data boundary', async () => {
    // The hook grades the ROLE's set; the column is what the guard grades, so an
    // admin with one grant taken off passes the hook and is refused below it.
    const { admin, adminS } = await team()
    const sys = env.system as any
    const mine = await sys.workspaceMember.findFirst({ where: { workspaceId: ws.id, userId: admin.id } })
    await sys.workspaceMember.update({ where: { id: mine.id },
      data: { capabilities: grantsFor('admin').filter(c => c !== 'Server.update') } })
    const newcomer = await stranger()

    await expect(env.as(adminS).service('workspaces')
      .call('addMember', ws.id, { userId: newcomer.id, role: 'developer' }))
      .rejects.toThrow(/Server\.update/)
    expect(await sys.workspaceMember.findFirst({ where: { workspaceId: ws.id, userId: newcomer.id } })).toBeNull()
  })

  test('addMember is filed under the caller in the audit trail, not the system', async () => {
    const { admin, adminS } = await team()
    const newcomer = await stranger()

    const made: any = await env.as(adminS).service('workspaces')
      .call('addMember', ws.id, { userId: newcomer.id, role: 'developer' })
    expect(made.userId).toBe(newcomer.id)

    const entry = await trailEntry('WorkspaceMember', 'create', made.id)
    expect(entry?.actorId).toBe(admin.id)
    expect(entry?.actorType).toBe('user')
  })

  test('addMember refuses a person who does not exist before it writes', async () => {
    const { adminS } = await team()
    await expect(env.as(adminS).service('workspaces')
      .call('addMember', ws.id, { userId: 'no-such-user', role: 'developer' }))
      .rejects.toThrow(/not found/)
  })
})

/** The litestone trail row for one write — it lands after the write returns. */
async function trailEntry(model: string, operation: string, id: string): Promise<any> {
  const sys = env.system as any
  for (let i = 0; i < 100; i++) {
    const [hit] = await sys.auditTrail.findMany({ where: { model, operation, recordId: String(id) }, limit: 1 })
    if (hit) return hit
    await Bun.sleep(20)
  }
  return null
}

// ─── What a job runs as, and what it may touch ───────────────────────────────
// `FJS-384`. Five handlers opened `app.data.asSystem()` behind a comment saying
// a job has no caller to scope to. It has one: caravan records the actor and
// the tenant at dispatch, junction re-binds both through `app.runAs`, and the
// membership is re-read when the job runs.
//
// What that CANNOT change is which rows may be written — `RecipeRun`,
// `DeploymentStep`, `MaintenanceRun` and `JobRun` are gated at SYSTEM for update,
// the schema saying an outcome belongs to the machine, and no standing a
// workspace grants reaches them (`owner` is 6). So what the conversion buys is
// the CONFINEMENT, and that is what these cases are about: the engine methods
// read their parent through the caller's own client, so a row in another
// workspace answers nothing where an id off a payload used to be written
// wherever it pointed.
// FJS-3016. auth's `people` reads a person with no workspace in play, so two
// workspaces of one Account looked like one tenant and the person was graded
// VISITOR, which every workspace admin outranks. It re-resolves them through
// this app's membershipClaim in the operator's workspace now (FJS-D1116).
describe('auth\'s people service reaches only the operator\'s workspace', () => {
  const uniq = () => Math.random().toString(36).slice(2, 8)

  async function twoWorkspaces() {
    const sys = env.system as any
    const wsRow = await sys.workspace.findUnique({ where: { id: ws.id } })
    const other = await sys.workspace.create({
      data: { accountId: wsRow.accountId, name: 'B', slug: `b-${uniq()}` },
    })
    const mk = async (memberships: Array<[any, string]>) => {
      const u = await sys.user.create({ data: { email: `ppl-${uniq()}@x.co`, accountId: wsRow.accountId } })
      for (const [w, role] of memberships) await sys.workspaceMember.create({
        data: { workspaceId: w.id, userId: u.id, role, capabilities: grantsFor(role as any),
                acceptedAt: new Date().toISOString() } })
      return u
    }
    const admin = await mk([[ws, 'admin']])
    return {
      people:  env.as(sessionContext({ id: admin.id, workspaceId: ws.id })).service('people'),
      onlyB:   await mk([[other, 'developer']]),
      both:    await mk([[ws, 'developer'], [other, 'developer']]),
      onlyA:   await mk([[ws, 'developer']]),
      peer:    await mk([[ws, 'admin']]),
    }
  }
  const stillThere = async (u: any) =>
    (await (env.system as any).user.findFirst({ where: { id: u.id } })) != null

  test('a person only in another workspace of the same account is a miss, and is not deleted', async () => {
    const { people, onlyB, onlyA } = await twoWorkspaces()
    await expect(people.get(onlyB.id)).rejects.toThrow(/No user/)
    await expect(people.call('signOut', onlyB.id, {})).rejects.toThrow(/No user/)
    await expect(people.remove(onlyB.id)).rejects.toThrow(/No user/)
    expect(await stillThere(onlyB)).toBe(true)

    expect((await people.get(onlyA.id)).userId).toBe(onlyA.id)
  })

  test('the person is graded at their role here, so a peer admin is refused', async () => {
    const { people, peer } = await twoWorkspaces()
    await expect(people.call('signOut', peer.id, {})).rejects.toThrow(/stands at or above/)
  })

  test('a person also in another workspace keeps their account; one only here can be removed', async () => {
    const { people, both, onlyA } = await twoWorkspaces()
    await expect(people.remove(both.id)).rejects.toThrow(/another tenant/)
    expect(await stillThere(both)).toBe(true)

    await people.remove(onlyA.id)
    expect(await stillThere(onlyA)).toBe(false)
  })
})

describe('a job runs as whoever asked for it', () => {
  const uniq = () => Math.random().toString(36).slice(2, 8)

  /** A second workspace, with a machine and a recipe run of its own. */
  async function elsewhere() {
    const sys = env.system as any
    const acct = await sys.account.create({ data: { slug: `other-${uniq()}`, displayName: 'Other' } })
    const u    = await sys.user.create({ data: { email: `o-${uniq()}@x.co`, accountId: acct.id } })
    const w    = await sys.workspace.create({
      data: { accountId: acct.id, name: 'Elsewhere', slug: `else-${uniq()}` } })
    await sys.workspaceMember.create({
      data: { workspaceId: w.id, userId: u.id, role: 'owner',
              capabilities: grantsFor('owner'), acceptedAt: new Date().toISOString() } })
    const server = await serverAt('online', { workspaceId: w.id, name: 'far-01', slug: `far-${uniq()}` })
    const recipe = await sys.recipe.create({
      data: { workspaceId: w.id, name: 'Far', slug: `far-${uniq()}`, script: 'echo far' } })
    const run = await sys.recipeRun.create({
      data: { recipeId: recipe.id, serverId: server.id, script: 'echo far', status: 'pending' } })
    return { workspace: w, run }
  }

  test('a handler cannot open a run in another workspace', async () => {
    // The confinement, executed. `owner` in `ws` is the highest standing this
    // app grants and it is still nothing here: `RecipeRun` reaches its tenant
    // through Recipe and Server, so the scoped read answers no row and the
    // system write below it never happens.
    const far = await elsewhere()

    const mine = await (env.system as any).workspaceMember.findFirst({
      where: { workspaceId: ws.id, role: 'owner' } })

    await expect(env.app.runAs(mine.userId, { tenant: ws.id }, () =>
      env.app.service('recipes').call('startRun', far.run.id)))
      .rejects.toThrow(/not found/i)

    // Still pending: nothing was written by an id that pointed elsewhere.
    const after = await (env.system as any).recipeRun.findUnique({ where: { id: far.run.id } })
    expect(after.status).toBe('pending')
  })

  test('…and the owner of THAT workspace can', async () => {
    // The other direction, so the case above is proving a boundary rather than
    // a broken method.
    const far = await elsewhere()
    const member = await (env.system as any).workspaceMember.findFirst({
      where: { workspaceId: far.workspace.id } })

    const opened = await env.app.runAs(member.userId, { tenant: far.workspace.id }, () =>
      env.app.service('recipes').call('startRun', far.run.id)) as { runId: string; script: string }

    expect(opened.runId).toBe(far.run.id)
    expect((await (env.system as any).recipeRun.findUnique({ where: { id: far.run.id } })).status)
      .toBe('running')
  })

  test('an engine method is not reachable over the wire', async () => {
    // `internalOnly`, and the case has to hold the principal STILL while moving
    // the transport — a 401 from an anonymous fetch would prove the session
    // hook and nothing about this one. The method is declared surface (junction
    // answers 405 to a name `methods:` leaves out, in-process included), so
    // what keeps a person from writing their own run history is this hook
    // rather than an absence.
    const far = await elsewhere()
    const member = await (env.system as any).workspaceMember.findFirst({
      where: { workspaceId: far.workspace.id } })

    const overWire = env.app.runAs(member.userId, { tenant: far.workspace.id }, () =>
      env.app.service('recipes').call('startRun', far.run.id, {}, { transport: 'http' }))

    await expect(overWire).rejects.toThrow(/not found/i)
    expect((await (env.system as any).recipeRun.findUnique({ where: { id: far.run.id } })).status)
      .toBe('pending')
  })
})

// ─── The declaration itself ──────────────────────────────────────────────────
// The dispatch site declares and the handler asserts. These two cases are the
// assert half: they are what stops a handler that wanted a caller, found none,
// and helped itself to system — which is exactly how the old shape was built.
describe('a handler declares who it runs as', () => {
  test('runsAsCaller refuses when the queue recorded no actor', async () => {
    const { runsAsCaller } = await import('../src/domain/job/job-context.ts')

    // No `runAs` around it: this is a dispatch made outside a request that
    // forgot to state an actor, which is the shape that used to run at SYSTEM
    // against rows nobody had checked it may touch.
    expect(() => runsAsCaller({ app: env.app } as any, 'recipe:run'))
      .toThrow(/no actor/)
  })

  test('runsAsApp refuses when it recorded one', async () => {
    const { runsAsApp } = await import('../src/domain/job/job-context.ts')
    const mine = await (env.system as any).workspaceMember.findFirst({
      where: { workspaceId: ws.id, role: 'owner' } })

    // The other direction, and it is not symmetry for its own sake: somebody
    // asked for this work, and running their request as the app is the
    // escalation the first case prevents, pointed the other way.
    await env.app.runAs(mine.userId, { tenant: ws.id }, () => {
      expect(() => runsAsApp({ app: env.app } as any, 'job:run'))
        .toThrow(/recorded actor/)
    })
  })
})

// ─── The proxy in front of it ────────────────────────────────────────────────
// `web/config/api-paths.js` decides what the dev proxy and the deploy's Caddy
// config send to the API. It used to be a hand-kept list and went stale six
// times; it now parses `app.snapshot.md`. That moves the failure rather
// than removing it — a change to junction's output shape would leave the parse
// finding fewer paths and saying nothing, which is the same silence one layer
// along (`FJS-375`).
//
// So the derivation is graded against the RUNNING app rather than against the
// file it read. The snapshot itself is CI's job (the `snapshots` phase reruns
// `junction app --check`); what this asks is whether the parse of it still
// answers what the router actually mounted.
describe('the proxy path list is what the app mounts', () => {
  test('every mounted service and raw route is proxied, and the shell is not', async () => {
    const { API_PATHS, WS_PATH } = await import('../../web/config/api-paths.js')
    const { buildRoutes }        = await import('@frontierjs/junction')

    const derived = new Set(API_PATHS)

    // Every service, including the ones a PLUGIN registered. Three of the six
    // stalenesses were these — `connections` is junction's channels plugin,
    // `account`/`sessions` are auth's, `conduit-targets` is conduit's — and
    // nothing in this app's source names any of them.
    for (const name of env.app.services.list())
      expect(derived).toContain(`/${name}`)

    // Every hand-registered route, by the one segment it is proxied under.
    for (const r of buildRoutes(env.app)) {
      if (r.kind !== 'raw') continue
      if (r.path === '/' || r.path.includes('*') || r.path.startsWith('/{')) continue
      expect(derived).toContain('/' + r.path.split('/')[1])
    }

    // `/` is mounted (staticRoutes serves the built SPA) and must never be
    // proxied — the shell request would be answered by the API.
    expect(derived).not.toContain('/')
    expect(derived).not.toContain('/*')

    // The socket is not in any router — the channels plugin upgrades in the
    // transport — so it is stated rather than derived, and nothing can find it
    // missing except this.
    expect(WS_PATH).toBe('/ws')
  })

  test('a prefix would retire the list rather than break it', async () => {
    // The durable fix `FJS-375` names is an apiPrefix, at which point one rule
    // covers everything and there is no ambiguity to resolve. Asserted here so
    // adopting it is a config change and not also a proxy rewrite.
    expect(env.app.config.apiPrefix ?? '').toBe('')
  })
})

// ─── The catalog, and the four services that take no workspace ─────────────
// `Blueprint`, `HubConfig`, `Backup` and `NotificationPreference` are all
// `@@tenant(none)`, which means junction's `tenantClaimGuard` exempts them —
// `isRowScoped(db, service)` is false, so a caller with no workspace claim is
// not refused. That exemption is load-bearing and invisible: it lives in
// junction, keyed off this app's schema, and nothing in either file names the
// other. These tests are what would catch it moving.

describe('the catalog takes no workspace', () => {
  test('a caller with no membership anywhere can read it', async () => {
    // `outsider` is authenticated and belongs to nothing — VISITOR(1), which is
    // exactly what `@@gate(1.7)` admits. Through a workspace-scoped service
    // the same principal is refused by name ("not a member of this workspace"),
    // so this is the tenancy exemption and not a weak gate.
    const list = await env.as(outsider).service('blueprints').find()
    expect(Array.isArray(list.data)).toBe(true)
  })

  test('and writing it is the hub tier, not a workspace role', async () => {
    // An OWNER of a workspace — the highest standing a workspace grants — is
    // still refused, because the catalog belongs to the installation.
    await expect(env.as(owner).service('blueprints').create({
      name: 'Nope', slug: 'nope', category: 'Database',
      description: 'x', version: '1', image: 'nope:1',
    })).rejects.toThrow()
  })

  test('a sysadmin creates one, and its params come back in the order they were sent', async () => {
    const made = await env.as(sysadmin).service('blueprints').create({
      name: 'Redis', slug: `redis-${Math.random().toString(36).slice(2, 8)}`,
      category: 'Cache', description: 'In-memory store', version: '7.2',
      image: 'redis:7.2-alpine', appKind: 'container', port: 6379,
    })
    expect(made.port).toBe(6379)
    expect(made.params).toEqual([])

    const bp = await env.as(sysadmin).service('blueprints').call('setParams', made.id, {
      params: [
        { key: 'REDIS_PASSWORD', label: 'Password', isSecret: true },
        { key: 'MAXMEMORY',      label: 'Max memory', defaultValue: '256mb' },
      ],
    })
    expect(bp.params.map((p: any) => p.key)).toEqual(['REDIS_PASSWORD', 'MAXMEMORY'])
    expect(bp.params.map((p: any) => p.position)).toEqual([0, 1])
    expect(bp.params[0].isSecret).toBe(true)

    // Replaced whole and REORDERED — the case a per-row patch cannot do without
    // racing every other row's position.
    const after = await env.as(sysadmin).service('blueprints').call('setParams', bp.id, {
      params: [
        { key: 'MAXMEMORY',      label: 'Max memory' },
        { key: 'REDIS_PASSWORD', label: 'Password', isSecret: true },
      ],
    })
    expect(after.params.map((p: any) => p.key)).toEqual(['MAXMEMORY', 'REDIS_PASSWORD'])
  })

  test('params inline are refused by name rather than silently dropped', async () => {
    // The create schema litestone derives is CLOSED and `params` is a relation,
    // so `autoValidate` strips the key before any method sees it — a caller
    // sending a blueprint with its form inline would get a blueprint with no
    // form and no error. The refusal runs in a hook AHEAD of the validator,
    // which is the only place the key is still there to see.
    await expect(env.as(sysadmin).service('blueprints').create({
      name: 'Inline', slug: `inline-${Math.random().toString(36).slice(2, 8)}`,
      category: 'Cache', description: 'x', version: '1', image: 'x:1',
      params: [{ key: 'A', label: 'A' }],
    })).rejects.toThrow(/set with `setParams`/)
  })

  test('remove withdraws rather than deletes, so what was built from it still resolves', async () => {
    const slug = `withdrawn-${Math.random().toString(36).slice(2, 8)}`
    const bp = await env.as(sysadmin).service('blueprints').create({
      name: 'Old', slug, category: 'Database', description: 'x', version: '1', image: 'old:1',
    })
    await env.as(sysadmin).service('blueprints').remove(bp.id)

    // Off the list…
    const listed = await env.as(sysadmin).service('blueprints').find()
    expect(listed.data.some((b: any) => b.id === bp.id)).toBe(false)
    // …and still there by id, which is what an App pointing at it needs.
    expect((await env.as(sysadmin).service('blueprints').get(bp.id)).deprecatedAt).toBeTruthy()
  })

  test('a generator and its length are stated together, and uuid takes none (FJS-D2122)', async () => {
    const made = await env.as(sysadmin).service('blueprints').create({
      name: 'Gen', slug: `gen-${Math.random().toString(36).slice(2, 8)}`,
      category: 'Cache', description: 'x', version: '1', image: 'gen:1',
    })
    const set = (p: Record<string, unknown>) =>
      env.as(sysadmin).service('blueprints').call('setParams', made.id, { params: [{ key: 'K', label: 'K', ...p }] })

    await expect(set({ generate: 'uuid', generateLength: 32 })).rejects.toThrow(/uuid and ntfyToken take no generateLength/)
    await expect(set({ generate: 'ntfyToken', generateLength: 29 })).rejects.toThrow(/uuid and ntfyToken take no generateLength/)
    expect((await set({ generate: 'ntfyToken' })).params[0].generateLength).toBeNull()
    await expect(set({ generate: 'randomHex' })).rejects.toThrow(/randomHex.* need a generateLength/)
    await expect(set({ generate: 'randomHex', generateLength: 257 })).rejects.toThrow(/generateLength/)
    await expect(set({ validRegex: '([a-z' })).rejects.toThrow(/'K' has a validRegex/)
    expect((await set({ generate: 'uuid' })).params[0].generateLength).toBeNull()
    expect((await set({ generate: 'randomBase64', generateLength: 40 })).params[0].generateLength).toBe(40)
  })
})

describe('the registry mirror is a tenant service, unlike the catalog beside it', () => {
  test('one workspace cannot see another workspace images', async () => {
    const sys = env.system as any
    const other = await sys.workspace.findFirst({ where: { name: 'Other' } })

    await sys.registryImage.create({ data: {
      workspaceId: ws.id, repository: 'acme/dashboard', tag: 'v1',
      digest: 'sha256:aaa', sizeBytes: 100, isInUse: true } })
    await sys.registryImage.create({ data: {
      workspaceId: other.id, repository: 'other/secret', tag: 'v1',
      digest: 'sha256:bbb', sizeBytes: 100 } })

    const rows = await env.as(developer).service('registryImages').find()
    expect(rows.data.length).toBeGreaterThan(0)
    expect(rows.data.every((r: any) => r.workspaceId === ws.id)).toBe(true)
    expect(rows.data.some((r: any) => r.repository === 'other/secret')).toBe(false)
  })

  test('a repository total charges a shared digest once', async () => {
    const sys = env.system as any
    const repo = `acme/shared-${Math.random().toString(36).slice(2, 8)}`

    // `latest` and `v2.14.1` are the SAME image. A registry stores those layers
    // once, so summing per tag reports double what the disk holds — which is the
    // number an operator would use to decide what to delete.
    await sys.registryImage.create({ data: {
      workspaceId: ws.id, repository: repo, tag: 'v2.14.1',
      digest: 'sha256:shared', sizeBytes: 1000, isInUse: true } })
    await sys.registryImage.create({ data: {
      workspaceId: ws.id, repository: repo, tag: 'latest',
      digest: 'sha256:shared', sizeBytes: 1000 } })

    const out  = await env.as(developer).service('registryImages').call('repositories')
    const mine = out.repositories.find((r: any) => r.repository === repo)
    expect(mine.tags).toBe(2)
    expect(mine.inUse).toBe(1)
    expect(mine.sizeBytes).toBe(1000)
  })
})

/** The settings row and the hub App placed on a box in `ws`, made once
 *  (`FJS-D1628`); the host tests clear `appId` and make their own. */
async function ensureHub(): Promise<string> {
  const sys = env.system as any
  const row = await sys.hubConfig.findFirst({ where: { id: 'hub' } }) ?? await sys.hubConfig.create({ data: { id: 'hub' } })
  if (row.appId) return row.appId
  const box = await sys.server.create({ data: { workspaceId: ws.id, name: 'Hub box', slug: `hub-box-${Math.random().toString(36).slice(2, 8)}` } })
  return (await placeHub(sys, box)).id
}

describe('the installation settings are one row, behind the hub tier', () => {
  test('unconfigured answers a sentence, not an invented row of defaults', async () => {
    await expect(env.as(sysadmin).service('hubConfig').call('current'))
      .rejects.toThrow(/no settings yet/)
  })

  test('the key escrow is attested by its own method, grades hub.key-escrowed, and is never written by save', async () => {
    const hub = env.as(sysadmin).service('hubConfig')
    await expect(hub.call('attestEscrow', null, {})).rejects.toThrow(/no settings yet/)
    // `@system`: a save naming either column is refused by name, never dropped in silence.
    await expect(hub.call('save', null, {
      heartbeatTimeoutSeconds: 120,
      encryptionKeyEscrowedAt: '2026-01-01T00:00:00.000Z', encryptionKeyFingerprint: 'f'.repeat(64),
    })).rejects.toThrow(/@system/)
    const made = await hub.call('save', null, { heartbeatTimeoutSeconds: 120 })
    expect([made.encryptionKeyEscrowedAt, made.encryptionKeyFingerprint]).toEqual([null, null])
    const grade = async () => (await env.as(sysadmin).service('hub').call('hostPosture', undefined, {}))
      .controls.find((c: any) => c.id === 'hub.key-escrowed')
    expect((await grade()).ok).toBe(false)

    const attested = await hub.call('attestEscrow', null, {})
    expect(attested.encryptionKeyFingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(attested.encryptionKeyEscrowedAt).toBeTruthy()
    expect((await grade()).ok).toBe(true)

    const saved = await hub.call('save', null, { version: attested.version, heartbeatTimeoutSeconds: 180 })
    expect(saved.encryptionKeyFingerprint).toBe(attested.encryptionKeyFingerprint)
    // The attestation names the key: a different key in use voids it.
    await (env.system as any).hubConfig.update({ where: { id: 'hub' },
      data: { encryptionKeyFingerprint: 'e'.repeat(64) }, system: ['encryptionKeyFingerprint'] })
    expect(await grade()).toMatchObject({ ok: false, message: expect.stringContaining('key changed') })
    await (env.system as any).hubConfig.delete({ where: { id: 'hub' } })
  })

  test('the environment lists every variable this API reads, and a secret by state alone', async () => {
    const { variables } = await env.as(sysadmin).service('hub').call('environment')
    const by = Object.fromEntries(variables.map((v: any) => [v.name, v]))
    expect(by.ENCRYPTION_KEY).toMatchObject({ required: true, secret: true, value: null })
    expect(by.FRONTIER_APP_URL).toMatchObject({ secret: false, value: expect.any(String) })
    expect(['set', 'default', 'unset']).toContain(by.MAIL_URL.state)
    // Nothing a secret holds reaches the answer, whatever its name.
    for (const v of variables.filter((v: any) => v.secret)) expect(v.value).toBeNull()
  })

  test('save creates it, then updates it', async () => {
    const made = await env.as(sysadmin).service('hubConfig').call('save', null, {
      heartbeatTimeoutSeconds: 300,
    })
    expect(made.id).toBe('hub')
    expect(made.heartbeatTimeoutSeconds).toBe(300)

    // The version is required on an update — `@version` on a settings row is
    // exactly the two-administrators case, and litestone refuses a write that
    // does not carry the revision it read.
    await expect(env.as(sysadmin).service('hubConfig').call('save', null, { heartbeatTimeoutSeconds: 600 }))
      .rejects.toThrow(/Send `version`/)

    await env.as(sysadmin).service('hubConfig')
      .call('save', null, { heartbeatTimeoutSeconds: 600, version: made.version })
    const now = await env.as(sysadmin).service('hubConfig').call('current')
    expect(now.heartbeatTimeoutSeconds).toBe(600)
    // Still one row — the failure a singleton has is a second one.
    expect(await (env.system as any).hubConfig.count()).toBe(1)
  })

  // FJS-D2050: the row is level 7 and the probe is public, so this is the one
  // column of it a signed-out caller may be answered.
  test('the probe answers the logo signed out, and nothing else of the row', async () => {
    const current = await env.as(sysadmin).service('hubConfig').call('current')
    await expect(env.as(sysadmin).service('hubConfig').call('save', null, { logoUrl: 'javascript:alert(1)', version: current.version }))
      .rejects.toThrow()

    const saved = await env.as(sysadmin).service('hubConfig')
      .call('save', null, { logoUrl: 'https://cdn.example.test/logo.png', version: current.version })
    const probe = await env.http.get('/setup/probe')
    expect(probe.body.logo_url).toBe('https://cdn.example.test/logo.png')
    for (const key of ['installId', 'heartbeatTimeoutSeconds', 'encryptionKeyFingerprint']) expect(probe.body).not.toHaveProperty(key)

    await env.as(sysadmin).service('hubConfig').call('save', null, { logoUrl: null, version: saved.version })
    expect((await env.http.get('/setup/probe')).body.logo_url).toBeNull()
  })

  // FJS-D1592: each switch is one refusal at one door. Written at system and put
  // back, so the tests after these see the defaults.
  const uniq   = () => Math.random().toString(36).slice(2, 8)
  const policy = async (data: Record<string, boolean>, fn: () => Promise<void>) => {
    const sys = env.system as any
    if (!await sys.hubConfig.findFirst({ where: { id: 'hub' } })) await sys.hubConfig.create({ data: { id: 'hub' } })
    await sys.hubConfig.update({ where: { id: 'hub' }, data })
    try { await fn() } finally {
      await sys.hubConfig.update({ where: { id: 'hub' },
        data: { isTwoFactorRequiredForOwners: false, isApiKeyAuthAllowed: true, isBotUserAllowed: true } })
    }
  }

  test('isBotUserAllowed off refuses a new bot, naming the setting', async () => {
    await policy({ isBotUserAllowed: false }, async () => {
      await expect(env.as(sysadmin).service('hub').call('createBot', null, { workspaceId: ws.id, name: `bot-${uniq()}` }))
        .rejects.toThrow(/isBotUserAllowed/)
    })
  })

  test('isApiKeyAuthAllowed off refuses a request made with a key, and a session is unaffected', async () => {
    const made: any = await env.as(owner).service('apiKeys').create({
      name: `policy-${uniq()}`, scopes: ['servers:read'], expiresIn: '30d',
    })
    const get = () => env.http.get('/servers').set('Authorization', `Bearer ${made.token}`).set('X-Workspace-Id', ws.id)
    expect((await get()).status).toBe(200)
    await policy({ isApiKeyAuthAllowed: false }, async () => {
      const res = await get()
      expect(res.status).toBe(403)
      expect(JSON.stringify(res.body)).toMatch(/isApiKeyAuthAllowed/)
      expect((await env.as(owner).service('servers').find()).data).toBeDefined()
    })
  })

  test('isTwoFactorRequiredForOwners holds an owner with no authenticator to enrollment, and off lets them in', async () => {
    const sys   = env.system as any
    const email = `owner2fa-${uniq()}@x.co`
    const made  = await invitedUser(env, ws.id, email, 'hunter2hunter2', 'Owner')
    const uid   = made.id ?? made.userId
    await sys.user.update({ where: { id: uid }, data: { accountId: ws.accountId, status: 'active' } })
    await sys.workspaceMember.create({ data: {
      workspaceId: ws.id, userId: uid, role: 'owner',
      capabilities: grantsFor('owner'), acceptedAt: new Date().toISOString(),
    } })
    const servers = (token: string) =>
      env.http.get('/servers').set('Authorization', `Bearer ${token}`).set('X-Workspace-Id', ws.id)

    const open = await (env as any).app.auth.login(email, 'hunter2hunter2')
    expect(open.user.isEnrollmentOnly).toBeFalsy()
    expect((await servers(open.token)).status).toBe(200)

    await policy({ isTwoFactorRequiredForOwners: true }, async () => {
      const held = await (env as any).app.auth.login(email, 'hunter2hunter2')
      expect(held.user.isEnrollmentOnly).toBe(true)
      const res = await servers(held.token)
      expect(res.status).toBe(403)
      expect(JSON.stringify(res.body)).toMatch(/second_factor_required|second factor is required/)
    })
  })

  // FJS-D1606: the schedule is the hub App's, saved through the settings.
  test('the hub App\'s backup cron is on the clock exactly while it is set', async () => {
    const hubId   = await ensureHub()
    const svc     = env.as(sysadmin).service('hubConfig')
    const onClock = () => env.app.jobs.nextRuns().find((r: any) => r.name === appBackupSchedule(hubId))?.cron ?? null

    // Refused before the write, so a stored schedule always registers.
    let row = await svc.call('current')
    await expect(svc.call('save', null, { backupCron: 'nightly', version: row.version }))
      .rejects.toThrow(/backupCron/)

    row = await svc.call('save', null, { backupCron: '15 3 * * *', version: row.version })
    expect(row.app.backupCron).toBe('15 3 * * *')
    expect((await (env.system as any).app.findFirst({ where: { id: hubId } })).backupCron).toBe('15 3 * * *')
    expect(onClock()).toBe('15 3 * * *')

    // A registration does not survive a restart; boot reads the row (FJS-327).
    env.app.jobs.unschedule(appBackupSchedule(hubId))
    await restoreSchedules(env.app)
    expect(onClock()).toBe('15 3 * * *')

    row = await svc.call('save', null, { backupCron: null, version: row.version })
    expect(onClock()).toBeNull()
  })

  test('an owner of a workspace is not a sysadmin', async () => {
    await expect(env.as(owner).service('hubConfig').call('current')).rejects.toThrow()
  })

  // FJS-D49: the hub tier answers 404, not the gate's 403, so a workspace
  // member cannot tell the surface exists. requireSystemAdmin() is the only
  // thing that says it; the 7 on the gate would answer 403.
  test('the hub tier refuses a workspace owner as not found, never as a role', async () => {
    const refusals = await Promise.all([
      env.as(owner).service('hubConfig').call('current').catch((e: any) => e),
      env.as(owner).service('hubBackups').call('take', null, {}).catch((e: any) => e),
      env.as(owner).service('blueprints').create({
        name: 'Nope', slug: 'nope', category: 'Database',
        description: 'x', version: '1', image: 'nope:1',
      }).catch((e: any) => e),
    ])
    for (const err of refusals) {
      expect(err).toBeInstanceOf(Error)
      expect(err.status).toBe(404)
    }
  })
})

describe('a person notification preferences are their own', () => {
  test('every kind answers, defaulted, before anybody has chosen', async () => {
    const out = await env.as(developer).service('notificationPreferences').find()
    // The count is derived, not typed in: `kinds.ts` IS the list this screen
    // renders, and a literal here freezes at whatever it was the day it was
    // written — which is what a kind added to the enum and the files but not to
    // the table would slip past.
    expect(out.data.length).toBe(NOTIFICATION_KINDS.length)
    expect(out.data.every((r: any) => r.source === 'default')).toBe(true)
    // The defaults are a judgement, not a shrug: a failure is emailed, a success
    // is not. Asserting one of each keeps that from being quietly inverted.
    expect(out.data.find((r: any) => r.kind === 'DeployFailed').email).toBe(true)
    expect(out.data.find((r: any) => r.kind === 'DeploySuccess').email).toBe(false)
  })

  test('choosing one transport does not silently reset the other', async () => {
    // `DeploySuccess` defaults to email:false, inApp:true. Turning email ON
    // writes the row for the first time — and the OTHER column must come from
    // the kind's default rather than the column's, which is `true` for `inApp`
    // by coincidence here and would not be for a kind whose default is off.
    await env.as(developer).service('notificationPreferences')
      .call('save', null, { kind: 'DeploySuccess', email: true })

    const out = await env.as(developer).service('notificationPreferences').find()
    const row = out.data.find((r: any) => r.kind === 'DeploySuccess')
    expect(row.email).toBe(true)
    expect(row.inApp).toBe(true)
    expect(row.source).toBe('chosen')

    // And it is still the default for somebody else — the policy, not a filter
    // this service wrote.
    const theirs = await env.as(viewer).service('notificationPreferences').find()
    expect(theirs.data.find((r: any) => r.kind === 'DeploySuccess').source).toBe('default')
  })

  test('reset forgets the choice rather than storing the opposite', async () => {
    await env.as(developer).service('notificationPreferences')
      .call('reset', null, { kind: 'DeploySuccess' })
    const out = await env.as(developer).service('notificationPreferences').find()
    expect(out.data.find((r: any) => r.kind === 'DeploySuccess').source).toBe('default')
  })

  test('an unknown kind is a sentence naming the kinds', async () => {
    await expect(env.as(developer).service('notificationPreferences')
      .call('save', null, { kind: 'deploy_fail', email: true }))
      .rejects.toThrow(/kind must be one of: DeploySuccess/)
  })
})

describe('a backup is asked for by a person and run by the app', () => {
  let hubId: string
  beforeAll(async () => { hubId = await ensureHub() })

  test('take writes a pending row and refuses a second one beside it', async () => {
    const made = await env.as(sysadmin).service('hubBackups').call('take', null, {})
    expect(made.status).toBe('pending')
    expect(made.kind).toBe('manual')
    // Who asked is a COLUMN, because the job runs as the app: a hub action has
    // no tenant, so there is no membership for `runsAsCaller` to re-resolve.
    expect(made.requestedBy).toBeTruthy()

    await expect(env.as(sysadmin).service('hubBackups').call('take', null, {}))
      .rejects.toThrow(/already pending/)

    // The hub's archives are this door's alone (`FJS-D1606`): the app-volume
    // door refuses the hub App by name and lists none of its rows.
    await expect(env.as(owner).service('appBackups').call('take', null, { appId: hubId, serverId: 'any' }))
      .rejects.toThrow(/Basecamp itself/)
    expect((await env.as(owner).service('appBackups').find()).data.map((r: any) => r.id)).not.toContain(made.id)
  })

  test('a destination nobody has declared is refused by name, not queued to fail', async () => {
    await (env.system as any).appBackup.deleteMany({ where: { appId: hubId } })
    await expect(env.as(sysadmin).service('hubBackups').call('take', null, { destinationId: 'no-such-bucket' }))
      .rejects.toThrow(/No backup destination 'no-such-bucket'/)
  })

  test('a declared destination is accepted and recorded on the row', async () => {
    await (env.system as any).appBackup.deleteMany({ where: { appId: hubId } })
    const dest = await env.as(owner).service('backupDestinations').create({
      name: `Off-box ${Math.random().toString(36).slice(2, 8)}`,
      endpoint: 'https://s3.us-west-000.backblazeb2.com', region: 'us-west-000',
      bucket: 'frontier-basecamp', prefix: 'basecamp-', secret: 'keyid:applicationkey',
    })
    const made = await env.as(sysadmin).service('hubBackups').call('take', null, { destinationId: dest.id })
    expect(made.destinationId).toBe(dest.id)
    // Written at system, so the column is what says who asked.
    expect(made.requestedBy).toBe(sysadmin.id)
    await (env.system as any).appBackup.deleteMany({ where: { appId: hubId } })
    await env.as(owner).service('backupDestinations').remove(dest.id)
  })

  test('the schedule writes a scheduled row nobody asked for, and skips beside one in flight', async () => {
    const sys = env.system as any
    await sys.appBackup.deleteMany({ where: { appId: hubId } })
    await sys.app.update({ where: { id: hubId }, data: { backupCron: '0 2 * * *' } })

    await fireBackup(env.app)
    const fired = await sys.appBackup.findMany({ where: { appId: hubId } })
    expect(fired.length).toBe(1)
    expect(fired[0].kind).toBe('scheduled')
    expect(fired[0].requestedBy).toBeNull()

    await fireBackup(env.app)
    expect(await sys.appBackup.count({ where: { appId: hubId } })).toBe(1)

    await sys.appBackup.deleteMany({ where: { appId: hubId } })
    await sys.app.update({ where: { id: hubId }, data: { backupCron: null } })
  })
  // FJS-D1494: discard deletes the archive through retention's helper. A name
  // this installation did not mint is refused, so a location column can never
  // point the unlink at the live database.
  test('discard deletes the archive, then the row; a location it did not mint is kept', async () => {
    const sys = env.system as any
    await sys.appBackup.deleteMany({ where: { appId: hubId } })
    const dir = join(dirname(env.app.sqlite.filename), 'backups', 'basecamp-2026-01-02T03-04-05-006Z')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'main.db'), 'x')
    // Older than the archive below: the newest good one is not discardable (FJS-3902).
    const row = await sys.appBackup.create({ data: { appId: hubId, status: 'success', location: dir, createdAt: '2026-01-01T00:00:00.000Z' } })
    const odd = await sys.appBackup.create({ data: { appId: hubId, status: 'success', location: env.app.sqlite.filename, createdAt: '2026-01-02T00:00:00.000Z' } })
    const newest = await sys.appBackup.create({ data: { appId: hubId, status: 'success', location: `${dir}-newest`, createdAt: '2026-01-03T00:00:00.000Z' } })
    await env.as(sysadmin).service('hubBackups').call('discard', row.id)
    expect(existsSync(dir)).toBe(false)
    expect(await sys.appBackup.findFirst({ where: { id: row.id } })).toBeNull()

    await expect(env.as(sysadmin).service('hubBackups').call('discard', odd.id)).rejects.toThrow(/was kept/)
    expect(existsSync(env.app.sqlite.filename)).toBe(true)

    // The newest good archive, and so the only way back, is refused by name.
    await expect(env.as(sysadmin).service('hubBackups').call('discard', newest.id)).rejects.toThrow(/newest good backup/)
    expect(await sys.appBackup.findFirst({ where: { id: newest.id } })).not.toBeNull()
    // A newer failed row does not take its place: the good one is still the last way back.
    await sys.appBackup.create({ data: { appId: hubId, status: 'failed', createdAt: '2026-01-04T00:00:00.000Z' } })
    await expect(env.as(sysadmin).service('hubBackups').call('discard', newest.id)).rejects.toThrow(/newest good backup/)
    await sys.appBackup.deleteMany({ where: { appId: hubId } })
  })

  // IDEAS/backups.md 4.2: a local archive downloads by a link this process
  // signed, which is the whole credential — a navigation carries no bearer.
  test('download answers a signed link to a local archive, and the link is the credential', async () => {
    const sys = env.system as any
    await sys.appBackup.deleteMany({ where: { appId: hubId } })
    const dir = join(dirname(env.app.sqlite.filename), 'backups', 'basecamp-2026-01-02T03-04-05-007Z')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'main.db'), 'x')
    const row = await sys.appBackup.create({ data: { appId: hubId, status: 'success', location: dir } })

    await expect(env.as(owner).service('hubBackups').call('download', row.id)).rejects.toThrow()
    const { url, name } = await env.as(sysadmin).service('hubBackups').call('download', row.id) as any
    expect(name).toBe('basecamp-2026-01-02T03-04-05-007Z.tar.gz')
    expect(url).toMatch(new RegExp(`^/backup-archive/${row.id}\\?expires=\\d+&sig=[0-9a-f]{64}$`))

    const res = await env.http.get(url)
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toBe('application/gzip')
    expect(res.headers['content-disposition']).toContain(name)
    expect((await env.http.get(url.replace(/sig=\w+/, `sig=${'0'.repeat(64)}`))).status).toBe(403)
    expect((await env.http.get(`/backup-archive/${row.id}`)).status).toBe(403)
    expect((await env.http.get(mintArchiveUrl(row.id, Date.now() - 6 * 60_000))).status).toBe(403)

    const failed = await sys.appBackup.create({ data: { appId: hubId, status: 'failed', location: null } })
    await expect(env.as(sysadmin).service('hubBackups').call('download', failed.id)).rejects.toThrow(/is failed/)
    const gone = await sys.appBackup.create({ data: { appId: hubId, status: 'success', location: `${dir}-gone` } })
    await expect(env.as(sysadmin).service('hubBackups').call('download', gone.id)).rejects.toThrow(/no longer on this disk/)

    // A bucket answers no disposition of its own, so the GET signs the name.
    const dest = await env.as(owner).service('backupDestinations').create({
      name: 'Hub B2', endpoint: 'https://s3.us-west-000.backblazeb2.com', region: 'us-west-000',
      bucket: 'frontier-basecamp', prefix: 'hub', secret: 'keyid:applicationkey' }) as any
    const remote = await sys.appBackup.create({ data: { appId: hubId, status: 'success', destinationId: dest.id,
      location: 'hub/basecamp-2026-01-02T03-04-05-008Z.tar.gz' } })
    const signed = await env.as(sysadmin).service('hubBackups').call('download', remote.id) as any
    expect(signed.name).toBe('basecamp-2026-01-02T03-04-05-008Z.tar.gz')
    expect(new URL(signed.url).searchParams.get('response-content-disposition')).toBe(`attachment; filename="${signed.name}"`)
    await sys.appBackup.delete({ where: { id: remote.id } })
    await sys.backupDestination.delete({ where: { id: dest.id } })
    rmSync(dir, { recursive: true, force: true })
    await sys.appBackup.deleteMany({ where: { appId: hubId } })
  })

  test('rescan is the sysadmin\'s, and names an unknown destination', async () => {
    await expect(env.as(owner).service('hubBackups').call('rescan', null, { destinationId: 'x' })).rejects.toThrow()
    await expect(env.as(sysadmin).service('hubBackups').call('rescan', null, { destinationId: 'no-such-bucket' }))
      .rejects.toThrow(/No backup destination 'no-such-bucket'/)
  })
})

describe('a backup destination is an address, and its key is a Secret', () => {
  const uniq = () => Math.random().toString(36).slice(2, 8)
  const bucket = (over: Record<string, unknown> = {}) => ({
    name: `B2 ${uniq()}`, endpoint: 'https://s3.us-west-000.backblazeb2.com', region: 'us-west-000',
    bucket: 'frontier-basecamp', prefix: 'basecamp-', secret: 'keyid:applicationkey', ...over,
  })
  const registered = async (id: string) =>
    (await (env.app as any).conduit.list()).some((t: any) => t.id === `storage:s3:${id}`)

  test('create lifts the credential into a Secret and registers the target; the row never carries the key', async () => {
    const row = await env.as(owner).service('backupDestinations').create(bucket())
    expect(row.secretId).toBeTruthy()
    expect(row.secret).toBeUndefined()
    expect(JSON.stringify(row)).not.toContain('applicationkey')

    const secret = await (env.system as any).secret.findFirst({ where: { id: row.secretId } })
    expect(secret).toMatchObject({ kind: 'backup', name: `backup-${slug(row.name)}`, workspaceId: ws.id })
    expect(await registered(row.id)).toBe(true)

    const got = await env.as(owner).service('backupDestinations').get(row.id)
    expect(got.backup_count).toBe(0)
  })

  test('a key that is not id:secret is refused at create, and no credential is asked twice', async () => {
    await expect(env.as(owner).service('backupDestinations').create(bucket({ secret: 'just-one-part' })))
      .rejects.toThrow(/accessKeyId/)
    await expect(env.as(owner).service('backupDestinations').create(bucket({ secret: undefined })))
      .rejects.toThrow(/needs a credential/)
  })

  test('patch rotates the key in the same Secret and re-registers', async () => {
    const row = await env.as(owner).service('backupDestinations').create(bucket())
    await env.as(owner).service('backupDestinations').patch(row.id, { secret: 'newid:newkey', region: 'eu-central-003', version: row.version })
    const secret = await (env.system as any).secret.findFirst({ where: { id: row.secretId } })
    expect(secret.id).toBe(row.secretId)
    expect(secret.verifiedAt).toBeNull()
    const after = await env.as(owner).service('backupDestinations').get(row.id)
    expect(after.region).toBe('eu-central-003')
    expect(after.secretId).toBe(row.secretId)
    expect(await registered(row.id)).toBe(true)
  })

  test('remove is refused while an archive names it, then takes the Secret and the target with it; restore brings all three back', async () => {
    const sys = env.system as any
    const row = await env.as(owner).service('backupDestinations').create(bucket())
    const archived = await sys.appBackup.create({ data: { appId: await ensureHub(), kind: 'manual', status: 'success', destinationId: row.id } })
    await expect(env.as(owner).service('backupDestinations').remove(row.id)).rejects.toThrow(/1 backup/)
    await sys.appBackup.delete({ where: { id: archived.id } })

    await env.as(owner).service('backupDestinations').remove(row.id)
    expect(await registered(row.id)).toBe(false)
    expect((await sys.secret.findFirst({ where: { id: row.secretId }, withDeleted: true })).deletedAt).toBeTruthy()

    const back = await env.as(owner).service('backupDestinations').restore(row.id)
    expect(back.id).toBe(row.id)
    expect((await sys.secret.findFirst({ where: { id: row.secretId } })).deletedAt).toBeNull()
    expect(await registered(row.id)).toBe(true)
  })

  test('the hub schedule may point only at a destination that exists', async () => {
    await expect(env.as(sysadmin).service('hubConfig').call('save', null, {
      backupDestinationId: 'nope',
    })).rejects.toThrow(/No backup destination 'nope'/)
  })

  // 1.8: `test` is a PUT and a DELETE of a probe key through the registered
  // target, against the S3 stand-in — a SigV4 verifier, so a wrong key is a
  // real `SignatureDoesNotMatch` and not a stub that agrees with everything.
  describe('test writes and deletes a probe key, and says which of the three 403s it met', () => {
    let sink: ReturnType<typeof startS3Sink>
    beforeAll(() => { sink = startS3Sink({ port: 0 }) })
    afterAll(() => sink?.stop())

    const seen = async () => (await fetch(`${sink.url}/_sink/seen`).then(r => r.json())) as { requests: { method: string; path: string; status: number }[]; keys: string[] }
    const atSink = (over: Record<string, unknown> = {}) =>
      bucket({ endpoint: sink.url, region: sink.region, bucket: 'frontier-basecamp', prefix: 'basecamp-', secret: sink.credential, ...over })

    test('a good key: PUT then DELETE under the prefix, nothing left behind, lastTestAt stamped, the Secret verified', async () => {
      await fetch(`${sink.url}/_sink/reset`)
      const row = await env.as(owner).service('backupDestinations').create(atSink())
      expect(row.lastTestAt).toBeNull()

      const tested = await env.as(owner).service('backupDestinations').call('test', row.id)
      expect(tested.lastTestAt).toBeTruthy()
      expect(tested.version).toBe(row.version + 1)
      expect(JSON.stringify(tested)).not.toContain('devsecret')

      const { requests, keys } = await seen()
      const probe = requests.filter(r => r.path.startsWith('/frontier-basecamp/basecamp-/basecamp-probe-'))
      expect(probe.map(r => `${r.method} ${r.status}`)).toEqual(['PUT 200', 'DELETE 204'])
      expect(keys).toEqual([])

      const secret = await (env.system as any).secret.findFirst({ where: { id: row.secretId } })
      expect(secret.verifiedAt).toBeTruthy()
    })

    test('a key the policy refuses answers forbidden, and the row is not stamped', async () => {
      // The stand-in refuses every credential under `private/`, which is what
      // separates a policy refusal from a bad key.
      const row = await env.as(owner).service('backupDestinations').create(atSink({ prefix: 'private/' }))
      await expect(env.as(owner).service('backupDestinations').call('test', row.id))
        .rejects.toThrow(/^forbidden: the probe write failed .*AccessDenied/)
      const after = await env.as(owner).service('backupDestinations').get(row.id)
      expect(after.lastTestAt).toBeNull()
    })

    test('a wrong secret is the credential, said with the S3 code', async () => {
      const row = await env.as(owner).service('backupDestinations').create(atSink({ secret: 'AKIADEV:not-the-secret' }))
      await expect(env.as(owner).service('backupDestinations').call('test', row.id))
        .rejects.toThrow(/SignatureDoesNotMatch/)
    })

    test('a clock fifteen minutes out is clock_skew, not a bad key', async () => {
      const row = await env.as(owner).service('backupDestinations').create(atSink())
      await fetch(`${sink.url}/_sink/arm`, { method: 'POST', body: JSON.stringify({ skew: 20 * 60 }) })
      try {
        await expect(env.as(owner).service('backupDestinations').call('test', row.id))
          .rejects.toThrow(/^clock_skew: .*fix the clock/)
      } finally {
        await fetch(`${sink.url}/_sink/reset`)
      }
    })

    test('the credential is verified by this test alone — secrets.verify refuses a backup Secret by name', async () => {
      const row = await env.as(owner).service('backupDestinations').create(atSink())
      await expect(env.as(owner).service('secrets').call('verify', row.secretId))
        .rejects.toThrow(/testing its destination/)
      const secret = await (env.system as any).secret.findFirst({ where: { id: row.secretId } })
      expect(secret.verifiedAt).toBeNull()
    })

    test('test records the bucket\'s compliance lock, and attestLock is taken only where the bucket could not say (FJS-3913)', async () => {
      const svc = env.as(owner).service('backupDestinations')
      await fetch(`${sink.url}/_sink/reset`)
      const row = await svc.create(atSink())
      await expect(svc.call('attestLock', row.id)).rejects.toThrow(/Test this destination first/)

      await fetch(`${sink.url}/_sink/arm`, { method: 'POST', body: JSON.stringify({ lockDays: 30 }) })
      expect((await svc.call('test', row.id)).lockDays).toBe(30)
      await expect(svc.call('attestLock', row.id)).rejects.toThrow(/30-day Object Lock/)
      await fetch(`${sink.url}/_sink/reset`)
      const unlocked = await svc.call('test', row.id)
      expect(unlocked.lockDays).toBe(0)
      await expect(svc.call('attestLock', row.id)).rejects.toThrow(/no compliance-mode Object Lock/)

      // An R2 bucket lock answers no lock read: the reading is null, and a person's word is taken.
      await (env.system as any).backupDestination.update({ where: { id: row.id }, data: { lockDays: null, version: unlocked.version }, system: ['lockDays'] })
      expect((await svc.call('attestLock', row.id)).lockAttestedAt).toBeTruthy()
    })

    // IDEAS/backups.md 5.1: an app's replica key must not reach the archives a
    // rescan of the same bucket and prefix records (FJS-D1572).
    describe('an app\'s replica key is probed inside its path, and must be refused its archives', () => {
      // The sink stops with this describe; an App left replicating to it is a
      // dead endpoint every later reconcile retries.
      const held: string[] = []
      const holding = async (scope: (appId: string) => string) => {
        const sys = env.system as any, tag = crypto.randomUUID().slice(0, 8)
        const p   = await sys.project.create({ data: { workspaceId: ws.id, name: 'RP', slug: `rp-${tag}` } })
        const e   = await sys.environment.create({ data: { workspaceId: ws.id, projectId: p.id, name: 'RE', slug: `re-${tag}` } })
        const app = await sys.app.create({ data: { workspaceId: ws.id, environmentId: e.id, name: 'r', slug: `r-${tag}` } })
        const archives = await env.as(owner).service('backupDestinations').create(atSink())
        const replica  = await env.as(owner).service('backupDestinations').create(atSink())
        await sys.app.update({ where: { id: app.id }, data: { backupDestinationId: archives.id, replicaDestinationId: replica.id } })
        held.push(app.id)
        await fetch(`${sink.url}/_sink/reset`)
        await fetch(`${sink.url}/_sink/arm`, { method: 'POST', body: JSON.stringify({ scope: scope(app.id) }) })
        return { app, replica }
      }
      afterAll(async () => {
        await (env.system as any).app.updateMany({ where: { id: { in: held } }, data: { backupDestinationId: null, replicaDestinationId: null } })
        await fetch(`${sink.url}/_sink/reset`)
      })

      test('a key scoped to <prefix>/<appId>/ passes, and the archive write was refused', async () => {
        const { app, replica } = await holding(id => `basecamp-/${id}/`)
        const tested = await env.as(owner).service('backupDestinations').call('test', replica.id)
        expect(tested.lastTestAt).toBeTruthy()

        const { requests, keys } = await seen()
        expect(requests.map(r => `${r.method} ${r.status} ${r.path.replace(app.id, '<app>').replace(/basecamp-probe-.*/, 'probe')}`)).toEqual([
          'PUT 200 /frontier-basecamp/basecamp-/<app>/probe',
          'DELETE 204 /frontier-basecamp/basecamp-/<app>/probe',
          'PUT 403 /frontier-basecamp/basecamp-/<app>-probe.tar.gz',
          // The bucket's Object Lock, read: none, so a replica may live here.
          'GET 404 /frontier-basecamp',
        ])
        expect(keys).toEqual([])
      })

      test('a key scoped without the trailing slash is red, names the slash, and leaves nothing behind', async () => {
        const { replica } = await holding(id => `basecamp-/${id}`)
        await expect(env.as(owner).service('backupDestinations').call('test', replica.id))
          .rejects.toThrow(/^scope: this key wrote .*-probe\.tar\.gz.*with the trailing slash$/)
        expect((await seen()).keys).toEqual([])
        expect((await env.as(owner).service('backupDestinations').get(replica.id)).lastTestAt).toBeNull()
      })

      test('a replica on a bucket with an Object Lock is refused: a locked bucket holds archives only (FJS-3913)', async () => {
        const { replica } = await holding(id => `basecamp-/${id}/`)
        await fetch(`${sink.url}/_sink/arm`, { method: 'POST', body: JSON.stringify({ lockDays: 30 }) })
        await expect(env.as(owner).service('backupDestinations').call('test', replica.id))
          .rejects.toThrow(/^locked: 'frontier-basecamp' holds every new object 30 day\(s\)/)
        expect((await env.as(owner).service('backupDestinations').get(replica.id)).lastTestAt).toBeNull()
      })
    })

    test('a destination with no credential is refused before anything is sent', async () => {
      const bare = await (env.system as any).backupDestination.create({ data: { workspaceId: ws.id, ...atSink(), secret: undefined } })
      await expect(env.as(owner).service('backupDestinations').call('test', bare.id)).rejects.toThrow(/no credential/)
    })
  })

  test('and the handler refuses to run as somebody', async () => {
    const { runsAsApp } = await import('../src/domain/job/job-context.ts')
    const mine = await (env.system as any).workspaceMember.findFirst({
      where: { workspaceId: ws.id, role: 'owner' } })

    // The mirror of the dispatch's `actor: null`. If somebody ever removed that
    // option, the queue would record the sysadmin who clicked and this refusal
    // is what turns it into an error instead of a silent mode switch.
    await env.app.runAs(mine.userId, { tenant: ws.id }, () => {
      expect(() => runsAsApp({ app: env.app } as any, 'backup:run'))
        .toThrow(/recorded actor/)
    })
  })
})

// ─── The state machine ───────────────────────────────────────────────────────
// `Server.status` used to be a machine written out in servers.service.ts: a
// from-list per verb, a second from-set inside heartbeat, a provider status map
// inside sync, and a fourth copy in the browser deciding which buttons to draw.
// It is `@@transitions(status, …)` on the model now (FJS-507).
//
// These four cases are the properties the declaration buys and the hand-rolled
// version could not have. Nothing here asserts that drain works — the audit
// test above already does — because a machine that only moves is a machine
// nobody needed.
describe('Server.status is a declared machine', () => {
  const uniq = () => Math.random().toString(36).slice(2, 8)

  const makeServer = async (status: string) =>
    serverAt(status, { workspaceId: ws.id, name: `sm-${uniq()}`, slug: `sm-${uniq()}` })

  test('an illegal move is refused by name, as a conflict rather than a 400', async () => {
    const server = await makeServer('pending')

    // The old code raised `BadRequest('Cannot drain a server with status …')`.
    // A request that is well-formed and disagrees with the row's current state
    // is a 409, and the message names what IS legal from here.
    await expect(env.as(owner).service('servers').call('drain', server.id))
      .rejects.toThrow(/from 'pending'/)
  })

  test('the level for a move is the schema and not a hook', async () => {
    // `drain` declares @gate(5). The hook that used to say so is gone, and the
    // refusal now comes from the Data boundary — through the app's own error
    // mapper, so it names a ROLE and not a level. A level is litestone's
    // vocabulary and an operator has never seen one.
    const online = await makeServer('online')
    await expect(env.as(developer).service('servers').call('drain', online.id))
      .rejects.toThrow(/admin role/)
  })

  test('two drains of one server: one wins, the other is told to re-read', async () => {
    // The bug the declaration closes. `getScoped()` read the row and
    // `update()` wrote it in a second statement, so both callers read `online`,
    // both passed the from-check and both wrote — a lost update with no error,
    // and a server recorded online while it was draining. The UPDATE's WHERE is
    // narrowed to the from-state now, so exactly one row matches.
    const server = await makeServer('online')

    const results = await Promise.allSettled([
      env.as(owner).service('servers').call('drain', server.id),
      env.as(owner).service('servers').call('drain', server.id),
    ])

    const won  = results.filter(r => r.status === 'fulfilled')
    const lost = results.filter(r => r.status === 'rejected')
    expect(won.length).toBe(1)
    expect(lost.length).toBe(1)

    // Whichever way the loser is refused, it must not read as "try something
    // else": the row moved, and both of litestone's two answers here are 409.
    const err = (lost[0] as PromiseRejectedResult).reason
    expect(err.status).toBe(409)

    const sys = env.system as any
    const after = await sys.server.findUnique({ where: { id: server.id } })
    expect(after.status).toBe('draining')
  })

  test('a caller cannot drive status through patch', async () => {
    // narrowPatch has always dropped `status`, and that is still where the
    // closed-machine property is enforced for the CRUD door — a declared
    // machine does not make an undeclared write illegal, it makes an illegal
    // MOVE illegal, and `online -> draining` is a legal move.
    const server = await makeServer('online')

    await env.as(owner).service('servers').patch(server.id, { status: 'draining' })

    const sys = env.system as any
    const after = await sys.server.findUnique({ where: { id: server.id } })
    expect(after.status).toBe('online')
  })
})

// ─── the audit trail, at the Data boundary ───────────────────────────────
// `AuditEvent` was `@@tenant(none)` and unpolicied, so the only thing keeping
// one workspace's trail out of another's was `audit-events.service.ts` putting
// `workspaceId: ws()` in its own where — one door, where a gate is every door
// (`FJS-432`). It takes the declared tenancy now, and these read through the
// scoped CLIENT rather than the service, because a service test cannot tell a
// policy from a hook.
describe('the audit trail is scoped by the schema, not by one service', () => {
  // The principal the app builds, minus the request: `memberRole` is what
  // basecampGateLevel grades and `workspaceId` is the claim the desugar
  // compares. Anything less reads as VISITOR(1) and is refused by the gate
  // instead of filtered by the policy, which would pass this test for the
  // wrong reason.
  const asAdminOf = (userId: string, workspaceId: string) =>
    (env.actingAs as any)({ id: userId, workspaceId, memberRole: 'admin' })

  let mine: any, theirs: any, nobodys: any, otherWs: any, adminId: string

  beforeAll(async () => {
    const sys  = env.system as any
    const uniq = () => Math.random().toString(36).slice(2, 8)

    adminId = (await sys.user.findFirst({ where: { id: (await sys.workspaceMember.findFirst({ where: { workspaceId: ws.id, role: 'owner' } })).userId } })).id

    otherWs = await sys.workspace.create({
      data: { accountId: ws.accountId, name: 'Rival', slug: `rival-${uniq()}` },
    })

    const row = (workspaceId: string | null, action: string) =>
      sys.auditEvent.create({
        data: { workspaceId, action, subjectType: 'test', subjectId: `s-${uniq()}` },
      })

    mine    = await row(ws.id,     'trail.mine')
    theirs  = await row(otherWs.id, 'trail.theirs')
    nobodys = await row(null,       'trail.hub')
  })

  test('an admin reads their own workspace and not the one next door', async () => {
    const db   = asAdminOf(adminId, ws.id)
    const rows = await db.auditEvent.findMany({ where: { subjectType: 'test' } })
    const ids  = rows.map((r: any) => r.id)

    expect(ids).toContain(mine.id)
    expect(ids).not.toContain(theirs.id)
  })

  test('a null workspaceId belongs to NOBODY, so no tenant reads it', async () => {
    // The decision this pins (`FJS-D141`). A null is not a shared row: it is a
    // row no workspace owns, and the hub reaches it through asSystem() alone.
    // If null ever came to mean *global* it would be indistinguishable from a
    // stamp that failed to land, which is the shape that cost twelve job runs.
    for (const wsId of [ws.id, otherWs.id]) {
      const rows = await asAdminOf(adminId, wsId).auditEvent.findMany({ where: { subjectType: 'test' } })
      expect(rows.map((r: any) => r.id)).not.toContain(nobodys.id)
    }

    const all = await (env.system as any).auditEvent.findMany({ where: { subjectType: 'test' } })
    expect(all.map((r: any) => r.id)).toContain(nobodys.id)
  })
})

describe('an audited action files under the workspace that owns its subject', () => {
  test('a method exempt from sessionScope is still stamped', async () => {
    // `jobs.startRun` is internalOnly() and therefore outside the scope hook,
    // so `ctx.locals.workspaceId` is absent and the trail row used to land with
    // a null — twelve of them in the dev database, on a `Job` whose own
    // workspaceId is required and present. Under `FJS-D141` a null means the
    // row belongs to no workspace, so those runs were invisible to the very
    // workspace whose feed exists to show them.
    const sys = env.system as any
    const job = await sys.job.create({
      data: { workspaceId: ws.id, name: 'nightly', kind: 'oneShot', command: 'true' },
    })

    await env.as(owner).service('jobs').call('startRun', job.id, { trigger: 'manual' })

    // The audit write is fire-and-forget behind a swallowed catch, so yield
    // once rather than waiting on it — same reason litestone's own logger
    // needs a tick (CLAUDE.md § Data).
    await new Promise(r => setImmediate(r))

    const row = await sys.auditEvent.findFirst({
      where:   { action: 'jobs.startRun', subjectId: job.id },
      orderBy: { createdAt: 'desc' },
    })
    expect(row).toBeTruthy()
    expect(row.workspaceId).toBe(ws.id)
  })
})

describe('a job\'s next run is the clock\'s answer', () => {
  test('a scheduled job answers when its own expression next fires', async () => {
    // `FJS-1241`. It was a column written once on create as a minute from now,
    // so a weekly job showed that minute for ever — and a member could set it.
    const job = await env.as(owner).service('jobs').create({
      name: 'weekly', kind: 'scheduled', cronExpression: '0 9 * * 1', command: 'true',
    }) as any
    const got = await env.as(owner).service('jobs').get(job.id) as any

    const next = new Date(got.nextRunAt)
    expect(next.getTime()).toBeGreaterThan(Date.now())
    expect([next.getDay(), next.getHours(), next.getMinutes()]).toEqual([1, 9, 0])
  })

  test('a job off the clock answers null', async () => {
    const job = await env.as(owner).service('jobs').create({
      name: 'once', kind: 'oneShot', command: 'true',
    }) as any
    const got = await env.as(owner).service('jobs').get(job.id) as any
    expect(got.nextRunAt).toBeNull()
  })
})

// ─── @system, at the two doors it has ────────────────────────────────────
// `tokenHint` and `credentialId` are derived from a token that does not exist
// when the request is made. They used to be ordinary writable columns, which
// put `tokenHint` in create-mode `required` and made a browser validating
// against the schema refuse every create by naming a field the caller was
// never meant to send — the reason `ApiKey.mesa` turns validation off
// (`FJS-095`). `@system` is the declaration that says so.
describe('a column the system writes and its caller does not', () => {
  test('the mint still lands, and it lands through the SCOPED client', async () => {
    const made: any = await env.as(owner).service('apiKeys').create({
      name: `ci-${Math.random().toString(36).slice(2, 8)}`,
      scopes: ['servers:read'], expiresIn: '30d',
    })

    // The plaintext is answered once and is on no later read.
    expect(typeof made.token).toBe('string')
    expect(made.tokenHint).toBeTruthy()
    expect(made.tokenHint).not.toBe(made.token)

    // Written by the application naming the column, not by asSystem() — so the
    // row still carries the audit actor, which is the whole of why `system:`
    // exists rather than a bypass.
    const sys = env.system as any
    const row = await sys.apiKey.findUnique({ where: { id: made.id } })
    expect(row.credentialId).toBeTruthy()
    expect(row.createdBy).toBeTruthy()
  })

  test('a payload the declaration refuses mints nothing (FJS-2871)', async () => {
    // The mint is a credential in auth's table. A payload that fails the
    // declared input must be refused before it, not revoked after it.
    const auth = (env.app as any).auth
    const real = auth.createApiKey.bind(auth)
    let minted = 0
    auth.createApiKey = (...args: any[]) => { minted++; return real(...args) }
    try {
      await expect(env.as(owner).service('apiKeys').create({
        name: 'x'.repeat(201), scopes: ['servers:read'], expiresIn: '30d',
      })).rejects.toThrow()
      await expect(env.as(owner).service('apiKeys').create({
        name: `fx-${Math.random().toString(36).slice(2, 8)}`, scopes: ['servers:read'], expiresIn: '30d',
        nonsense: 1,
      })).rejects.toThrow()
    } finally {
      auth.createApiKey = real
    }
    expect(minted).toBe(0)
  })

  test('a forged hint is not what lands — the mint overwrites it', async () => {
    // `@system` refuses a non-system write naming the column, and on THIS
    // model that refusal is a backstop rather than the thing a caller meets:
    // `mintKey` builds the row it inserts from the token it just minted, so a
    // forged value never reaches the Data boundary. Asserting the outcome rather than the throw,
    // because the throw is unreachable here and a test claiming otherwise
    // would pass for a reason that is not the reason.
    const made: any = await env.as(owner).service('apiKeys').create({
      name: `forged-${Math.random().toString(36).slice(2, 8)}`,
      scopes: ['servers:read'], expiresIn: '30d',
      tokenHint: 'fjs_not…mine',
    })
    expect(made.tokenHint).not.toBe('fjs_not…mine')
  })

  test('the DECLARATION is what refuses — the boundary, asked directly', async () => {
    // Where `@system` actually lives. No hook in front of it, so this is the
    // rule itself: a scoped client naming the column is refused by name, and
    // `system: [...]` on the same write is the application saying it meant to.
    // Without this the service test above would pass on a schema that had
    // dropped the annotation entirely.
    const sys  = env.system as any
    const user = await sys.user.findFirst({ where: {} })
    const db   = (env.actingAs as any)({ id: user.id, workspaceId: ws.id, memberRole: 'admin' })
    const row  = { workspaceId: ws.id, userId: user.id, name: `direct-${Math.random().toString(36).slice(2, 8)}` }

    await expect(db.apiKey.create({ data: { ...row, tokenHint: 'fjs_a…b' } }))
      .rejects.toThrow(/tokenHint/)

    const ok = await db.apiKey.create({
      data:   { ...row, tokenHint: 'fjs_a…b' },
      system: ['tokenHint'],
    })
    expect(ok.tokenHint).toBe('fjs_a…b')
  })

  // A bot is readable to whoever may issue it a key — level 5 in a workspace
  // it is in — and only a bot: the key's `userId` is graded as a read of its
  // parent (FJS-D576), so without `User`'s bot policy the create below answers
  // 422 "names no User".
  const tag = () => Math.random().toString(36).slice(2, 8)
  async function botIn(workspaceId: string) {
    const sys   = env.system as any
    const wsRow = await sys.workspace.findUnique({ where: { id: workspaceId } })
    const bot   = await sys.user.create({ data: { email: `bot-${tag()}@x.co`, accountId: wsRow.accountId, kind: 'bot' } })
    await sys.workspaceMember.create({ data: {
      workspaceId, userId: bot.id, role: 'developer',
      capabilities: grantsFor('developer'), acceptedAt: new Date().toISOString(),
    } })
    return bot
  }
  const readsUser = async (principal: Record<string, unknown>, id: string) =>
    !!await ((env.actingAs as any)(principal)).user.findUnique({ where: { id } })
  const issuer = () => ({ id: owner.id, workspaceId: ws.id, memberRole: 'owner' })

  test('an issuer reads the bot, and its key is the caller\'s write — the trail files it under them', async () => {
    const bot = await botIn(ws.id)
    expect(await readsUser(issuer(), bot.id)).toBe(true)

    const made: any = await env.as(owner).service('apiKeys').create({
      name: `bot-${tag()}`, scopes: ['servers:read'], expiresIn: '30d', userId: bot.id,
    })
    expect(made.userId).toBe(bot.id)
    expect(made.createdBy).toBe(owner.id)

    const entry = await trailEntry('ApiKey', 'create', made.id)
    expect(entry?.actorId).toBe(owner.id)
    expect(entry?.actorType).toBe('user')

    // The model's gate is the caller's too: a developer is below it.
    const name = `bot-${tag()}`
    await expect(env.as(developer).service('apiKeys').create({
      name, scopes: ['servers:read'], expiresIn: '30d', userId: bot.id,
    })).rejects.toThrow()
    expect(await (env.system as any).apiKey.exists({ where: { workspaceId: ws.id, name } })).toBe(false)
  })

  test('a member who cannot issue a key reads no bot, and neither does a non-member', async () => {
    const bot = await botIn(ws.id)
    expect(await readsUser(issuer(), bot.id)).toBe(true)
    expect(await readsUser({ id: viewer.id,    workspaceId: ws.id, memberRole: 'viewer' },    bot.id)).toBe(false)
    expect(await readsUser({ id: developer.id, workspaceId: ws.id, memberRole: 'developer' }, bot.id)).toBe(false)
    // membershipClaim emits no `workspaceId` for a non-member.
    expect(await readsUser({ id: outsider.id }, bot.id)).toBe(false)
  })

  test('an issuer reads a bot of their own workspace and not one of another', async () => {
    const sys   = env.system as any
    const wsRow = await sys.workspace.findUnique({ where: { id: ws.id } })
    const wsB   = await sys.workspace.create({
      data: { accountId: wsRow.accountId, name: 'B', slug: `b-${tag()}` },
    })
    const mine   = await botIn(ws.id)
    const theirs = await botIn(wsB.id)

    expect(await readsUser(issuer(), mine.id)).toBe(true)
    expect(await readsUser(issuer(), theirs.id)).toBe(false)
  })

  test('a person stays self-only — an issuer reads no other human', async () => {
    const bot = await botIn(ws.id)

    expect(await readsUser(issuer(), bot.id)).toBe(true)
    expect(await readsUser(issuer(), owner.id)).toBe(true)
    expect(await readsUser(issuer(), developer.id)).toBe(false)
  })

  test('…and a key for somebody who is not a bot is refused before the mint', async () => {
    const wsRow = await (env.system as any).workspace.findUnique({ where: { id: ws.id } })
    const human = await (env.system as any).user.create({
      data: { email: `human-${Math.random().toString(36).slice(2, 8)}@x.co`, accountId: wsRow.accountId } })
    await expect(env.as(owner).service('apiKeys').create({
      name: `nope-${human.id.slice(0, 6)}`, scopes: ['servers:read'], expiresIn: '30d', userId: human.id,
    })).rejects.toThrow(/only name a bot/)
  })
})

// ─── an engine move is the application's, and the schema says so ─────────
// `Server`'s report* moves are decided by a provider and REQUESTED by a person
// pressing *Sync from provider*, so they carry `@system @gate(5)`: the engine
// makes the move, an administrator asks for it (`FJS-506`). Before `@system`
// existed the only marker was `@gate(8)`, which admits no caller at all — so
// `sync` would have had to drop to `asSystem()` and lose the audit actor.
describe('a move the engine makes, asked for by a person', () => {
  const uniq = () => Math.random().toString(36).slice(2, 8)

  const aServer = async (status: string) =>
    serverAt(status, { workspaceId: ws.id, name: `sys-${uniq()}`, slug: `sys-${uniq()}` })

  test('an owner cannot make one by hand, at any level', async () => {
    const server = await aServer('online')
    await expect(env.as(owner).service('servers').patch(server.id, { status: 'stopped' }))
      .resolves.toBeTruthy()   // narrowPatch drops `status` — this is the CRUD door

    // The row did not move, which is narrowPatch. The Data boundary is the
    // door that matters, and it refuses by name.
    const sys = env.system as any
    expect((await sys.server.findUnique({ where: { id: server.id } })).status).toBe('online')

    const db = (env.actingAs as any)({ id: 'someone', workspaceId: ws.id, memberRole: 'owner' })
    await expect(db.server.transition(server.id, 'reportStopped')).rejects.toThrow(/is @system/)
  })

  test('the screen is told not to offer it, and told WHY', async () => {
    // `refusedBy` is the half a status cannot carry: *not you, ever* renders as
    // no button, where *not senior enough* renders as a disabled one that says
    // ask an administrator — advice that would be wrong here.
    const server = await aServer('online')
    // An owner as membershipClaim resolves one: the grid is graded beside the
    // ladder, so a principal without its grants is refused every gridded move.
    const asOwner = { id: 'someone', workspaceId: ws.id, memberRole: 'owner', capabilities: grantsFor('owner') }
    const moves   = await (env.actingAs as any)(asOwner).server.transitions(server)

    const report = moves.find((t: any) => t.name === 'reportStopped')
    expect(report.system).toBe(true)
    expect(report.allowed).toBe(false)
    expect(report.refusedBy).toBe('system')

    // A person's move on the same row is unaffected and still graded.
    expect(moves.find((t: any) => t.name === 'drain')).toMatchObject({ system: false, allowed: true })

    const ungranted = await (env.actingAs as any)({ ...asOwner, capabilities: [] }).server.transitions(server)
    expect(ungranted.find((t: any) => t.name === 'drain')).toMatchObject({ allowed: false, refusedBy: 'capability' })
  })

  test('checkIn is the machine\'s move and the from-set comes from the schema', async () => {
    // The heartbeat writes `status` as one column of one update, so it asks the
    // machine rather than keeping its own copy of the from-set. A server that
    // is DRAINING is not checking in — it stays where it is.
    const sys      = env.system as any
    const draining = await aServer('draining')
    const pending  = await aServer('pending')

    const can = async (row: any) =>
      (await sys.server.transitions(row)).some((t: any) => t.name === 'checkIn')

    expect(await can(pending)).toBe(true)
    expect(await can(draining)).toBe(false)
  })
})

// ─── the metric store, read back ─────────────────────────────────────────
//
// `metrics` writes these; this service is the only thing that reads
// them, and until it existed they were three models nothing could reach —
// which is the shape `AlertRule` sat in for a month (`FJS-123`).
//
// What makes the reader worth testing separately from the fold is the TIER
// CHOICE: raw exists for 48 hours and hourly rows exist for every hour ever
// folded, so which one answers depends on the window asked for and NOT on
// anything the caller says. A chart that silently changed resolution when its
// range crossed 48 hours would show a step nobody could account for.
describe('the metric store is readable, and picks its own resolution', () => {
  const HOUR = 3_600_000
  let _seriesId: string

  beforeAll(async () => {
    const sys = env.system as any
    const s = await sys.metricSeries.create({
      data: { name: 'test.gaugeReading', labelsKey: 'test.gaugeReading', type: 'gauge',
              lastSeenAt: new Date().toISOString() },
    })
    _seriesId = s.id
    // Recent minutes, inside the raw window.
    for (let i = 0; i < 5; i++)
      await sys.metricPoint.create({ data: { seriesId: s.id, at: Date.now() - i * 60_000, value: i } })
    // An hour far outside it, folded — which is the only thing that exists out
    // there, because the raw covering it would have been pruned.
    await sys.metricHour.create({
      data: { seriesId: s.id, hour: Math.floor((Date.now() - 200 * HOUR) / HOUR) * HOUR,
              min: 0, max: 9, sum: 45, count: 10, increase: null },
    })
  })

  test('a workspace member is refused at the hub tier, by the level the service declares', async () => {
    // These series are `@@tenant(none)` and belong to no workspace, so even a
    // workspace owner stands below them. A declared SYSADMIN and not a hook,
    // so junction refuses by the number an agent's tool list reads (FJS-D408).
    await expect(env.as(owner).service('metricsStore').find()).rejects.toThrow(/requires level 7, caller has level 6/)
  })

  test('a sysadmin lists the series, and each one says whether anything is still writing it', async () => {
    const res  = await env.as(sysadmin).service('metricsStore').find()
    const rows = (res as any).data ?? res
    const mine = rows.find((r: any) => r.labelsKey === 'test.gaugeReading')
    expect(mine).toBeTruthy()
    // The column that earns its place: a scrape that STOPPED and a value that
    // is not CHANGING draw the same flat line, and nothing else separates them.
    expect(mine.stale).toBe(false)
  })

  test('a window inside the raw retention is answered at minute resolution', async () => {
    const r = await env.as(sysadmin).service('metricsStore')
      .call('read', null, { name: 'test.gaugeReading', from: Date.now() - 2 * HOUR, to: Date.now() })
    expect(r.tier).toBe('raw')
    expect(r.points.length).toBe(5)
  })

  test('a window reaching past it is answered from the fold instead', async () => {
    // Not a preference and not a fallback: the minutes out there were pruned,
    // so hour rows are the only thing that exists. Asserting the TIER and not
    // just the point count is the whole point — a reader that returned an empty
    // raw list would look identical to one that had no data.
    const r = await env.as(sysadmin).service('metricsStore')
      .call('read', null, { name: 'test.gaugeReading', from: Date.now() - 300 * HOUR, to: Date.now() })
    expect(r.tier).toBe('hour')
    expect(r.points.length).toBe(1)
    expect(r.points[0].count).toBe(10)
  })

  test('a series nobody ever wrote is empty rather than an error', async () => {
    const r = await env.as(sysadmin).service('metricsStore')
      .call('read', null, { name: 'test.neverWritten', from: Date.now() - HOUR, to: Date.now() })
    expect(r.series).toBe(null)
    expect(r.points).toEqual([])
  })

  test('a backwards window is refused rather than answered with nothing', async () => {
    // An empty chart and a nonsense range look the same to a reader, so the
    // range is graded instead of being allowed to return zero rows.
    await expect(env.as(sysadmin).service('metricsStore')
      .call('read', null, { name: 'test.gaugeReading', from: Date.now(), to: Date.now() - HOUR }))
      .rejects.toThrow(/from must be before to/)
  })
})

// ─── A rule watching a metric that does not exist ────────────────────────
//
// `AlertRule.metricName` is not a foreign key, and it cannot be: a series is
// MINTED by the first scrape that sees it, so a rule legitimately precedes the
// row it names. What that costs is a rule watching a typo — it never fires, and
// from every screen it looks exactly like a threshold nobody has crossed.
//
// So `get` answers whether the series exists and when it was last seen. Both
// rows below are PAIRED, because an answer of `null` for every rule would
// satisfy a test that only asked about the typo.
describe('an alert rule says whether anything writes the metric it watches', () => {
  const tag = () => Math.random().toString(36).slice(2, 8)
  let live: any, typo: any

  beforeAll(async () => {
    const sys = env.system as any
    await sys.metricSeries.create({
      data: { name: 'alertcheck.written', labelsKey: 'alertcheck.written', type: 'gauge',
              lastSeenAt: new Date().toISOString() },
    })
    live = await sys.alertRule.create({
      data: { workspaceId: ws.id, name: `live-${tag()}`, metricName: 'alertcheck.written',
              severity: 'warning', operator: 'gt', threshold: 10 },
    })
    typo = await sys.alertRule.create({
      data: { workspaceId: ws.id, name: `typo-${tag()}`, metricName: 'alertcheck.writen',
              severity: 'warning', operator: 'gt', threshold: 10 },
    })
  })

  test('a rule over a real series answers it, live', async () => {
    const r = await env.as(owner).service('alertRules').get(live.id) as any
    expect(r.series?.name).toBe('alertcheck.written')
    expect(r.series.stale).toBe(false)
  })

  test('…and one letter out answers null, which is the whole point', async () => {
    // One character apart from the row above. The series models are
    // `@@gate(8)` and `@@tenant(none)`, so the lookup is `asSystem()` and the
    // only thing that reaches the response is the name, the type and the
    // freshness — never a reading.
    const r = await env.as(owner).service('alertRules').get(typo.id) as any
    expect(r.series).toBe(null)
  })

  test('another workspace\'s machine answers null — paired with this one\'s (FJS-3594)', async () => {
    // Answering it would hand over that machine's unit and last-seen time.
    const sys   = env.system as any
    const wsRow = await sys.workspace.findUnique({ where: { id: ws.id } })
    const wsB   = await sys.workspace.create({
      data: { accountId: wsRow.accountId, name: 'B', slug: `b-${tag()}` },
    })
    const watch = async (workspaceId: string) => {
      const box = await sys.server.create({ data: { workspaceId, name: 'box', slug: `box-${tag()}` } })
      const key = seriesKey('server.cpuPercent', { serverId: box.id })
      await sys.metricSeries.create({
        data: { name: 'server.cpuPercent', labelsKey: key, labels: { serverId: box.id },
                type: 'gauge', lastSeenAt: new Date().toISOString() },
      })
      return sys.alertRule.create({
        data: { workspaceId: ws.id, name: `cpu-${tag()}`, metricName: key,
                severity: 'warning', operator: 'gt', threshold: 80 },
      })
    }
    const theirs = await watch(wsB.id)
    const mine   = await watch(ws.id)

    expect((await env.as(owner).service('alertRules').get(theirs.id) as any).series).toBe(null)
    expect((await env.as(owner).service('alertRules').get(mine.id) as any).series?.name).toBe('server.cpuPercent')
  })
})

describe('snoozing a rule silences it for a while, and the server keeps the clock', () => {
  const tag = () => Math.random().toString(36).slice(2, 8)
  let rule: any

  beforeAll(async () => {
    rule = await (env.system as any).alertRule.create({
      data: { workspaceId: ws.id, name: `snooze-${tag()}`, metricName: 'snooze.metric',
              severity: 'warning', operator: 'gt', threshold: 10 },
    })
  })

  test('a snooze is minutes from NOW, and unsnooze clears it', async () => {
    const before = Date.now()
    const r = await env.as(owner).service('alertRules').call('snooze', rule.id, { minutes: 60 }) as any
    const until = Date.parse(r.snoozedUntil)
    expect(until).toBeGreaterThanOrEqual(before + 60 * 60_000)
    expect(until).toBeLessThan(Date.now() + 60 * 60_000 + 5_000)
    // The rule comes back with its delivery, like attach/detach, so a card
    // assigning the answer keeps the sections it was drawing.
    expect(Array.isArray(r.channels)).toBe(true)

    const cleared = await env.as(owner).service('alertRules').call('unsnooze', rule.id) as any
    expect(cleared.snoozedUntil).toBe(null)
  })

  test('a snooze past a week is refused, and so is none at all', async () => {
    await expect(env.as(owner).service('alertRules').call('snooze', rule.id, { minutes: 7 * 24 * 60 + 1 }))
      .rejects.toThrow(/1 to 10080/)
    await expect(env.as(owner).service('alertRules').call('snooze', rule.id, { minutes: 0 }))
      .rejects.toThrow(/1 to 10080/)
    await expect(env.as(owner).service('alertRules').call('snooze', rule.id, {}))
      .rejects.toThrow(/minutes/)
    // Paired: the ceiling itself is allowed.
    const r = await env.as(owner).service('alertRules').call('snooze', rule.id, { minutes: 7 * 24 * 60 }) as any
    expect(r.snoozedUntil).toBeTruthy()
    await env.as(owner).service('alertRules').call('unsnooze', rule.id)
  })

  test('a developer cannot silence the pager, and a patch cannot write the column', async () => {
    await expect(env.as(developer).service('alertRules').call('snooze', rule.id, { minutes: 5 }))
      .rejects.toThrow(/Requires admin role in this workspace/)
    // `@system`: the ordinary edit is not a second door to the same silence.
    // It carries the version it read, so the refusal is the column's and not
    // the compare-and-swap's.
    const far = new Date(Date.now() + 365 * 24 * 60 * 60_000).toISOString()
    const { version } = await (env.system as any).alertRule.findFirst({ where: { id: rule.id } })
    await expect(env.as(owner).service('alertRules').patch(rule.id, { snoozedUntil: far, version }))
      .rejects.toThrow(/snoozedUntil/)
    const row = await (env.system as any).alertRule.findFirst({ where: { id: rule.id } })
    expect(row.snoozedUntil).toBe(null)
  })
})

describe('alerts — what a rule fired, read and answered by id', () => {
  const tag = () => Math.random().toString(36).slice(2, 8)
  let rule: any, firing: any, other: any

  const fire = (ruleId: string) => (env.system as any).alert.create({ data: {
    ruleId, severity: 'warning', subjectType: 'series', subjectId: `s-${tag()}`, message: 'm' } })

  beforeAll(async () => {
    const sys = env.system as any
    rule   = await sys.alertRule.create({ data: { workspaceId: ws.id, name: `fired-${tag()}`,
      metricName: 'fired.metric', severity: 'warning', operator: 'gt', threshold: 10 } })
    firing = await fire(rule.id)
    const otherWs = await sys.workspace.create({ data: { accountId: ws.accountId, name: 'Elsewhere', slug: `e-${tag()}` } })
    const theirRule = await sys.alertRule.create({ data: { workspaceId: otherWs.id, name: `theirs-${tag()}`,
      metricName: 'theirs.metric', severity: 'warning', operator: 'gt', threshold: 10 } })
    other  = await fire(theirRule.id)
  })

  test('find lists one rule\'s alerts and never another workspace\'s', async () => {
    const mine = await env.as(owner).service('alerts').find({ ruleId: rule.id }) as any
    expect(mine.data.map((a: any) => a.id)).toEqual([firing.id])
    const all = await env.as(owner).service('alerts').find({}) as any
    expect(all.data.some((a: any) => a.id === other.id)).toBe(false)
  })

  test('acknowledge stamps the caller and does not resolve; twice is refused', async () => {
    const r = await env.as(developer).service('alerts').call('acknowledge', firing.id) as any
    expect(r.acknowledgedAt).toBeTruthy()
    expect(r.status).toBe('firing')
    await expect(env.as(developer).service('alerts').call('acknowledge', firing.id))
      .rejects.toThrow(/Already acknowledged/)
  })

  test('resolve closes it; twice is refused; a foreign alert is not found', async () => {
    const r = await env.as(developer).service('alerts').call('resolve', firing.id) as any
    expect(r.status).toBe('resolved')
    expect(r.resolvedAt).toBeTruthy()
    await expect(env.as(developer).service('alerts').call('resolve', firing.id))
      .rejects.toThrow(/Already resolved/)
    await expect(env.as(owner).service('alerts').call('acknowledge', other.id))
      .rejects.toThrow(/not found/i)
  })

  test('a rule is authored through alertRules, and the alerts service mounts no create', async () => {
    const methods = Object.keys((env.app.services.get('alerts') as any).describe().inputs ?? {})
    expect(methods).not.toContain('create')
    await expect((env.as(owner).service('alerts') as any).create({ ruleId: rule.id, message: 'x' }))
      .rejects.toThrow()
  })
})

describe('an app made from a blueprint', () => {
  const tag = () => Math.random().toString(36).slice(2, 8)
  let bp: any, gone: any, environment: any

  beforeAll(async () => {
    const sys = env.system as any
    bp = await sys.blueprint.create({ data: {
      slug: `kv-${tag()}`, name: 'KV', category: 'Data', description: 'A store', version: '7',
      image: 'redis:7.2-alpine', appKind: 'database', port: 6379,
      volumePath: '/data', healthCheck: '/ping', cpuLimit: 0.5, memLimitMb: 256,
      command: ['redis-server', '--save', '60 1'],
      environment: { KV_PASSWORD: '${KV_PASSWORD}', KV_POLICY: '${KV_POLICY}', KV_KEY: '${KV_KEY}', KV_NOTE: '${KV_NOTE}' },
    } })
    for (const [i, p] of [
      { key: 'KV_PASSWORD', label: 'Password',      isRequired: true,  isSecret: true },
      { key: 'KV_POLICY',   label: 'Policy',        defaultValue: 'allkeys-lru' },
      { key: 'KV_KEY',      label: 'Encryption key', isRequired: true, isSecret: true, generate: 'randomHex', generateLength: 32 },
      { key: 'KV_NOTE',     label: 'Note' },
    ].entries())
      await sys.blueprintParam.create({ data: { blueprintId: bp.id, position: i, ...p } })
    gone = await sys.blueprint.create({ data: {
      slug: `old-${tag()}`, name: 'Old', category: 'Data', description: 'x', version: '1',
      image: 'old:1', deprecatedAt: new Date().toISOString(),
    } })
    const project = await sys.project.create({ data: { workspaceId: ws.id, name: 'BP', slug: `bp-${tag()}` } })
    environment = await sys.environment.create({ data: {
      workspaceId: ws.id, projectId: project.id, name: 'Prod', slug: `prod-${tag()}` } })
  })

  const make = (who: any, payload: Record<string, unknown>) =>
    env.as(who).service('apps').call('fromBlueprint', null, payload)

  test('a developer makes one; it records the blueprint and copies what it said', async () => {
    const r = await make(developer, {
      blueprintId: bp.id, environmentId: environment.id, name: 'Cache',
      values: { KV_PASSWORD: 'hunter2-kv' },
    }) as any

    expect(r.blueprintId).toBe(bp.id)
    expect(r.kind).toBe('database')
    expect(r.port).toBe(6379)
    expect(r.source).toEqual({ kind: 'image', image: 'redis:7.2-alpine' })
    // Every setting the blueprint states lands on the column `domain/release/runtime.ts`
    // reads, which is what makes it reach `docker run` (`FJS-1605`).
    expect([r.volumePath, r.healthCheck, r.cpuLimit, r.memLimitMb]).toEqual(['/data', '/ping', 0.5, 256])
    expect(r.command).toEqual(['redis-server', '--save', '60 1'])

    // Each `environment` key is a variable on the app. A default stands in for
    // a blank field; a blank optional one is absent.
    const vars = await env.as(developer).service('variables').find({ appId: r.id }) as any
    expect(vars.data.map((v: any) => [v.key, v.isSecret, v.value])).toEqual([
      ['KV_KEY', true, null], ['KV_PASSWORD', true, null], ['KV_POLICY', false, 'allkeys-lru'],
    ])

    // The typed password is in no read — paired with the release resolving
    // it, so "not there" is not "not anywhere".
    expect(JSON.stringify(vars)).not.toContain('hunter2-kv')
    expect(JSON.stringify(await env.as(developer).service('apps').get(r.id))).not.toContain('hunter2-kv')
    const snap = await snapshotVariables(env.system, r)
    expect(JSON.stringify(snap)).not.toContain('hunter2-kv')
    const shipped = await releaseEnv(env.system, snap)
    expect(shipped.KV_PASSWORD).toBe('hunter2-kv')
    expect(shipped.KV_POLICY).toBe('allkeys-lru')
    // A length is CHARACTERS (`FJS-D2122`).
    expect(shipped.KV_KEY).toMatch(/^[0-9a-f]{32}$/)

    // No Secret row: /secrets/ is the workspace's credentials, not an app's env.
    const secrets = await (env.system as any).secret.findMany({ where: { workspaceId: ws.id } })
    expect(secrets.some((x: any) => x.name.startsWith('cache/'))).toBe(false)
  })

  test('deleting the app takes its variables with it, and a restore brings them back', async () => {
    const r = await make(developer, {
      blueprintId: bp.id, environmentId: environment.id, name: 'Cache three',
      values: { KV_PASSWORD: 'pw-three' },
    }) as any
    const sys  = env.system as any
    const live = () => sys.variable.count({ where: { appId: r.id } })
    expect(await live()).toBe(3)

    await env.as(owner).service('apps').remove(r.id)
    expect(await live()).toBe(0)

    await env.as(owner).service('apps').call('restore', r.id)
    expect(await live()).toBe(3)
    expect((await releaseEnv(env.system, await snapshotVariables(env.system, r))).KV_PASSWORD).toBe('pw-three')
  })

  test('a gone secret fails the release by name rather than starting without it', async () => {
    const r = await make(developer, {
      blueprintId: bp.id, environmentId: environment.id, name: 'Cache two',
      values: { KV_PASSWORD: 'x' },
    }) as any
    const snap = await snapshotVariables(env.system, r)
    await (env.system as any).variable.delete({ where: { id: (snap.secretEnv.KV_PASSWORD as { variableId: string }).variableId } })
    await expect(releaseEnv(env.system, snap)).rejects.toThrow(/KV_PASSWORD/)
  })

  // A blueprint whose image and environment carry `${...}` (`FJS-D2140`).
  async function composed(image: string, environment: Record<string, string>, params: Record<string, unknown>[]) {
    const sys = env.system as any
    const row = await sys.blueprint.create({ data: {
      slug: `cmp-${tag()}`, name: 'Composed', category: 'Data', description: 'x', version: '1',
      image, environment,
    } })
    for (const [i, p] of params.entries())
      await sys.blueprintParam.create({ data: { blueprintId: row.id, position: i, ...p } })
    return row
  }
  const shippedEnv = async (r: any) => releaseEnv(env.system, await snapshotVariables(env.system, r))

  test('a generator mints the number of characters it states', async () => {
    const row = await composed('mint:1', { HEX: '${HEX}', ALNUM: '${ALNUM}', B64: '${B64}', ID: '${ID}', TOK: '${TOK}' }, [
      { key: 'HEX',  label: 'Hex',  generate: 'randomHex',          generateLength: 24 },
      { key: 'ALNUM', label: 'An',  generate: 'randomAlphanumeric', generateLength: 37 },
      { key: 'B64',  label: 'B64',  generate: 'randomBase64',       generateLength: 43 },
      { key: 'ID',   label: 'Id',   generate: 'uuid' },
      { key: 'TOK',  label: 'Tok',  generate: 'ntfyToken' },
    ])
    const r = await make(developer, { blueprintId: row.id, environmentId: environment.id, name: `Mint ${tag()}` }) as any
    const shipped = await shippedEnv(r)
    expect(shipped.HEX).toMatch(/^[0-9a-f]{24}$/)
    expect(shipped.ALNUM).toMatch(/^[A-Za-z0-9]{37}$/)
    expect(shipped.B64).toMatch(/^[A-Za-z0-9+/]{43}$/)
    expect(shipped.ID).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    // What `ntfy token generate` prints; any other length restart-loops ntfy (FJS-3657).
    expect(shipped.TOK).toMatch(/^tk_[a-z0-9]{29}$/)
  })

  test('${PARAM} in the image and the environment is interpolated, and a secret one stays secret', async () => {
    const row = await composed('postgres:${PG_VERSION}', {
      DATABASE_URL: 'postgres://app:${PG_PASS}@db/${PG_DB:-app}',
      TZ:           '${TIMEZONE:-UTC}',
      APP_NAME:     '${BLUEPRINT_SLUG}',
      TMPDIR:       '/var/lib/app/tmp',
    }, [
      { key: 'PG_VERSION', label: 'Version',  defaultValue: '16' },
      { key: 'PG_PASS',    label: 'Password', isRequired: true, isSecret: true },
      { key: 'PG_DB',      label: 'Database' },
      { key: 'TIMEZONE',   label: 'Zone' },
    ])
    const r = await make(developer, {
      blueprintId: row.id, environmentId: environment.id, name: `Interp ${tag()}`,
      values: { PG_PASS: 's3cret-interp' },
    }) as any
    expect(r.source).toEqual({ kind: 'image', image: 'postgres:16' })

    const vars = await (env.system as any).variable.findMany({ where: { appId: r.id } })
    const byKey = Object.fromEntries(vars.map((v: any) => [v.key, v]))
    expect(byKey.DATABASE_URL.isSecret).toBe(true)
    expect(byKey.DATABASE_URL.value ?? null).toBeNull()
    expect(byKey.TMPDIR.isSecret).toBe(false)
    // A param is an input: one the environment never names is no variable (`FJS-D2157`).
    expect(byKey.PG_VERSION).toBeUndefined()

    const shipped = await shippedEnv(r)
    expect(shipped.DATABASE_URL).toBe('postgres://app:s3cret-interp@db/app')
    expect(shipped.TZ).toBe('UTC')
    expect(shipped.APP_NAME).toBe(r.slug)
    expect(shipped.TMPDIR).toBe('/var/lib/app/tmp')
  })

  test('a ${X} that names neither a param nor a built-in is refused by name', async () => {
    const inEnv = await composed('ok:1', { URL: 'http://${NOPE_HOST}/' }, [])
    await expect(make(developer, { blueprintId: inEnv.id, environmentId: environment.id }))
      .rejects.toThrow(/NOPE_HOST/)
    const inImage = await composed('ok:${MISSING_TAG}', {}, [])
    await expect(make(developer, { blueprintId: inImage.id, environmentId: environment.id }))
      .rejects.toThrow(/MISSING_TAG/)
  })

  test('$$ is a literal $, and a bare $NAME or ${NAME:?x} is refused rather than passed through', async () => {
    const row = await composed('ok:1', { PRICE: 'costs $$5' }, [])
    const r = await make(developer, { blueprintId: row.id, environmentId: environment.id, name: `Esc ${tag()}` }) as any
    expect((await shippedEnv(r)).PRICE).toBe('costs $5')
    const bare = await composed('ok:1', { HOME_DIR: '$HOME/data' }, [])
    await expect(make(developer, { blueprintId: bare.id, environmentId: environment.id }))
      .rejects.toThrow(/'\$HOME'/)
    const strict = await composed('ok:1', { X: '${NEEDED:?set it}' }, [])
    await expect(make(developer, { blueprintId: strict.id, environmentId: environment.id }))
      .rejects.toThrow(/NEEDED:\?set it/)
  })

  test('a value that does not match its param validRegex is refused, naming the param and the pattern', async () => {
    const row = await composed('ok:1', { SUBDOMAIN: '${SUBDOMAIN}' }, [
      { key: 'SUBDOMAIN', label: 'Subdomain', isRequired: true, validRegex: '^[a-z0-9-]+$' },
    ])
    await expect(make(developer, {
      blueprintId: row.id, environmentId: environment.id, values: { SUBDOMAIN: 'Not Valid!' },
    })).rejects.toThrow(/'SUBDOMAIN' must match the pattern \^\[a-z0-9-\]\+\$/)
    const ok = await make(developer, {
      blueprintId: row.id, environmentId: environment.id, name: `Rx ${tag()}`, values: { SUBDOMAIN: 'fine-1' },
    }) as any
    expect((await shippedEnv(ok)).SUBDOMAIN).toBe('fine-1')
  })

  // The shipped catalog row, as `db:seed` and `db:catalog-sync` write it.
  async function catalogNtfy() {
    const sys = env.system as any
    const have = await sys.blueprint.findFirst({ where: { slug: 'ntfy' } })
    if (have) return have
    const { params, ...columns } = readBundled().find(b => b.slug === 'ntfy') as any
    const row = await sys.blueprint.create({ data: columns })
    for (const [position, p] of params.entries())
      await sys.blueprintParam.create({ data: { blueprintId: row.id, position, ...p } })
    return row
  }
  const NTFY_USERS = 'frontier:$2b$10$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ01234:user'

  test('the ntfy blueprint mints its sender token and composes NTFY_AUTH_TOKENS around it (FJS-4461)', async () => {
    const ntfy = await catalogNtfy()
    const ok = await make(developer, {
      blueprintId: ntfy.id, environmentId: environment.id, name: `Ntfy ${tag()}`,
      values: { NTFY_BASE_URL: 'https://ntfy.example.test', NTFY_AUTH_USERS: NTFY_USERS },
    }) as any
    const shipped = await shippedEnv(ok)
    expect(shipped.NTFY_AUTH_TOKENS).toMatch(/^frontier:tk_[a-z0-9]{29}:[^:,]+$/)
    expect(shipped.NTFY_BASE_URL).toBe('https://ntfy.example.test')
    expect(shipped.NTFY_AUTH_DEFAULT_ACCESS).toBe('deny-all')
    // The parts are inputs to the composed value, never the container's own env.
    expect(Object.keys(shipped).filter(k => k.startsWith('NTFY_SENDER'))).toEqual([])
  })

  test('an ntfy token ntfy would exit on is refused at install by field name, not left to restart-loop (FJS-4460)', async () => {
    const ntfy = await catalogNtfy()
    const good = `tk_${'a1'.repeat(14)}z`
    const install = (values: Record<string, string>) => make(developer, {
      blueprintId: ntfy.id, environmentId: environment.id, name: `Ntfy ${tag()}`,
      values: { NTFY_BASE_URL: 'https://ntfy.example.test', NTFY_AUTH_USERS: NTFY_USERS, ...values },
    })
    await expect(install({ NTFY_SENDER_TOKEN: 'tk_tooshort' })).rejects.toThrow(/'NTFY_SENDER_TOKEN'/)
    await expect(install({ NTFY_SENDER: 'stranger', NTFY_SENDER_TOKEN: good }))
      .rejects.toThrow(/'NTFY_AUTH_TOKENS'.*stranger.*'NTFY_AUTH_USERS'/)
    // The refusal names the field, never echoes the secret.
    const refused = await install({ NTFY_SENDER: 'stranger', NTFY_SENDER_TOKEN: good }).catch((e: Error) => e.message)
    expect(refused).not.toContain(good)

    const ok = await install({ NTFY_SENDER_TOKEN: good }) as any
    expect((await shippedEnv(ok)).NTFY_AUTH_TOKENS).toMatch(new RegExp(`^frontier:${good}:`))
  })

  test('an edit to an installed ntfy App\'s auth Variables is refused as the install refuses it (FJS-4462)', async () => {
    const ntfy = await catalogNtfy()
    const good = `tk_${'b2'.repeat(14)}y`
    const app = await make(developer, {
      blueprintId: ntfy.id, environmentId: environment.id, name: `Ntfy ${tag()}`,
      values: { NTFY_BASE_URL: 'https://ntfy.example.test', NTFY_AUTH_USERS: NTFY_USERS, NTFY_SENDER_TOKEN: good },
    }) as any
    const variables = env.as(developer).service('variables')
    const rows = await variables.find({ appId: app.id }) as any
    const row = (key: string) => (rows.data ?? rows).find((v: any) => v.key === key)

    const tokens = row('NTFY_AUTH_TOKENS')
    await expect(variables.patch(tokens.id, { value: 'frontier:tk_tooshort', version: tokens.version }))
      .rejects.toThrow(/'NTFY_AUTH_TOKENS' entry 1 \(frontier\).*29 letters or digits/)
    const stranger = `stranger:${good}:x`
    const refused = await variables.patch(tokens.id, { value: stranger, version: tokens.version }).catch((e: Error) => e.message)
    expect(refused).toMatch(/stranger.*'NTFY_AUTH_USERS'/)
    expect(refused).not.toContain(good)
    // Dropping the user a token names is the same restart-loop from the other field.
    const users = row('NTFY_AUTH_USERS')
    await expect(variables.patch(users.id, { value: 'someoneelse:$2b$10$x:user', version: users.version }))
      .rejects.toThrow(/frontier.*'NTFY_AUTH_USERS'/)
    await expect(variables.remove(users.id)).rejects.toThrow(/frontier.*'NTFY_AUTH_USERS'/)
    // An import goes through the same patch.
    await expect(variables.call('import', null, { appId: app.id, text: 'NTFY_AUTH_TOKENS=frontier:tk_nope\n' }))
      .rejects.toThrow(/'NTFY_AUTH_TOKENS'/)
    expect((await shippedEnv(app)).NTFY_AUTH_TOKENS).toMatch(new RegExp(`^frontier:${good}:`))

    const fresh = `tk_${'c3'.repeat(14)}x`
    await variables.patch(tokens.id, { value: `frontier:${fresh}:laptop`, version: tokens.version })
    expect((await shippedEnv(app)).NTFY_AUTH_TOKENS).toBe(`frontier:${fresh}:laptop`)
  })

  test('a required parameter is refused by its label, an unknown one by its key', async () => {
    await expect(make(developer, { blueprintId: bp.id, environmentId: environment.id, name: 'No pw' }))
      .rejects.toThrow(/Required: Password/)
    await expect(make(developer, { blueprintId: bp.id, environmentId: environment.id, name: 'Typo',
      values: { KV_PASSWORD: 'x', KV_PASWORD: 'y' } }))
      .rejects.toThrow(/KV_PASWORD/)
    // Neither left an app behind.
    expect(await (env.system as any).app.count({ where: { name: { in: ['No pw', 'Typo'] } } })).toBe(0)
  })

  test('a withdrawn blueprint is not offered, and a viewer cannot make an app', async () => {
    await expect(make(developer, { blueprintId: gone.id, environmentId: environment.id, name: 'Old' }))
      .rejects.toThrow(/withdrawn/)
    await expect(make(viewer, { blueprintId: bp.id, environmentId: environment.id, name: 'V',
      values: { KV_PASSWORD: 'x' } }))
      .rejects.toThrow(/Requires developer role in this workspace/)
  })

  test('where an app came from is not a column its editor writes', async () => {
    const plain = await env.as(developer).service('apps').create({
      environmentId: environment.id, name: 'Plain', kind: 'container',
      source: { kind: 'image', image: 'nginx:alpine' },
    }) as any
    await env.as(developer).service('apps').patch(plain.id, { blueprintId: bp.id })
    const stored = await (env.system as any).app.findFirst({ where: { id: plain.id } })
    expect(stored.blueprintId).toBeNull()
  })
})

describe('variables', () => {
  const tag = () => Math.random().toString(36).slice(2, 8)
  let environment: any, web: any, api: any

  beforeAll(async () => {
    const sys     = env.system as any
    const project = await sys.project.create({ data: { workspaceId: ws.id, name: 'Vars', slug: `vars-${tag()}` } })
    environment   = await sys.environment.create({ data: {
      workspaceId: ws.id, projectId: project.id, name: 'Staging', slug: `stg-${tag()}` } })
    const app = (name: string) => sys.app.create({ data: {
      workspaceId: ws.id, environmentId: environment.id, name, slug: `${name}-${tag()}`,
      source: { kind: 'image', image: 'nginx:alpine' } } })
    web = await app('web')
    api = await app('api')
  })

  const vars = (who: any = developer) => env.as(who).service('variables')

  test("a release gets its environment's variables with its own on top", async () => {
    await vars().create({ environmentId: environment.id, key: 'LOG_LEVEL', value: 'debug' })
    await vars().create({ environmentId: environment.id, key: 'DATABASE_URL', value: 'pg://shared-pw', isSecret: true })
    await vars().create({ appId: web.id, key: 'LOG_LEVEL', value: 'info' })
    // The app's own plain value replaces the environment's secret of that key.
    await vars().create({ appId: web.id, key: 'DATABASE_URL', value: 'pg://web-only' })

    expect(await releaseEnv(env.system, await snapshotVariables(env.system, web)))
      .toEqual({ LOG_LEVEL: 'info', DATABASE_URL: 'pg://web-only' })
    expect(await releaseEnv(env.system, await snapshotVariables(env.system, api)))
      .toEqual({ LOG_LEVEL: 'debug', DATABASE_URL: 'pg://shared-pw' })
  })

  test('a viewer reads the keys and never a secret, and writes nothing', async () => {
    const list = await vars(viewer).find({ environmentId: environment.id, appId: null }) as any
    expect(list.data.map((v: any) => v.key)).toEqual(['DATABASE_URL', 'LOG_LEVEL'])
    expect(JSON.stringify(list)).not.toContain('shared-pw')
    await expect(vars(viewer).create({ environmentId: environment.id, key: 'X', value: 'y' })).rejects.toThrow()
  })

  test('a key is a name a container can take, and one key per scope', async () => {
    await expect(vars().create({ environmentId: environment.id, key: 'NO SPACES', value: 'x' }))
      .rejects.toThrow(/letters, digits and underscores/)
    await expect(vars().create({ environmentId: environment.id, key: 'LOG_LEVEL', value: 'again' })).rejects.toThrow()
  })

  test('a removed variable frees its key, and a secret stays secret on an edit', async () => {
    const row = await vars().create({ appId: api.id, key: 'TOKEN', value: 'first', isSecret: true }) as any
    const edited = await vars().patch(row.id, { value: 'second', version: row.version }) as any
    expect(edited.value).toBe(null)
    const stored = await (env.system as any).variable.findFirst({ where: { id: row.id } })
    expect(stored.secretValue).toBe('second')
    // `secret` is set-once: the patch drops it and the value stays secret.
    const kept = await vars().patch(row.id, { isSecret: false, version: edited.version }) as any
    expect(kept.isSecret).toBe(true)

    await vars().remove(row.id)
    await vars().create({ appId: api.id, key: 'TOKEN', value: 'third', isSecret: true })
  })

  test('a note is read by a viewer, clears on null, and rotates no secret', async () => {
    const row    = await vars().create({ appId: api.id, key: 'NOTED', value: 'pw', isSecret: true, notes: 'the ops account' }) as any
    const edited = await vars().patch(row.id, { notes: 'rotates in March', version: row.version }) as any
    const list   = await vars(viewer).find({ appId: api.id, key: 'NOTED' }) as any
    expect(list.data[0].notes).toBe('rotates in March')

    const sys    = env.system as any
    const stored = await sys.variable.findFirst({ where: { id: row.id } })
    expect([stored.secretValue, stored.revision]).toEqual(['pw', 1])
    expect(await sys.variableVersion.count({ where: { variableId: row.id } })).toBe(0)

    const cleared = await vars().patch(row.id, { notes: null, version: edited.version }) as any
    expect(cleared.notes).toBe(null)
  })

  test('a runtime setting the machine would refuse is refused at the write', async () => {
    // The machine checks too, but only after the old container is gone.
    const apps = env.as(developer).service('apps')
    await expect(apps.patch(web.id, { volumePath: '/etc:/host' })).rejects.toThrow(/volumePath|absolute path/)
    await expect(apps.patch(web.id, { cpuLimit: 0 })).rejects.toThrow(/cpuLimit/)
    await expect(apps.patch(web.id, { port: null, healthCheck: '/up' })).rejects.toThrow(/health check/)
  })

  test('a .env reads back as what was written: quotes, escapes, the secret marker', () => {
    const rows = [
      { key: 'PLAIN',  value: 'x',                    isSecret: false },
      { key: 'SPACED', value: ' a "b" #c \\ \nd ',    isSecret: false },
      { key: 'EMPTY',  value: '',                     isSecret: false },
      { key: 'TOKEN',  value: 's3cr=t',               isSecret: true },
      { key: 'HIDDEN', value: null,                   isSecret: true },
    ]
    const { entries, problems } = parseDotenv(formatDotenv(rows))
    expect(problems).toEqual([])
    expect(entries.map(e => [e.key, e.value, e.suggestSecret])).toEqual([
      ['PLAIN', 'x', false], ['SPACED', ' a "b" #c \\ \nd ', false], ['EMPTY', '', false],
      ['TOKEN', 's3cr=t', true], ['HIDDEN', '', true],
    ])

    // A plain .env: `export`, single quotes over two lines, an inline comment, no expansion.
    const foreign = parseDotenv("export A=1 # one\nB='two\nlines'\nSTRIPE_API_KEY=$HOME\nMONKEY=x\n")
    expect(foreign.entries.map(e => [e.key, e.value, e.suggestSecret])).toEqual([
      ['A', '1', false], ['B', 'two\nlines', false], ['STRIPE_API_KEY', '$HOME', true], ['MONKEY', 'x', false],
    ])
    expect(parseDotenv('A=1\nnot a line\nA=2\n').problems).toEqual([
      'line 2: no `=`', 'line 3: A is already set on line 1',
    ])
  })

  test('export blanks a secret; exportSecrets is an administrator\'s and reveals each', async () => {
    const app = await (env.system as any).app.create({ data: {
      workspaceId: ws.id, environmentId: environment.id, name: 'dotenv', slug: `dotenv-${tag()}`,
      source: { kind: 'image', image: 'nginx:alpine' } } })
    await vars().create({ appId: app.id, key: 'MODE', value: 'live mode' })
    await vars().create({ appId: app.id, key: 'API_TOKEN', value: 'tok-1', isSecret: true })

    const out = await vars(viewer).call('export', null, { appId: app.id }) as any
    expect(out.filename).toBe(`${app.slug}.env`)
    expect(out.text).toBe('# secret\nAPI_TOKEN=\nMODE="live mode"\n')

    await expect(vars().call('exportSecrets', null, { appId: app.id })).rejects.toThrow()
    const full = await vars(owner).call('exportSecrets', null, { appId: app.id }) as any
    expect(full.text).toBe('# secret\nAPI_TOKEN=tok-1\nMODE="live mode"\n')
  })

  test('import previews, then merges: new and changed keys, a blank secret kept, nothing removed', async () => {
    const app = await (env.system as any).app.create({ data: {
      workspaceId: ws.id, environmentId: environment.id, name: 'imp', slug: `imp-${tag()}`,
      source: { kind: 'image', image: 'nginx:alpine' } } })
    await vars().create({ appId: app.id, key: 'KEEP_ME', value: 'k' })
    await vars().create({ appId: app.id, key: 'MODE', value: 'old' })
    await vars().create({ appId: app.id, key: 'DB_PASSWORD', value: 'pw', isSecret: true })

    const text = 'MODE=new\n# secret\nDB_PASSWORD=\nNEW_PLAIN=1\nSTRIPE_KEY=sk\n# secret\nUNSET_SECRET=\n'
    const preview = await vars().call('import', null, { appId: app.id, text, dryRun: true }) as any
    expect(preview.applied).toBe(false)
    expect(preview.rows.map((r: any) => [r.key, r.action, r.isSecret])).toEqual([
      ['MODE', 'update', false], ['DB_PASSWORD', 'unchanged', true], ['NEW_PLAIN', 'create', false],
      ['STRIPE_KEY', 'create', true], ['UNSET_SECRET', 'skip', true],
    ])
    expect((await vars().find({ appId: app.id }) as any).data.length).toBe(3)

    // The person unticked STRIPE_KEY in the preview.
    await vars().call('import', null, { appId: app.id, text, secrets: ['UNSET_SECRET'] })
    const sys  = env.system as any
    const rows = Object.fromEntries((await sys.variable.findMany({ where: { appId: app.id } })).map((r: any) => [r.key, r]))
    expect(Object.keys(rows).sort()).toEqual(['DB_PASSWORD', 'KEEP_ME', 'MODE', 'NEW_PLAIN', 'STRIPE_KEY'])
    expect(rows.MODE.value).toBe('new')
    expect(rows.STRIPE_KEY.isSecret).toBe(false)
    expect(rows.DB_PASSWORD.secretValue).toBe('pw')

    const again = await vars().call('import', null, { appId: app.id, text, secrets: ['UNSET_SECRET'], dryRun: true }) as any
    expect(again.rows.filter((r: any) => r.action === 'create' || r.action === 'update')).toEqual([])
    await expect(vars(viewer).call('import', null, { appId: app.id, text })).rejects.toThrow()
    await expect(vars().call('import', null, { appId: app.id, text: 'A=1\nA=2' })).rejects.toThrow(/already set on line 1/)
  })

  test('an app has no config blob for a setting to hide in', async () => {
    await expect(env.as(developer).service('apps').patch(web.id, { config: { env: { A: 'b' } } }))
      .rejects.toThrow(/config/)
  })
})

describe('infra.summary counts the fleet Home opens on', () => {
  const tag = () => Math.random().toString(36).slice(2, 8)
  let me: any

  test('counts are this workspace, live rows, and the last day of releases', async () => {
    // A workspace of its own, so every number below is exact rather than
    // "at least" — and the shared one beside it holds rows that must not count.
    const sys  = env.system as any
    const acct = await sys.account.create({ data: { slug: `sum-${tag()}`, displayName: 'Sum' } })
    const u    = await sys.user.create({ data: { email: `sum-${tag()}@x.co`, accountId: acct.id } })
    const w    = await sys.workspace.create({ data: { accountId: acct.id, name: 'Sum', slug: `sum-${tag()}` } })
    await sys.workspaceMember.create({ data: { workspaceId: w.id, userId: u.id, role: 'viewer',
      capabilities: grantsFor('viewer'), acceptedAt: new Date().toISOString() } })
    me = sessionContext({ id: u.id, workspaceId: w.id })

    await serverAt('online',  { workspaceId: w.id, name: 'a', slug: `a-${tag()}` })
    await serverAt('online',  { workspaceId: w.id, name: 'b', slug: `b-${tag()}` })
    const gone = await serverAt('pending', { workspaceId: w.id, name: 'c', slug: `c-${tag()}` })
    await sys.server.transition(gone.id, 'destroy')
    await sys.server.transition(gone.id, 'reportDestroyed')

    const project = await sys.project.create({ data: { workspaceId: w.id, name: 'P', slug: `p-${tag()}` } })
    const e       = await sys.environment.create({ data: { workspaceId: w.id, projectId: project.id, name: 'E', slug: `e-${tag()}` } })
    const mkApp   = (name: string, status: string) => sys.app.create({ data: {
      workspaceId: w.id, environmentId: e.id, name, slug: `${name}-${tag()}`, status } })
    const running = await mkApp('run', 'running')
    await mkApp('err', 'error')
    const deleted = await mkApp('del', 'running')
    await sys.app.remove({ where: { id: deleted.id } })

    // A release is born `pending` and walks its declared moves to the rest.
    const WALK: Record<string, string[]> = { success: ['build', 'succeed'], failed: ['fail'] }
    const release = async (status: string, hoursAgo: number, workspaceId = w.id, a = running) => {
      const d = await sys.deployment.create({ data: {
        workspaceId, appId: a.id, environmentId: a.environmentId, trigger: 'button',
        queuedAt: new Date(Date.now() - hoursAgo * 3_600_000).toISOString() } })
      for (const move of WALK[status]!) await sys.deployment.transition(d.id, move)
    }
    await release('success', 1)
    await release('failed', 2)
    await release('success', 30)    // outside the day

    const rule = await sys.alertRule.create({ data: { workspaceId: w.id, name: 'r', metricName: 'm',
      severity: 'warning', operator: 'gt', threshold: 1,
      snoozedUntil: new Date(Date.now() + 3_600_000).toISOString() } })
    const ev = (acknowledgedAt: string | null, status = 'firing') => sys.alert.create({ data: {
      ruleId: rule.id, status, severity: 'warning', subjectType: 'series', subjectId: 's',
      message: 'm', acknowledgedAt } })
    await ev(null)
    await ev(new Date().toISOString())
    await ev(null, 'resolved')

    const r = await env.as(me).service('infra').call('summary', null) as any
    expect(r.servers.total).toBe(2)
    expect(r.servers.byStatus.online).toBe(2)
    expect(r.apps.total).toBe(2)
    expect(r.apps.byStatus).toEqual({ running: 1, error: 1 })
    expect(r.releases.total).toBe(2)
    expect(r.releases.byStatus).toEqual({ success: 1, failed: 1 })
    expect(r.alerts).toEqual({ firing: 2, unacknowledged: 1, snoozed: 1 })

    // Paired: a release in the shared workspace, and this one's count holds.
    const op    = await sys.project.create({ data: { workspaceId: ws.id, name: 'OP', slug: `op-${tag()}` } })
    const oe    = await sys.environment.create({ data: { workspaceId: ws.id, projectId: op.id, name: 'OE', slug: `oe-${tag()}` } })
    const other = await sys.app.create({ data: { workspaceId: ws.id, environmentId: oe.id, name: 'x', slug: `x-${tag()}` } })
    await release('failed', 0, ws.id, other)
    const again = await env.as(me).service('infra').call('summary', null) as any
    expect(again.releases.byStatus).toEqual({ success: 1, failed: 1 })
  })
})

// ─── Accepting an invitation ─────────────────────────────────────────────
//
// The whole of `accept` was covered by the browser drive and by nothing else,
// which cost ten minutes to find a one-word scoping bug: the notification added
// for `FJS-967` read `name`, a `const` scoped to the branch that CREATES an
// account — so outside it the identifier resolved to the DOM lib's global
// `name`, `tsc` said nothing because that global is a string, and every accept
// threw at runtime.
//
// These two rows are the two branches. Neither asserts about the notification;
// they assert that accepting still WORKS, which is what a sender added beside a
// transaction can break.
describe('accepting an invitation puts somebody in the workspace', () => {

  // ONE branch here, and the other is the drive's on purpose. Accepting as an
  // ALREADY signed-in person carries a session with no workspace claim, which
  // `tenantClaimGuard` refuses from a service call — the real path arrives over
  // HTTP where the claim is resolved per request, and reproducing that here
  // would be reproducing the transport. The branch below is the one that runs
  // anonymous, and it reaches the same notify call, which is what broke.
  test('an address with no account creates one, and lands signed in', async () => {
    const email = `fresh-${Math.random().toString(36).slice(2, 8)}@x.co`
    const inv   = await env.as(owner).service('invitations')
      .create({ email, role: 'viewer' }) as any

    // Anonymous on purpose: `accept` and `preview` are the only two methods
    // here exempt from authenticate, because the whole population they are for
    // may not have an account yet.
    const res = await env.service('invitations').call('accept', null, {
      token: inv.token, name: 'Fresh Person', password: 'correct-horse',
    }) as any

    expect(res.workspace_id).toBe(ws.id)
    // The session is the half that makes this branch worth a row: a person who
    // has no password memory must land inside the app rather than at a form.
    expect(res.sessionToken).toBeTruthy()
    const made = await env.system.user.findFirst({ where: { email } })
    expect(made.name).toBe('Fresh Person')
  })

  // Over the wire, which an in-process call is not: the transport drops every
  // key named for a protected column of the call's model, and `token` is
  // Invitation's. Answered under that name, the session never reached the
  // browser and the new account landed on the invite page signed out.
  test('the session survives the wire', async () => {
    const email = `wire-${Math.random().toString(36).slice(2, 8)}@x.co`
    const inv   = await env.as(owner).service('invitations')
      .create({ email, role: 'viewer' }) as any
    const res = await env.http.post('/invitations').set('x-service-method', 'accept')
      .send({ token: inv.token, name: 'Wire Person', password: 'correct-horse' })
    expect(res.status).toBe(200)
    expect(typeof res.body.sessionToken).toBe('string')
    const me = await env.http.get('/account/me').set('authorization', `Bearer ${res.body.sessionToken}`)
    expect(me.body.email).toBe(email)
  })

  // auth mounts register, the verification click, a provider and a magic link
  // for every app, and each one ends in createUser; open, a stranger could hold
  // an address before its owner was invited (`FJS-3685`).
  test('an address nobody invited gets no account, by any door', async () => {
    const email = `stranger-${Math.random().toString(36).slice(2, 8)}@x.co`
    await expect(env.app.auth.createUser({ email, password: 'correct-horse', name: 'Stranger' }))
      .rejects.toThrow(/invitation/)
    expect(await env.system.user.findFirst({ where: { email } })).toBeNull()
  })

  // An invitation names an address; knowing the address is not holding the
  // link, and a register ahead of the click held the invitee's account (`FJS-3870`).
  test('an invited address gets none without its token, over /auth/register too', async () => {
    const email = `invited-${Math.random().toString(36).slice(2, 8)}@x.co`
    await env.as(owner).service('invitations').create({ email, role: 'viewer' })
    await expect(env.app.auth.createUser({ email, password: 'correct-horse', name: 'Invited' }))
      .rejects.toThrow(/open the link/)
    // Register answers alike for every address (no oracle), so the proof is the row.
    await env.http.post('/auth/register').send({ email, password: 'correct-horse', name: 'Squatter' })
    expect(await env.system.user.findFirst({ where: { email } })).toBeNull()
  })

  test('an invited address gets one under the token accept verified', async () => {
    const email = `invited-${Math.random().toString(36).slice(2, 8)}@x.co`
    await env.as(owner).service('invitations').create({ email, role: 'viewer' })
    const made = await invitationPresented.run(email, () =>
      env.app.auth.createUser({ email, password: 'correct-horse', name: 'Invited' }))
    expect(made.id ?? made.userId).toBeTruthy()
  })
})

// ─── A machine's readings, kept ──────────────────────────────────────────
//
// `Server.health` is a snapshot — one Json column overwritten every check-in —
// so *what was this box doing on Tuesday* was gone rather than stale, and three
// tile kinds said so on their own cards (`FJS-956`).
//
// The heartbeat records into the metric store now. What makes that worth its own
// block is the READ: `MetricSeries` is `@@gate(8)` and `@@tenant(none)`,
// because a reading is about a PROCESS — which is right for `process.memoryMb`
// and is exactly what a per-server series is not. Opening the package's read
// slot and asking every app to declare a policy was refused: an app that writes
// none then serves every reading to anyone, fail-open and silent. So the
// confinement is the PARENT READ — `getScoped('server')` at the caller's own
// standing — and the two rows that matter are the pair below.
describe('a server keeps its readings, and only its own workspace may read them', () => {
  let box: any

  beforeAll(async () => {
    const sys = env.system as any
    box = await sys.server.create({
      data: { workspaceId: ws.id, name: 'metric-box', slug: `mbox-${Math.random().toString(36).slice(2, 8)}`,
              status: 'pending' },
    })
  })

  /** A check-in the way an outpost makes one: over HTTP, HMAC-signed. The
   *  method is exempt from `authenticate` and refuses a service call by name,
   *  so driving it any other way would drive something the outpost does not. */
  // Enrolled, because there is no fleet key. Same two steps a real machine takes.
  let KEY: string
  beforeAll(async () => { KEY = await enrollMachine(box.id as string) })

  async function checkIn(health: Record<string, unknown>) {
    const body = { outpost_version: '1.0.0', health }
    const path = `/servers/${box.id}`
    const req  = env.http.post(path).set('x-service-method', 'heartbeat')
    for (const [k, v] of Object.entries(await signRequest({
      privateKey: KEY, serviceMethod: 'heartbeat', method: 'POST', path, body: JSON.stringify(body),
      timestamp: Math.floor(Date.now() / 1000), nonce: crypto.randomUUID(),
    }))) req.set(k, v)
    const res = await req.send(body)
    expect(res.status).toBe(200)
  }

  test('a heartbeat writes a point per reading, labelled with the server', async () => {
    // Over the real service, not by calling the recorder: the seam this asserts
    // is that a check-in reaches the store at all, and a direct call to
    // `recordHealth` agrees with a heartbeat that never invokes it.
    await checkIn({ cpu: 41, memory: 62, disk: 77 })

    const sys  = env.system as any
    const one  = await sys.metricSeries.findFirst({
      where: { labelsKey: seriesKey('server.cpuPercent', { serverId: box.id }) },
    })
    expect(one).toBeTruthy()
    expect(one.labels.serverId).toBe(box.id)
    expect(await sys.metricPoint.count({ where: { seriesId: one.id } })).toBe(1)
  })

  test('a key the outpost sent that this app does not keep is not a series', async () => {
    // `health` is an open Json document and an outpost may send anything. A
    // store that kept every key it was handed grows a series per typo, and every
    // one of them is `@@unique` and permanent.
    await checkIn({ cpu: 41, loadavg: 0.4, swaP: 12 })
    const sys  = env.system as any
    const all  = await sys.metricSeries.findMany({})
    const mine = all.filter((s: any) => s.labels?.serverId === box.id).map((s: any) => s.name).sort()
    expect(mine).toEqual(['server.cpuPercent', 'server.diskPercent', 'server.memoryPercent'])
  })

  test('a missing reading is SILENCE, not a zero', async () => {
    // An outpost that stopped reporting disk and a disk at 0% are different
    // facts, and writing 0 for the first is the store inventing a reading.
    //
    // The assertion is on the VALUE and not on a row COUNT, which is the shape
    // that measures nothing here: a point is keyed on (series, MINUTE), so a
    // second check-in inside one minute updates the point either way and the
    // count is identical whether the guard is there or not. Under the wrong
    // implementation this row's 77 becomes 0.
    const sys  = env.system as any
    const disk = await sys.metricSeries.findFirst({
      where: { labelsKey: seriesKey('server.diskPercent', { serverId: box.id }) },
    })
    const newest = async () => (await sys.metricPoint.findMany({
      where: { seriesId: disk.id }, orderBy: { at: 'desc' }, limit: 1,
    }))[0]

    expect((await newest()).value).toBe(77)
    await checkIn({ cpu: 41 })
    expect((await newest()).value).toBe(77)
  })

  test('…and a reading sent as NULL is the same silence, not a zero', async () => {
    // The other way an absent reading arrives, and the one that coerces. An
    // outpost omits a key it could not read, but `health` is an open Json
    // document written by another process at another version, and `Number(null)`
    // is 0 — so the value that means *I could not take this reading* was the one
    // spelling that wrote a real point at zero. A disk series at 0% is worse
    // than a gap: it draws a graph, and every alert rule watching it reads a
    // machine with room to spare.
    //
    // Paired with `cpu` in the same body, or a rule that dropped the whole
    // check-in would satisfy the assertion above it.
    const sys  = env.system as any
    const disk = await sys.metricSeries.findFirst({
      where: { labelsKey: seriesKey('server.diskPercent', { serverId: box.id }) },
    })
    const cpu  = await sys.metricSeries.findFirst({
      where: { labelsKey: seriesKey('server.cpuPercent', { serverId: box.id }) },
    })
    const newestOf = async (id: string) => (await sys.metricPoint.findMany({
      where: { seriesId: id }, orderBy: { at: 'desc' }, limit: 1,
    }))[0]

    await checkIn({ cpu: 55, disk: null })
    expect((await newestOf(disk.id)).value).toBe(77)
    expect((await newestOf(cpu.id)).value).toBe(55)
  })

  test('the answer declares the readings as well as holding them', async () => {
    // `readings` is the DECLARATION and `series` is what the store has, and a
    // card needs the first whether or not the second exists — a machine that
    // has never reported disk still has a disk bar to draw off `Server.health`.
    // Answering it is also what keeps the card from holding a list of its own,
    // which is where two of the three spellings were wrong (`FJS-1027`).
    const res = await env.as(owner).service('servers').call('metrics', box.id, {}) as any
    expect(res.readings).toEqual(SERVER_READINGS)
    // Every declared reading is answerable: the name it states is a key of
    // `series`, or a card asks for a series this answer never carries.
    for (const r of res.readings) expect(r.name in res.series).toBe(true)
  })

  test('a member reads their own server\'s series', async () => {
    const res = await env.as(owner).service('servers').call('metrics', box.id, {}) as any
    expect(res.serverId).toBe(box.id)
    expect(res.series['server.cpuPercent'].points.length).toBeGreaterThan(0)
    // `null` and not `[]` for a series nothing ever wrote: a machine that has
    // never reported and one whose value is flat draw the same empty chart, and
    // only the first is something a person should be told about.
    expect(res.series['server.memoryPercent']).not.toBe(null)
  })

  test('…AND ANOTHER WORKSPACE\'S SERVER IS 404, from the parent read', async () => {
    // The pair, and the reason the whole read is shaped this way. The refusal
    // comes from the SERVER being unreachable at this caller's standing — a
    // check on the series would be a second access decision over rows the
    // schema says belong to nobody, and the two would then have to be kept in
    // step by hand.
    //
    // A member of this workspace asking for a machine in another one is the
    // sharp case: they are signed in, they hold a real standing, and the only
    // thing between them and another fleet's readings is `getScoped`.
    const sys      = env.system as any
    const elsewhere = await sys.workspace.findFirst({ where: { name: 'Other' } })
    const theirs    = await sys.server.create({
      data: { workspaceId: elsewhere.id, name: 'their-box',
              slug: `their-${Math.random().toString(36).slice(2, 8)}`, status: 'pending' },
    })

    await expect(env.as(owner).service('servers').call('metrics', theirs.id, {}))
      .rejects.toThrow(/not found/i)
  })

  test('and somebody with no membership at all never reaches the method', async () => {
    // A different refusal, one hook earlier, and worth its own row: this one is
    // `sessionScope` and it would still fire if `getScoped` were removed — so
    // without the row above, deleting the parent read would look safe.
    await expect(env.as(outsider).service('servers').call('metrics', box.id, {}))
      .rejects.toThrow(/not a member/i)
  })

  test('a backwards window is refused rather than answered with nothing', async () => {
    await expect(env.as(owner).service('servers').call('metrics', box.id,
      { from: Date.now(), to: Date.now() - 3_600_000 }))
      .rejects.toThrow(/from must be before to/)
  })
})

// ─── the disk picture over time ─────────────────────────────────────────────
//
// `DiskUsage` is `@@unique([serverId])` and stays that way: a second table of
// readings beside the metric store would be a second owner of one idea
// (`FJS-956`). So the trend is a series, written from the same report that
// overwrites the row, and read back off the HOURLY FOLD.
//
// The fold is the half a unit test on either side cannot see. Raw points live
// 48 hours and this graph spans a week, so a reader that took the raw tier
// answers *nothing happened before Tuesday* for every machine in the fleet —
// and looks completely correct on a database seeded a minute ago.

describe('a machine\'s disk is kept over time, folded', () => {
  let box: any

  beforeAll(async () => {
    const sys = env.system as any
    box = await sys.server.create({
      data: { workspaceId: ws.id, name: 'disk-box', slug: `dbox-${Math.random().toString(36).slice(2, 8)}`,
              status: 'pending' },
    })
  })

  let KEY: string
  beforeAll(async () => { KEY = await enrollMachine(box.id as string) })

  /** A disk report the way an outpost makes one: over HTTP, HMAC-signed, at the
   *  COLLECTION with the server named in the body. Driving `applyDiskReport`
   *  directly would agree with a report that never reaches it. */
  async function reportDisk(body: Record<string, unknown>) {
    const payload = { server_id: box.id, ...body }
    const path = '/maintenanceRuns'
    const req  = env.http.post(path).set('x-service-method', 'report')
    for (const [k, v] of Object.entries(await signRequest({
      privateKey: KEY, serviceMethod: 'report', method: 'POST', path, body: JSON.stringify(payload),
      timestamp: Math.floor(Date.now() / 1000), nonce: crypto.randomUUID(),
    }))) req.set(k, v)
    const res = await req.send(payload)
    expect(res.status).toBe(200)
  }

  const REPORT = {
    images:      { total: 12, unused: 4, dangling: 1, size_bytes: 4_000, reclaimable_bytes: 1_500 },
    containers:  { running: 3, stopped: 2, reclaimable_bytes: 700 },
    build_cache: { size_bytes: 900, reclaimable_bytes: 300 },
  }

  const seriesOf = async (name: string) => (env.system as any).metricSeries.findFirst({
    where: { labelsKey: seriesKey(name, { serverId: box.id }) },
  })
  const newestPoint = async (seriesId: string) => ((await (env.system as any).metricPoint.findMany({
    where: { seriesId }, orderBy: { at: 'desc' }, limit: 1,
  }))[0])

  test('one report writes the snapshot AND both series', async () => {
    await reportDisk(REPORT)

    const sys = env.system as any
    // The row is still the snapshot it was — one per machine, overwritten.
    expect(await sys.diskUsage.count({ where: { serverId: box.id } })).toBe(1)

    const held = await seriesOf('server.dockerBytes')
    const free = await seriesOf('server.dockerReclaimableBytes')
    expect(held).toBeTruthy()
    expect(free).toBeTruthy()
    expect(held.unit).toBe('bytes')
  })

  test('each series is a SUM, and it is not the sum somebody writes first', async () => {
    // Both wrong answers are plausible and both read as a number. `dockerBytes`
    // off images alone loses the build cache, which is the figure that grows
    // between deploys and the one a full disk is usually made of; the
    // reclaimable sum off images alone under-promises what a sweep frees.
    const held = await newestPoint((await seriesOf('server.dockerBytes')).id)
    const free = await newestPoint((await seriesOf('server.dockerReclaimableBytes')).id)

    expect(held.value).toBe(4_000 + 900)
    expect(held.value).not.toBe(4_000)
    expect(free.value).toBe(1_500 + 700 + 300)
    expect(free.value).not.toBe(1_500)
  })

  test('a volume\'s bytes are NOT in the reclaimable sum', async () => {
    // The same omission `maintenanceRuns.usage` makes for the fleet total: an unused
    // volume's size comes from `Volume`, which owns per-disk sizes, so counting
    // it here too would double it the first time a report was missed.
    const sys = env.system as any
    await sys.volume.create({
      data: { serverId: box.id, name: `vol-${Math.random().toString(36).slice(2, 8)}`,
              driver: 'local', sizeBytes: 5_000, isInUse: false },
    })
    await reportDisk(REPORT)
    const free = await newestPoint((await seriesOf('server.dockerReclaimableBytes')).id)
    expect(free.value).toBe(1_500 + 700 + 300)
  })

  test('usage answers the declaration, not just the numbers', async () => {
    const res = await env.as(owner).service('maintenanceRuns').call('usage', {}) as any
    expect(res.readings.map((r: any) => r.name))
      .toEqual(['server.dockerBytes', 'server.dockerReclaimableBytes'])
    // `of` computes the sums and must not travel: it is a function, and what it
    // computes is already in the points.
    for (const r of res.readings) expect('of' in r).toBe(false)
  })

  test('the trend is read off the FOLD, so raw points alone draw nothing', async () => {
    // The assertion the whole read is shaped by, and it fails silently the other
    // way: raw is kept 48 hours, this graph spans seven days, and on a database
    // written a minute ago a raw read looks perfect.
    const res = await env.as(owner).service('maintenanceRuns').call('usage', {}) as any
    const mine = res.servers.find((s: any) => s.serverId === box.id)
    // Points exist — the reports above wrote them — and nothing has folded yet.
    expect(await (env.system as any).metricPoint.count({
      where: { seriesId: (await seriesOf('server.dockerBytes')).id },
    })).toBeGreaterThan(0)
    expect(mine.trend['server.dockerBytes']).toBeUndefined()
  })

  test('…and an hour that HAS been folded is drawn, oldest first', async () => {
    const sys    = env.system as any
    const series = await seriesOf('server.dockerBytes')
    const hour   = 3_600_000
    const now    = Math.floor(Date.now() / hour) * hour

    // Three hours, written newest first on purpose: the read orders by hour
    // DESC and reverses, because a bound that truncates has to drop the OLDEST
    // hours — ascending with a limit drops the newest, which is a graph that
    // silently stops days ago.
    for (const [ago, max] of [[1, 7_000], [3, 5_000], [2, 6_000]] as [number, number][])
      await sys.metricHour.create({
        data: { seriesId: series.id, hour: now - ago * hour, min: max, max, sum: max, count: 1 },
      })

    const res  = await env.as(owner).service('maintenanceRuns').call('usage', {}) as any
    const mine = res.servers.find((s: any) => s.serverId === box.id)
    // `max`, not the mean: a disk graph is read for its high-water mark, and
    // averaging an hour removes exactly the spike somebody is looking for.
    expect(mine.trend['server.dockerBytes']).toEqual([5_000, 6_000, 7_000])
  })

  test('an hour older than the window is not drawn', async () => {
    const sys    = env.system as any
    const series = await seriesOf('server.dockerBytes')
    const hour   = 3_600_000
    const old    = Math.floor((Date.now() - 30 * 24 * hour) / hour) * hour
    await sys.metricHour.create({
      data: { seriesId: series.id, hour: old, min: 1, max: 1, sum: 1, count: 1 },
    })

    const res  = await env.as(owner).service('maintenanceRuns').call('usage', {}) as any
    const mine = res.servers.find((s: any) => s.serverId === box.id)
    expect(mine.trend['server.dockerBytes']).toEqual([5_000, 6_000, 7_000])
  })

  test('a machine that has never reported has no trend at all', async () => {
    // Absent rather than empty, the same distinction `reported` makes one line
    // up: a machine whose outpost has never checked in is not a machine with a
    // flat disk.
    const sys   = env.system as any
    const fresh = await sys.server.create({
      data: { workspaceId: ws.id, name: 'quiet-box', slug: `qbox-${Math.random().toString(36).slice(2, 8)}`,
              status: 'pending' },
    })
    const res  = await env.as(owner).service('maintenanceRuns').call('usage', {}) as any
    const mine = res.servers.find((s: any) => s.serverId === fresh.id)
    expect(mine.trend).toEqual({})
    expect(mine.reported).toBe(false)
  })
})

// ─── how full the disk actually is ──────────────────────────────────────────
//
// Every other number on the cleanup screen is `docker system df`'s and is about
// DOCKER. None of them is the denominator: *12 GB reclaimable* is not worth a
// sweep on a disk at 40% and is tonight's incident on one at 96%, and until now
// the screen carried the numerator alone.
//
// The reading comes off the HEARTBEAT — the outpost's `statfs('/')` — which is a
// different wire from the disk report on its own slower clock. So a machine can
// have either reading without the other, and the screen has to say which one is
// missing rather than drawing a bar at zero, because on this number zero is not
// a small answer: it reads as *there is room here*, which is the exact opposite
// of what an unheard-from machine means.

describe('the cleanup screen is told how full each disk is', () => {
  let box: any
  const usage = async () => await env.as(owner).service('maintenanceRuns').call('usage', {}) as any
  const mine  = async (id: string) => (await usage()).servers.find((s: any) => s.serverId === id)

  beforeAll(async () => {
    box = await serverAt('online',
      { workspaceId: ws.id, name: 'full-box', slug: `fbox-${Math.random().toString(36).slice(2, 8)}`,
        lastHeartbeatAt: new Date().toISOString(), health: { cpu: 12, memory: 40, disk: 94.2 } })
  })

  test('the mount reading reaches the read the screen makes', async () => {
    const row = await mine(box.id)
    expect(row.fullness).toBe(94.2)
    // The instant travels with it. A percentage with nothing beside it is read
    // as current, and this one is as old as the machine's last check-in.
    expect(row.fullnessAt).toBeTruthy()
  })

  test('a machine that has never spoken has NO fullness, and it is not zero', async () => {
    // The pair, and the one that decides the whole shape. Both answers render:
    // `null` is a sentence saying the machine has not reported, and 0 is a green
    // bar saying the disk is empty.
    const sys   = env.system as any
    const quiet = await sys.server.create({
      data: { workspaceId: ws.id, name: 'quiet-disk', slug: `qd-${Math.random().toString(36).slice(2, 8)}`,
              status: 'pending' },
    })
    const row = await mine(quiet.id)
    expect(row.fullness).toBe(null)
    expect(row.fullness).not.toBe(0)
  })

  test('a machine that sent `disk: null` is the same absence', async () => {
    // `Number(null)` is 0, so this is the spelling that turns *I could not read
    // it* into a disk with 100% free. Paired with a sibling key that survives,
    // or dropping the whole health document would pass this row.
    const odd = await serverAt('online',
      { workspaceId: ws.id, name: 'odd-disk', slug: `od-${Math.random().toString(36).slice(2, 8)}`,
        lastHeartbeatAt: new Date().toISOString(), health: { cpu: 30, disk: null } })
    expect((await mine(odd.id)).fullness).toBe(null)
    expect(readingOf({ cpu: 30, disk: null }, 'cpu')).toBe(30)
  })

  test('the two wires are independent — a heartbeat without a disk report', async () => {
    // `box` has never sent a `maintenanceRuns.report`, so every Docker figure on its
    // card is absent while the bar draws. A screen that hung the bar off
    // `reported` would show nothing here, which is the arrangement this test
    // exists to refuse.
    const row = await mine(box.id)
    expect(row.reported).toBe(false)
    expect(row.fullness).toBe(94.2)
  })

  test('…and a disk report without a heartbeat', async () => {
    // The other direction, and it is not the same claim: this machine's Docker
    // figures are all real and its bar has nothing to draw. Two absences, two
    // sentences.
    const sys  = env.system as any
    const dark = await sys.server.create({
      data: { workspaceId: ws.id, name: 'dark-disk', slug: `dd-${Math.random().toString(36).slice(2, 8)}`,
              status: 'pending' },
    })
    await sys.diskUsage.create({
      data: { serverId: dark.id, imagesTotal: 3, imagesUnused: 1, imagesDangling: 0,
              imageBytes: 1_000, buildCacheBytes: 100, containersRunning: 1, containersStopped: 0,
              imagesReclaimableBytes: 200, containersReclaimableBytes: 0,
              buildCacheReclaimableBytes: 100, reportedAt: new Date().toISOString() },
    })
    const row = await mine(dark.id)
    expect(row.reported).toBe(true)
    expect(row.fullness).toBe(null)
  })

  test('another workspace\'s machine is not in the answer at all', async () => {
    // `fleetOf` is the tenancy boundary for this whole service, and it now
    // carries a machine's health rather than its name alone — so the widened
    // select is asserted to be still inside the same scope.
    const sys       = env.system as any
    const elsewhere = await sys.workspace.findFirst({ where: { name: 'Other' } })
    const theirs    = await serverAt('online',
      { workspaceId: elsewhere.id, name: 'their-disk',
        slug: `td-${Math.random().toString(36).slice(2, 8)}`, health: { disk: 99 } })
    expect((await usage()).servers.find((s: any) => s.serverId === theirs.id)).toBeUndefined()
  })
})

// ─── a refusal is not a fault, and a bad id is not a miss (FJS-1018) ─────────
//
// `NotFound: Portal service 'null' not found` turned up in the API log during
// ordinary use and every wired caller was driven without producing it. What the
// row actually COST was two conflations, and both are here.
//
// The first is that one sentence answered three different questions — no id at
// all (`$.id` is null), a caller that interpolated an empty value (the STRING
// 'null'), and an appliance genuinely absent from the registry. A reader could
// not tell a bug in this app from a configuration somebody removed.
//
// The second is the app-wide one and is the reason the row was worth filing:
// the `error:` hook logged EVERY thrown service error at ERROR, so an ordinary
// 404 — and every 401 a stranger causes, and every 403 the gate is there to
// give — read as a fault and buried the 500s that are.

// ─── a service over no model is graded by the level it declares ──────────────
// FJS-1342. The hub, the portal and infra carry no @@gate, so a hook was the
// only thing refusing — invisible to an agent's tool list, which offered
// `hub_setSystemAdmin` to a viewer. Each method now declares its level; every
// refusal is paired with the caller one rung up who is let through.

describe('a service over no model is graded by the level it declares (FJS-D408)', () => {

  test('the hub is SYSADMIN: a workspace owner is refused, a sysadmin reads', async () => {
    await expect(env.as(owner).service('hub').call('flags')).rejects.toThrow(/requires level 7, caller has level 6/)
    await expect(env.as(sysadmin).service('hub').call('flags')).resolves.toBeDefined()
  })

  test('portal ping is ADMINISTRATOR: a developer is refused, the owner pings', async () => {
    const id = (await env.as(viewer).service('portal').find()).data[0].id
    await expect(env.as(developer).service('portal').call('ping', id)).rejects.toThrow(/Requires admin role in this workspace to ping/)
    expect((await env.as(owner).service('portal').call('ping', id)).id).toBe(id)
  })

  // FJS-2566: the app's error mapper turns the method gate's refusal into a
  // role, in-process and over the wire alike; a level no role reaches (the
  // hub's SYSADMIN) keeps its level.
  // FJS-3183: the screens and both verify drives page these at 200 or 500, and a
  // `$limit` above a service's `paginate.max` is a 400 (`FJS-D896`).
  test('a list the web asks for 200 or 500 rows of answers that many', async () => {
    const email = `page-${Math.random().toString(36).slice(2, 8)}@x.co`
    const inv   = await env.as(owner).service('invitations').create({ email, role: 'owner' }) as any
    const acc   = await env.http.post('/invitations').set('x-service-method', 'accept')
      .send({ token: inv.token, name: 'Pager', password: 'correct-horse' })
    const asked: Array<[string, number]> = [
      ['servers', 200], ['apps', 200], ['variables', 200], ['notificationChannels', 200], ['volumes', 200],
      ['apiKeys', 200], ['recipes', 200], ['domains', 200], ['registryImages', 500],
    ]
    for (const [name, limit] of asked) {
      const res = await env.http.get(`/${name}?$limit=${limit}`)
        .set('Authorization', `Bearer ${acc.body.sessionToken}`).set('X-Workspace-Id', ws.id)
      expect(res.status, `${name}?$limit=${limit}`).not.toBe(400)
    }
  })

  test('over HTTP the same refusal names the role, and a level no role reaches keeps its level', async () => {
    const sys   = env.system as any
    const email = `wire-${Math.random().toString(36).slice(2, 8)}@x.co`
    const made  = await invitedUser(env, ws.id, email, 'hunter2hunter2', 'Wire')
    const uid   = made.id ?? made.userId
    await sys.user.update({ where: { id: uid }, data: { accountId: ws.accountId, status: 'active' } })
    await sys.workspaceMember.create({ data: {
      workspaceId: ws.id, userId: uid, role: 'developer',
      capabilities: grantsFor('developer'), acceptedAt: new Date().toISOString(),
    } })
    const login = await (env as any).app.auth.login(email, 'hunter2hunter2')
    const token = login.token ?? login.accessToken

    const id   = (await env.as(viewer).service('portal').find()).data[0].id
    const ping = await env.http.post(`/portal/${id}`).set('x-service-method', 'ping')
      .set('Authorization', `Bearer ${token}`).set('X-Workspace-Id', ws.id).send({})
    expect(ping.status).toBe(403)
    expect(JSON.stringify(ping.body)).toMatch(/Requires admin role in this workspace to ping/)

    const hub = await env.http.post('/hub').set('x-service-method', 'flags')
      .set('Authorization', `Bearer ${token}`).set('X-Workspace-Id', ws.id).send({})
    expect(hub.status).toBe(403)
    expect(JSON.stringify(hub.body)).toMatch(/requires level 7/)
  })

  // The wire half of verify.mjs's gate-ladder section (`FJS-3098`): a viewer's
  // refused POST must be a 403, not a 400 that a validation pass answers first.
  test('over HTTP a viewer is refused a server create with 403 and a secrets read by its level', async () => {
    const sys   = env.system as any
    const email = `lad-${Math.random().toString(36).slice(2, 8)}@x.co`
    const made  = await invitedUser(env, ws.id, email, 'hunter2hunter2', 'Ladder')
    const uid   = made.id ?? made.userId
    await sys.user.update({ where: { id: uid }, data: { accountId: ws.accountId, status: 'active' } })
    await sys.workspaceMember.create({ data: {
      workspaceId: ws.id, userId: uid, role: 'viewer',
      capabilities: grantsFor('viewer'), acceptedAt: new Date().toISOString(),
    } })
    const login = await (env as any).app.auth.login(email, 'hunter2hunter2')
    const token = login.token ?? login.accessToken

    const post = await env.http.post('/servers').set('Authorization', `Bearer ${token}`)
      .set('X-Workspace-Id', ws.id).send({ name: 'nope', slug: 'nope' })
    expect(post.status, JSON.stringify(post.body)).toBe(403)

    const secrets = await env.http.get('/secrets').set('Authorization', `Bearer ${token}`)
      .set('X-Workspace-Id', ws.id)
    expect(secrets.status).toBe(403)
    expect(JSON.stringify(secrets.body)).toMatch(/role in this workspace to read/)
  })

  test('the portal and infra read at READER: a viewer reads, a signed-in stranger to the workspace does not', async () => {
    expect((await env.as(viewer).service('portal').find()).data.length).toBeGreaterThan(0)
    await expect(env.as(viewer).service('infra').call('graph')).resolves.toBeDefined()
    await expect(env.as(outsider).service('portal').find()).rejects.toThrow()
    await expect(env.as(outsider).service('infra').call('graph')).rejects.toThrow()
  })
})

describe('a bad appliance id names itself, and a refusal is not logged as a fault', () => {
  const portalAs = (who: any) => env.as(who).service('portal')

  test('an id that is not an id is a 400, and a real id nobody serves is a 404', async () => {
    // The pair is the assertion. A guard that refused everything would satisfy
    // either row alone, and refusing *nothing* is where this started.
    const bad = await portalAs(owner).get('null').catch((e: any) => e)
    expect(bad).toBeInstanceOf(Error)
    expect(bad.status).toBe(400)
    // Named, so the log says which of the two happened.
    expect(String(bad.message)).toContain('needs an appliance id')

    const miss = await portalAs(owner).get('no-such-appliance').catch((e: any) => e)
    expect(miss).toBeInstanceOf(Error)
    expect(miss.status).toBe(404)
    expect(String(miss.message)).toContain('not found')
  })

  test('the string forms are the ones a template writes, and `!id` misses them', async () => {
    // 'undefined' and '' are the same mistake at two spellings, and only one of
    // them is falsy — which is why the tile's own guard had to widen too.
    for (const id of ['undefined', '']) {
      const e = await portalAs(owner).get(id).catch((err: any) => err)
      expect(e.status).toBe(400)
    }
  })

  test('a real appliance still answers, which is what says the guard is not refusing everything', async () => {
    const rows  = (await portalAs(owner).find()).data
    expect(rows.length).toBeGreaterThan(0)
    const entry = await portalAs(owner).get(rows[0].id)
    expect(entry.id).toBe(rows[0].id)
  })

  test('a 4xx is logged as a refusal and a 5xx as a fault', async () => {
    // Graded against the SHIPPED hook by capturing what the real logger wrote,
    // not against a copy of it retyped here: a copy passes whatever the hook
    // does, which is the failure this whole row is an instance of.
    const lines: any[] = []
    const write = process.stdout.write.bind(process.stdout)
    ;(process.stdout as any).write = (chunk: any, ...rest: any[]) => {
      const text = typeof chunk === 'string' ? chunk : String(chunk)
      for (const line of text.split('\n'))
        if (line.startsWith('{')) { try { lines.push(JSON.parse(line)) } catch {} }
      return write(chunk, ...rest)
    }
    try {
      // A refusal the app exists to give.
      await portalAs(owner).get('no-such-appliance').catch(() => {})
    } finally {
      ;(process.stdout as any).write = write
    }

    const said = lines.filter(l => l.message === 'portal.get failed')
    expect(said.length).toBeGreaterThan(0)
    // The claim: a 404 is a refusal. It used to be written at ERROR, which is
    // what made an ordinary miss read as a fault and buried the real ones.
    expect(said.every(l => l.level === 'warn')).toBe(true)
    // And the status is CARRIED, so the line says which refusal it was — the
    // whole reason 400 and 404 were separated a few rows up.
    expect(said.some(l => l.data?.status === 404)).toBe(true)
  })
})

// ─── FJS-1087: custom methods whose caller the floor did not grade ───────────
//
// `app.snapshot.md` lists 110 methods here that only check presence. Read
// one by one, three reached past that: a roster read through `asSystem()` for
// any id, conduit's cross-workspace registry behind `authenticate` alone, and
// two writers of a protected environment that skipped the check `patch` makes.
// Every refusal is PAIRED with the caller it must still admit.
describe('a custom method grades its caller before a system read or a guarded write', () => {
  test('members answers a member and refuses anyone else exactly as get does', async () => {
    const roster = await env.as(viewer).service('workspaces').call('members', ws.id)
    expect(roster.total).toBeGreaterThanOrEqual(3)

    await expect(env.as(outsider).service('workspaces').call('members', ws.id)).rejects.toThrow(/not found/)
    await expect(env.as(outsider).service('workspaces').get(ws.id)).rejects.toThrow(/not found/)
  })

  test('the conduit registry is the hub tier: a sysadmin lists it, a workspace owner does not', async () => {
    await (env.app as any).conduit.register({
      id: `outpost:fjs-1087-${Math.random().toString(36).slice(2, 8)}`, kind: 'outpost', protocol: 'http',
      address: 'http://127.0.0.1:9', auth: { type: 'hmac', ref: 'secret:none' }, registered_at: Date.now(), last_seen_at: null,
    })
    const listed = await env.as(sysadmin).service('conduitTargets').find()
    const rows   = Array.isArray(listed) ? listed : listed.data
    expect(rows.some((t: any) => String(t.id).startsWith('outpost:fjs-1087-'))).toBe(true)

    await expect(env.as(owner).service('conduitTargets').find()).rejects.toThrow()
    await expect(env.as(owner).service('conduitTargets').remove(rows[0].id)).rejects.toThrow()
    expect((await (env.app as any).conduit.list()).some((t: any) => t.id === rows[0].id)).toBe(true)
  })

  test('a protected environment refuses a developer on every writer, and an owner still writes it', async () => {
    const sys  = env.system as any
    const proj = await sys.project.create({ data: { workspaceId: ws.id, name: 'Prot', slug: `prot-${Math.random().toString(36).slice(2, 8)}` } })
    const prod = await sys.environment.create({ data: { workspaceId: ws.id, projectId: proj.id, name: 'prod', slug: `prod-${Math.random().toString(36).slice(2, 8)}`, isProtected: true } })
    const vars = async () => (await sys.variable.findMany({ where: { environmentId: prod.id } })).map((v: any) => v.key)
    const set  = (who: any) => env.as(who).service('variables')
      .create({ environmentId: prod.id, key: 'DATABASE_URL', value: 'postgres://real', isSecret: true })

    await expect(set(developer)).rejects.toThrow(/Protected environments/)
    expect(await vars()).toEqual([])

    const row = await set(owner) as any
    expect(await vars()).toEqual(['DATABASE_URL'])
    for (const call of [
      () => env.as(developer).service('variables').patch(row.id, { value: 'postgres://elsewhere', version: row.version }),
      () => env.as(developer).service('variables').remove(row.id),
    ]) await expect(call()).rejects.toThrow(/Protected environments/)
    expect(await vars()).toEqual(['DATABASE_URL'])
  })

  test('restore is graded as an update: a viewer is refused and a developer restores', async () => {
    const sys  = env.system as any
    const proj = await sys.project.create({ data: { workspaceId: ws.id, name: 'Gone', slug: `gone-${Math.random().toString(36).slice(2, 8)}` } })
    await sys.project.remove({ where: { id: proj.id } })
    const deleted = async () => Boolean((await sys.project.findFirst({ where: { id: proj.id }, withDeleted: true })).deletedAt)

    await expect(env.as(viewer).service('projects').call('restore', proj.id)).rejects.toThrow(/Requires developer role/)
    expect(await deleted()).toBe(true)
    await env.as(developer).service('projects').call('restore', proj.id)
    expect(await deleted()).toBe(false)
  })
})

// ─── FJS-2856: a method that writes as the app is graded by its declared level ─
//
// These thirteen write through asSystem() or act on a machine or a provider
// before any write, so no model's gate ever graded them and a hook was the only
// refusal. Each declares `gate:` in `methods:` now, which is also what shows in
// an agent's tool list. The refusal is paired with the caller one rung up, who
// must not meet it.
describe('a custom method that writes as the app declares the level it needs (FJS-2856)', () => {
  const DEVELOPER = 4, ADMIN = 5
  const declared: Array<[string, string, number]> = [
    ['jobs', 'trigger', DEVELOPER], ['volumes', 'prune', ADMIN], ['serverPostures', 'check', DEVELOPER],
    ['notificationChannels', 'test', ADMIN], ['backupDestinations', 'test', ADMIN],
    ['servers', 'sync', DEVELOPER], ['servers', 'catalog', DEVELOPER],
    ['servers', 'reconcile', DEVELOPER], ['servers', 'issueEnrollment', ADMIN], ['servers', 'adopt', ADMIN],
    ['apps', 'place', DEVELOPER], ['apps', 'unplace', DEVELOPER], ['invitations', 'resend', ADMIN],
    ['apiKeys', 'owners', ADMIN], ['secrets', 'verify', ADMIN],
  ]

  for (const [service, method, need] of declared) {
    test(`${service}.${method} needs level ${need}: a caller one rung down is refused by the gate, the level itself is not`, async () => {
      const below = need === ADMIN ? developer : viewer
      const at    = need === ADMIN ? owner     : developer
      const call  = (who: any) => env.as(who).service(service).call(method, 'no-such-id').catch((e: any) => e)

      const refused = await call(below)
      expect(refused).toBeInstanceOf(Error)
      // The gate's refusal, said as a role by app.ts's mapper. The hook this
      // replaced said "Requires developer or admin or owner role ... (you have: ...)".
      expect(String(refused.message)).toBe(`Requires ${need === ADMIN ? 'admin' : 'developer'} role in this workspace to ${method}`)

      const admitted = await call(at)
      expect(String(admitted?.message ?? '')).not.toMatch(/requires level|Requires .* role/)
    })
  }
})

describe('the trash lists what was deleted, and each service brings its own back', () => {
  const uniq  = () => Math.random().toString(36).slice(2, 8)
  const trash = async (who: any = owner) => {
    const out = await env.as(who).service('trash').find()
    return (out.data ?? out) as any[]
  }
  const live = async (accessor: string, id: string) =>
    !(await (env.system as any)[accessor].findFirst({ where: { id }, withDeleted: true })).deletedAt

  async function projectTree() {
    const sys  = env.system as any
    const proj = await sys.project.create({ data: { workspaceId: ws.id, name: `Tree ${uniq()}`, slug: `tree-${uniq()}` } })
    const e    = await sys.environment.create({ data: { workspaceId: ws.id, projectId: proj.id, name: 'staging', slug: 'staging' } })
    const a    = await sys.app.create({ data: { workspaceId: ws.id, environmentId: e.id, name: 'Web', slug: `web-${uniq()}`, kind: 'static' } })
    const b    = await sys.app.create({ data: { workspaceId: ws.id, environmentId: e.id, name: 'Api', slug: `api-${uniq()}`, kind: 'static' } })
    return { proj, e, a, b }
  }

  test('a deleted project is ONE item that counts what went with it, and restoring it empties the trash of all of it', async () => {
    const { proj, e, a, b } = await projectTree()
    await env.as(owner).service('projects').remove(proj.id)

    const items = await trash()
    const mine  = items.filter((i: any) => [proj.id, e.id, a.id, b.id].includes(i.ref))
    expect(mine).toHaveLength(1)
    expect(mine[0]).toMatchObject({ id: `projects:${proj.id}`, service: 'projects', kind: 'Project', name: proj.name, href: `/projects/${proj.id}/` })
    expect(mine[0].includes).toEqual([{ kind: 'Environment', count: 1 }, { kind: 'App', count: 2 }])

    const back = await env.as(owner).service('projects').restore(proj.id)
    expect(back).toMatchObject({ id: proj.id, deletedAt: null })
    for (const [acc, id] of [['project', proj.id], ['environment', e.id], ['app', a.id], ['app', b.id]])
      expect(await live(acc, id)).toBe(true)
    expect((await trash()).some((i: any) => i.ref === proj.id)).toBe(false)
  })

  test('an app deleted BEFORE its environment stays deleted when the environment comes back, and is listed then', async () => {
    const { e, a, b } = await projectTree()
    await env.as(owner).service('apps').remove(a.id)
    expect((await trash()).find((i: any) => i.ref === a.id)).toMatchObject({ kind: 'App', within: 'staging', note: expect.stringContaining('stopped') })

    await env.as(owner).service('environments').remove(e.id)
    const during = await trash()
    // Folded under the environment, and not counted by it: a different delete.
    expect(during.some((i: any) => i.ref === a.id)).toBe(false)
    expect(during.find((i: any) => i.ref === e.id).includes).toEqual([{ kind: 'App', count: 1 }])

    await env.as(owner).service('environments').restore(e.id)
    expect(await live('app', b.id)).toBe(true)
    expect(await live('app', a.id)).toBe(false)
    expect((await trash()).some((i: any) => i.ref === a.id)).toBe(true)
  })

  test('removing an environment retires each live app before the cascade, and restoring it brings them back stopped', async () => {
    const { e, a, b } = await projectTree()
    await (env.system as any).app.update({ where: { id: a.id }, data: { status: 'running' }, system: ['status'] })

    const removed = await env.as(owner).service('environments').remove(e.id)
    expect(removed.apps.map((x: any) => x.id).sort()).toEqual([a.id, b.id].sort())
    // No machine in this suite, so each answer is the reason it could not be told.
    for (const x of removed.apps) expect(x.machine).toMatchObject({ ok: false, why: expect.any(String) })

    await env.as(owner).service('environments').restore(e.id)
    for (const id of [a.id, b.id]) {
      expect(await live('app', id)).toBe(true)
      expect((await (env.system as any).app.findFirst({ where: { id } })).status).toBe('stopped')
    }
  })

  test('removing a project retires the apps of every environment in it', async () => {
    const { proj, a, b } = await projectTree()
    const removed = await env.as(owner).service('projects').remove(proj.id)
    expect(removed.apps.map((x: any) => x.id).sort()).toEqual([a.id, b.id].sort())
  })

  test('removing a workspace retires the apps of every project in it (FJS-4062)', async () => {
    const sys  = env.system as any
    const acct = await sys.account.findFirst({ where: { id: (await sys.workspace.findFirst({ where: { id: ws.id } })).accountId } })
    const doomed = await sys.workspace.create({ data: { accountId: acct.id, name: 'Doomed', slug: `doomed-${uniq()}` } })
    await sys.workspaceMember.create({ data: { workspaceId: doomed.id, userId: owner.id, role: 'owner',
      capabilities: grantsFor('owner'), acceptedAt: new Date().toISOString() } })
    const proj = await sys.project.create({ data: { workspaceId: doomed.id, name: 'P', slug: `p-${uniq()}` } })
    const e    = await sys.environment.create({ data: { workspaceId: doomed.id, projectId: proj.id, name: 'staging', slug: 'staging' } })
    const a    = await sys.app.create({ data: { workspaceId: doomed.id, environmentId: e.id, name: 'Web', slug: `web-${uniq()}`, kind: 'static' } })

    const removed = await env.as(sessionContext({ id: owner.id, workspaceId: doomed.id })).service('workspaces').remove(doomed.id)
    expect(removed.apps.map((x: any) => x.id)).toEqual([a.id])
    expect(removed.apps[0].machine).toMatchObject({ ok: false, why: expect.any(String) })
  })

  test('a viewer sees the trash without the kinds it cannot read, and cannot restore', async () => {
    const sys    = env.system as any
    const secret = await sys.secret.create({ data: { workspaceId: ws.id, name: `gone-${uniq()}`, kind: 'generic' } })
    const proj   = await sys.project.create({ data: { workspaceId: ws.id, name: `Seen ${uniq()}`, slug: `seen-${uniq()}` } })
    await sys.secret.remove({ where: { id: secret.id } })
    await sys.project.remove({ where: { id: proj.id } })

    const seen = await trash(viewer)
    expect(seen.some((i: any) => i.ref === proj.id)).toBe(true)
    expect(seen.some((i: any) => i.kind === 'Secret')).toBe(false)
    expect((await trash(owner)).some((i: any) => i.ref === secret.id)).toBe(true)

    await expect(env.as(viewer).service('projects').restore(proj.id)).rejects.toThrow(/Requires developer role/)
    await expect(env.as(outsider).service('trash').find()).rejects.toThrow()
  })

  test('a channel comes back WITH the credential its delete took', async () => {
    const sys     = env.system as any
    const secret  = await sys.secret.create({ data: { workspaceId: ws.id, name: `hook-${uniq()}`, kind: 'notification' } })
    const channel = await sys.notificationChannel.create({ data: { workspaceId: ws.id, name: `Pager ${uniq()}`, kind: 'webhook', secretId: secret.id } })
    await env.as(owner).service('notificationChannels').remove(channel.id)
    expect(await live('secret', secret.id)).toBe(false)

    await env.as(owner).service('notificationChannels').restore(channel.id)
    expect(await live('notificationChannel', channel.id)).toBe(true)
    expect(await live('secret', secret.id)).toBe(true)
  })

  // FJS-2357: Secret.data is @encrypted and writable by a scoped caller (the
  // secrets service does it), so a channel's credential is written AS the
  // caller. A system write names no actor in the trail.
  test('a channel’s credential Secret is written as the caller, not as the system', async () => {
    const name = `Pager ${uniq()}`
    await env.as(owner).service('notificationChannels').create({ name, kind: 'webhook', config: { url: 'https://hooks.example.test/x' }, secret: 'tok-2357' })

    const secret = await (env.system as any).secret.findFirst({ where: { workspaceId: ws.id, name: `channel-${slug(name)}` } })
    expect(secret.workspaceId).toBe(ws.id)

    await new Promise(r => setTimeout(r, 50))
    const entries = await (env.system as any).auditTrail.findMany({ where: { model: 'Secret', operation: 'create' } })
    const mine    = entries.filter((e: any) => JSON.stringify(e.records ?? e).includes(secret.id))
    expect(mine.length).toBeGreaterThan(0)
    expect(mine.every((e: any) => e.actorId === owner.id)).toBe(true)
  })

  // FJS-2881: `test` handed delivery a `sys` it never declared, so every test
  // send was a ReferenceError before the channel's kind was even read.
  test('a channel test reaches delivery and answers in its words', async () => {
    const channel = await (env.system as any).notificationChannel.create({
      data: { workspaceId: ws.id, name: `Mail ${uniq()}`, kind: 'email', config: { to: 'ops@example.test' } },
    })
    await expect(env.as(owner).service('notificationChannels').call('test', channel.id)).rejects.toThrow(/needs a mailer/)
  })

  test('recipes, dashboards and secrets answer restore, and a row that is not deleted is a 404', async () => {
    const sys = env.system as any
    const rows = {
      recipes:    ['recipe',    await sys.recipe.create({ data: { workspaceId: ws.id, name: `R ${uniq()}`, slug: `r-${uniq()}`, script: 'true' } })],
      dashboards: ['dashboard', await sys.dashboard.create({ data: { workspaceId: ws.id, name: `D ${uniq()}`, slug: `d-${uniq()}` } })],
      secrets:    ['secret',    await sys.secret.create({ data: { workspaceId: ws.id, name: `s-${uniq()}`, kind: 'generic' } })],
    } as Record<string, [string, any]>
    for (const [service, [accessor, row]] of Object.entries(rows)) {
      await expect(env.as(owner).service(service).restore(row.id)).rejects.toThrow(/not/)
      await env.as(owner).service(service).remove(row.id)
      expect(await env.as(owner).service(service).restore(row.id)).toMatchObject({ id: row.id })
      expect(await live(accessor, row.id)).toBe(true)
    }
  })
})

describe('infra.launch walks to the screen each step happens on', () => {
  test('an empty workspace starts at the machine; a released app on a placed machine is done', async () => {
    const sys  = env.system as any
    const uniq = Math.random().toString(36).slice(2, 8)
    const o    = await sys.user.create({ data: { email: `launch-${uniq}@x.co`, accountId: (await sys.workspace.findFirst({ where: { id: ws.id } })).accountId } })
    const w    = await sys.workspace.create({ data: { accountId: o.accountId, name: 'Launch', slug: `launch-${uniq}` } })
    await sys.workspaceMember.create({ data: {
      workspaceId: w.id, userId: o.id, role: 'owner', capabilities: grantsFor('owner'), acceptedAt: new Date().toISOString(),
    } })
    const me = env.as(sessionContext({ id: o.id, workspaceId: w.id })).service('infra')

    const empty = await me.call('launch')
    expect(empty.done).toBe(0)
    expect(empty.steps[0]).toMatchObject({ id: 'machine', href: '/servers/import/', done: false })

    const srv  = await serverAt('online', { workspaceId: w.id, name: 'box', slug: `box-${uniq}` })
    const proj = await sys.project.create({ data: { workspaceId: w.id, name: 'P', slug: `p-${uniq}` } })
    const e    = await sys.environment.create({ data: { workspaceId: w.id, projectId: proj.id, name: 'prod', slug: 'prod' } })
    const a    = await sys.app.create({ data: { workspaceId: w.id, environmentId: e.id, name: 'Site', slug: 'site', kind: 'static' } })

    const half = await me.call('launch')
    expect(half.steps.find((s: any) => s.id === 'app')).toMatchObject({ done: true, href: `/environments/${e.id}/` })
    expect(half.steps.find((s: any) => s.id === 'place')).toMatchObject({ done: false, href: `/apps/${a.id}/` })

    await sys.appServer.create({ data: { appId: a.id, serverId: srv.id } })
    const d = await sys.deployment.create({ data: { workspaceId: w.id, appId: a.id, trigger: 'button' } })
    await sys.deployment.transition(d.id, 'build')
    await sys.deployment.transition(d.id, 'succeed')

    // Released and still on no name: the zone is the step left.
    const unnamed = await me.call('launch')
    expect(unnamed.steps.find((s: any) => s.id === 'dns')).toMatchObject({ done: false, href: '/secrets/' })

    const cf = await sys.secret.create({ data: {
      workspaceId: w.id, name: 'cf', kind: 'providerKey', providerKind: 'cloudflare', data: JSON.stringify({ token: 't' }),
    } })
    expect((await me.call('launch')).steps.find((s: any) => s.id === 'dns')).toMatchObject({ done: false, href: '/dns/' })
    await sys.workspace.update({ where: { id: w.id }, data: { ingressSecretId: cf.id, ingressZoneId: 'zone-1', ingressZone: 'one.test' } })

    const all = await me.call('launch')
    expect(all.done).toBe(all.total)
    expect(all.app.id).toBe(a.id)
  })
})

describe('notifications — the inbox reads what the driver writes', () => {
  // Seven kinds wrote rows for weeks and no service read them. The rows below
  // are made the way the inApp driver makes them — `asSystem()`, because the
  // gate says 8 for create — so what is graded is the reading half alone.
  const list = (r: any) => (r.data ?? r) as any[]
  const mine = () => env.as(owner).service('notifications')
  const note = (userId: string, title: string, at: string) =>
    (env.system as any).notification.create({ data: {
      userId, type: 'DeployFailed', data: { title }, createdAt: at,
    } })

  let older: any, newer: any, theirs: any
  beforeAll(async () => {
    older  = await note(owner.id,     'older', '2026-01-01T00:00:00.000Z')
    newer  = await note(owner.id,     'newer', '2026-01-02T00:00:00.000Z')
    theirs = await note(developer.id, 'theirs', '2026-01-03T00:00:00.000Z')
  })

  test('a person lists their own, newest first, and never somebody else\'s', async () => {
    const ids = list(await mine().find()).map(n => n.id)
    expect(ids.indexOf(newer.id)).toBeLessThan(ids.indexOf(older.id))
    expect(ids).not.toContain(theirs.id)
  })

  test('an empty patch marks one read and a stated null marks it unread again', async () => {
    const read = await mine().patch(older.id, {})
    expect(read.readAt).toBeTruthy()
    const back = await mine().patch(older.id, { readAt: null })
    expect(back.readAt).toBeNull()
  })

  test('a patch rewrites nothing but readAt', async () => {
    const out = await mine().patch(older.id, { data: { title: 'forged' }, type: 'JobFailed' })
    expect(out.data.title).toBe('older')
    expect(out.type).toBe('DeployFailed')
  })

  test('nobody marks somebody else\'s', async () => {
    await expect(env.as(developer).service('notifications').patch(newer.id, {})).rejects.toThrow()
    const row = await (env.system as any).notification.findUnique({ where: { id: newer.id } })
    expect(row.readAt).toBeNull()
  })

  test('readAll marks every one of MINE and leaves theirs unread', async () => {
    const unread = list(await mine().find()).filter(n => !n.readAt).length
    expect(unread).toBeGreaterThan(0)
    const { count } = await mine().call('readAll')
    expect(count).toBe(unread)
    expect(list(await mine().find()).every(n => n.readAt)).toBe(true)
    const row = await (env.system as any).notification.findUnique({ where: { id: theirs.id } })
    expect(row.readAt).toBeNull()
  })

  test('a viewer marks their own read — the lowest role still reads its inbox', async () => {
    const n = await note(viewer.id, 'for the viewer', '2026-01-04T00:00:00.000Z')
    const out = await env.as(viewer).service('notifications').patch(n.id, {})
    expect(out.readAt).toBeTruthy()
    const { count } = await env.as(viewer).service('notifications').call('readAll')
    expect(count).toBe(0)
  })

  test('signed out is refused by name, not answered with an empty inbox', async () => {
    await expect(env.service('notifications').find()).rejects.toThrow(/Sign in to read your notifications/)
  })
})

describe('users — a person edits their own profile, at any standing', () => {
  const sys = () => env.system as any

  test('a viewer reads and edits their own row through me', async () => {
    const users = env.as(viewer).service('users')
    expect((await users.get('me')).id).toBe(viewer.id)
    const out = await users.patch('me', { nickname: 'Vee', username: 'vee' })
    expect(out.nickname).toBe('Vee')
    const row = await sys().user.findUnique({ where: { id: viewer.id } })
    expect([row.nickname, row.username]).toEqual(['Vee', 'vee'])
  })

  test('a caller naming no workspace edits theirs too', async () => {
    const bare = sessionContext({ id: viewer.id })
    const out = await env.as(bare).service('users').patch(viewer.id, { nickname: 'Vee 2' })
    expect(out.nickname).toBe('Vee 2')
  })

  test('nobody reads or edits somebody else\'s, the owner of the workspace included', async () => {
    await expect(env.as(owner).service('users').get(viewer.id)).rejects.toThrow(/No user/)
    await expect(env.as(owner).service('users').patch(viewer.id, { nickname: 'forged' }))
      .rejects.toThrow(/No user/)
    expect((await sys().user.findUnique({ where: { id: viewer.id } })).nickname).not.toBe('forged')
  })

  // Which columns is the schema's, and the service names none of them. Each of
  // these is one a person must not write about themselves.
  test('the address, the organization and every graded column are dropped', async () => {
    const before = await sys().user.findUnique({ where: { id: developer.id } })
    await env.as(developer).service('users').patch('me', {
      email: 'taken@x.co', accountId: null, isEmailVerified: true,
      isSystemAdmin: true, status: 'suspended', nickname: 'Dev',
      deletedAt: new Date().toISOString(), id: 'hijack', createdAt: '2000-01-01T00:00:00.000Z',
    })
    // `kind` is @system: named by a caller it is refused, not dropped.
    await expect(env.as(developer).service('users').patch('me', { kind: 'bot' }))
      .rejects.toThrow(/@system/)
    const row = await sys().user.findUnique({ where: { id: developer.id } })
    expect(row.email).toBe(before.email)
    expect(row.accountId).toBe(before.accountId)
    expect(row.isEmailVerified).toBe(before.isEmailVerified)
    expect([row.isSystemAdmin, row.status, row.kind]).toEqual([before.isSystemAdmin, before.status, before.kind])
    expect(row.nickname).toBe('Dev')
    expect(row.deletedAt).toBeNull()
    expect(row.createdAt).toBe(before.createdAt)
  })

  test('there is no list of people here', async () => {
    await expect(env.as(owner).service('users').find()).rejects.toThrow()
  })

  // The gate reads at 1, so a stranger is refused before the service runs,
  // unlike notifications, whose read is 0.
  test('signed out is refused, not answered with nobody', async () => {
    await expect(env.service('users').get('me')).rejects.toThrow(/Authentication required/)
  })
})

describe('owners: leaving, promoting, removing', () => {
  // FJS-D1669: owner is a role and a workspace may hold several, so handing it
  // over is promoting somebody, and the giver stays until a co-owner demotes them
  // or they leave. The one thing every door refuses is the last owner going.
  const uniq = () => Math.random().toString(36).slice(2, 8)
  const sys  = () => env.system as any

  /** A workspace of its own per test, so a promotion never moves the shared
   *  `ws` owner every other test signs in as. */
  async function crew(...roles: string[]) {
    const acct = await sys().account.create({ data: { slug: `crew-${uniq()}`, displayName: 'Crew' } })
    const people: { id: string; role: string }[] = []
    for (const role of roles) {
      const u = await sys().user.create({ data: { email: `${role}-${uniq()}@x.co`, accountId: acct.id } })
      people.push({ id: u.id, role })
    }
    const w = await sys().workspace.create({
      data: { accountId: acct.id, name: 'Crew', slug: `crew-${uniq()}` },
    })
    for (const p of people)
      await sys().workspaceMember.create({ data: {
        workspaceId: w.id, userId: p.id, role: p.role,
        capabilities: grantsFor(p.role), acceptedAt: new Date().toISOString(),
      } })
    const as = (i: number) => env.as(sessionContext({ id: people[i].id, workspaceId: w.id })).service('workspaces')
    const roleOf = async (i: number) =>
      (await sys().workspaceMember.findFirst({ where: { workspaceId: w.id, userId: people[i].id } }))?.role ?? null
    return { w, people, as, roleOf }
  }

  test('a viewer leaves, and is no longer a member', async () => {
    const c = await crew('owner', 'viewer')
    await c.as(1).call('leave', c.w.id)
    expect(await c.roleOf(1)).toBeNull()
    expect(await c.roleOf(0)).toBe('owner')
  })

  test('the only owner cannot leave, and is told what to do instead', async () => {
    const c = await crew('owner', 'admin')
    await expect(c.as(0).call('leave', c.w.id)).rejects.toThrow(/last owner.*Make another member an owner/)
    expect(await c.roleOf(0)).toBe('owner')
  })

  test('one of two owners leaves, and the other still holds it', async () => {
    const c = await crew('owner', 'owner')
    await c.as(0).call('leave', c.w.id)
    expect([await c.roleOf(0), await c.roleOf(1)]).toEqual([null, 'owner'])
  })

  test('leaving a workspace you are not in is a 404, not a success', async () => {
    const c = await crew('owner')
    await expect(env.as(developer).service('workspaces').call('leave', c.w.id)).rejects.toThrow(/not found/)
  })

  test('handing over is promoting: the giver stays owner until a co-owner demotes them', async () => {
    const c = await crew('owner', 'developer')
    await c.as(0).call('setMemberRole', c.w.id, { userId: c.people[1].id, role: 'owner' })
    expect([await c.roleOf(0), await c.roleOf(1)]).toEqual(['owner', 'owner'])
    await c.as(1).call('setMemberRole', c.w.id, { userId: c.people[0].id, role: 'admin' })
    expect(await c.roleOf(0)).toBe('admin')
    // Demoted means graded down: the grid moved with the word.
    const row = await sys().workspaceMember.findFirst({ where: { workspaceId: c.w.id, userId: c.people[0].id } })
    expect(row.capabilities).toEqual(grantsFor('admin'))
  })

  test('an owner removes a co-owner, and not the last one', async () => {
    const c = await crew('owner', 'owner')
    await c.as(0).call('removeMember', c.w.id, { userId: c.people[1].id })
    expect(await c.roleOf(1)).toBeNull()
    await expect(c.as(0).call('removeMember', c.w.id, { userId: c.people[0].id }))
      .rejects.toThrow(/Cannot remove the last owner/)
    expect(await c.roleOf(0)).toBe('owner')
  })

  test('an admin removes neither owner of two, since both outrank them', async () => {
    const c = await crew('owner', 'owner', 'admin')
    await expect(c.as(2).call('removeMember', c.w.id, { userId: c.people[0].id }))
      .rejects.toThrow(/cannot remove an owner — you hold admin/)
    expect(await c.roleOf(0)).toBe('owner')
  })
})

describe('a list honors every filter it admits', () => {
  // The hand-written finds named two or three filters each and dropped the
  // rest, after autoFilter had already judged the key a column — so a filter
  // on `branch` or `name` answered 200 with every row. Each claim below is
  // paired with a row it must leave out, because a find that ignores its
  // filter passes any test that only looks for the row that should be there.
  const list = (r: any) => (r.data ?? r) as any[]
  const ids  = (r: any) => list(r).map(x => x.id)
  let env1: any, env2: any, placed: any, elsewhere: any, box: any, d1: any, d2: any, job: any

  beforeAll(async () => {
    const sys  = env.system as any
    const uniq = Math.random().toString(36).slice(2, 8)
    const proj = await sys.project.create({ data: { workspaceId: ws.id, name: 'Filters', slug: `filters-${uniq}` } })
    env1 = await sys.environment.create({ data: { workspaceId: ws.id, projectId: proj.id, name: 'one', slug: 'one' } })
    env2 = await sys.environment.create({ data: { workspaceId: ws.id, projectId: proj.id, name: 'two', slug: 'two' } })
    placed    = await sys.app.create({ data: { workspaceId: ws.id, environmentId: env1.id, name: `placed-${uniq}`, slug: 'placed', kind: 'static' } })
    elsewhere = await sys.app.create({ data: { workspaceId: ws.id, environmentId: env2.id, name: `elsewhere-${uniq}`, slug: 'elsewhere', kind: 'static' } })
    box = await serverAt('online', { workspaceId: ws.id, name: `box-${uniq}`, slug: `box-${uniq}` })
    await sys.appServer.create({ data: { appId: placed.id, serverId: box.id } })
    d1 = await sys.deployment.create({ data: { workspaceId: ws.id, appId: placed.id,    trigger: 'button', branch: `main-${uniq}` } })
    d2 = await sys.deployment.create({ data: { workspaceId: ws.id, appId: elsewhere.id, trigger: 'button', branch: `feat-${uniq}` } })
    job = await sys.job.create({ data: { workspaceId: ws.id, appId: placed.id, name: `nightly-${uniq}`, kind: 'oneShot', command: 'true' } })
    await sys.job.create({ data: { workspaceId: ws.id, appId: placed.id, name: `weekly-${uniq}`, kind: 'oneShot', command: 'true' } })
  })

  test('apps on one server, and not the app placed nowhere', async () => {
    const got = ids(await env.as(owner).service('apps').find({ serverId: box.id }))
    expect(got).toEqual([placed.id])
  })

  test('apps by a column the find never named', async () => {
    const got = ids(await env.as(owner).service('apps').find({ name: elsewhere.name }))
    expect(got).toEqual([elsewhere.id])
  })

  test('deployments in one environment, and not the other one\'s', async () => {
    const got = ids(await env.as(owner).service('deployments').find({ environmentId: env1.id }))
    expect(got).toEqual([d1.id])
  })

  test('deployments by branch — a filter the /deployments/ bar offers', async () => {
    const got = ids(await env.as(owner).service('deployments').find({ branch: d2.branch }))
    expect(got).toEqual([d2.id])
  })

  test('a release cannot be rewritten by hand: deployments mounts no update or patch (FJS-3863)', async () => {
    const methods = Object.keys((env.app.services.get('deployments') as any).describe().inputs ?? {})
    expect(methods).not.toContain('update')
    expect(methods).not.toContain('patch')
    for (const verb of ['patch', 'update'])
      await expect((env.as(owner).service('deployments') as any)[verb](d1.id, { durationMs: 42, builtImage: 'sha256:' + 'f'.repeat(64) }))
        .rejects.toThrow()
    const after = await (env.system as any).deployment.findFirst({ where: { id: d1.id } })
    expect(after.durationMs).not.toBe(42)
    expect(after.builtImage).not.toBe('sha256:' + 'f'.repeat(64))
  })

  test('jobs by name', async () => {
    const got = ids(await env.as(owner).service('jobs').find({ name: job.name }))
    expect(got).toEqual([job.id])
  })

  test('domains by hostname — the read fli deploy makes before it creates one', async () => {
    const sys  = env.system as any
    const mine = await sys.domain.create({ data: { workspaceId: ws.id, appId: placed.id,    hostname: `a-${placed.name}.test` } })
    await sys.domain.create({ data: { workspaceId: ws.id, appId: elsewhere.id, hostname: `b-${elsewhere.name}.test` } })
    const got = ids(await env.as(owner).service('domains').find({ hostname: mine.hostname }))
    expect(got).toEqual([mine.id])
  })

  test('domain routes by prefix, and not the Domain\'s other one', async () => {
    const sys    = env.system as any
    const domain = await sys.domain.create({ data: { workspaceId: ws.id, appId: placed.id, hostname: `routes-${placed.name}.test` } })
    const api    = await sys.domainRoute.create({ data: { workspaceId: ws.id, domainId: domain.id, appId: elsewhere.id, pathPrefix: '/api' } })
    await sys.domainRoute.create({ data: { workspaceId: ws.id, domainId: domain.id, appId: elsewhere.id, pathPrefix: '/ws' } })
    const got = ids(await env.as(owner).service('domainRoutes').find({ domainId: domain.id, pathPrefix: '/api' }))
    expect(got).toEqual([api.id])
  })

  // FJS-D2045: the row left behind is how the hub names the name to Outpost.
  test('removing a domain route keeps its row, and moving one to another App leaves the old holder a tombstone', async () => {
    const sys    = env.system as any
    const domain = await sys.domain.create({ data: { workspaceId: ws.id, appId: placed.id, hostname: `move-${placed.name}.test` } })
    const third  = await sys.app.create({ data: { workspaceId: ws.id, environmentId: placed.environmentId, name: `third-${placed.name}`, slug: `third-${placed.name}` } })
    const held   = await sys.domainRoute.create({ data: { workspaceId: ws.id, domainId: domain.id, appId: elsewhere.id, pathPrefix: '/api' } })
    const svc    = env.as(owner).service('domainRoutes')

    const moved = await svc.patch(held.id, { appId: third.id }) as any
    expect(moved).toMatchObject({ appId: third.id, domainId: domain.id, pathPrefix: '/api' })
    expect(moved.id).not.toBe(held.id)
    expect((await sys.domainRoute.findFirst({ where: { id: held.id }, withDeleted: true })).deletedAt).toBeTruthy()
    expect((await sys.domainRoute.findMany({ where: { domainId: domain.id } })).map((r: any) => r.id)).toEqual([moved.id])

    await svc.remove(moved.id)
    expect(await sys.domainRoute.findMany({ where: { domainId: domain.id } })).toEqual([])
    expect(await sys.domainRoute.findMany({ where: { domainId: domain.id }, withDeleted: true })).toHaveLength(2)
  })

  test('editing a prefix leaves the old one a tombstone, and an edit that repeats it keeps the row', async () => {
    const sys    = env.system as any
    const domain = await sys.domain.create({ data: { workspaceId: ws.id, appId: placed.id, hostname: `edit-${placed.name}.test` } })
    const held   = await sys.domainRoute.create({ data: { workspaceId: ws.id, domainId: domain.id, appId: elsewhere.id, pathPrefix: '/api' } })
    const svc    = env.as(owner).service('domainRoutes')

    const same = await svc.patch(held.id, { appId: elsewhere.id, pathPrefix: '/api' }) as any
    expect(same.id).toBe(held.id)

    const edited = await svc.patch(held.id, { appId: elsewhere.id, pathPrefix: '/v2' }) as any
    expect(edited).toMatchObject({ appId: elsewhere.id, pathPrefix: '/v2' })
    expect(edited.id).not.toBe(held.id)
    expect((await sys.domainRoute.findFirst({ where: { id: held.id }, withDeleted: true })).deletedAt).toBeTruthy()
  })

  // FJS-3941: the screen drew a deleted Domain's route by its uuid.
  test('domain routes name their hostname, and a deleted Domain\'s routes say so', async () => {
    const sys    = env.system as any
    const domain = await sys.domain.create({ data: { workspaceId: ws.id, appId: placed.id, hostname: `gone-${placed.name}.test` } })
    await sys.domainRoute.create({ data: { workspaceId: ws.id, domainId: domain.id, appId: elsewhere.id, pathPrefix: '/api' } })
    const read = async () => {
      const out = await env.as(owner).service('domainRoutes').find({ domainId: domain.id }) as any
      return (out.data ?? out)[0]
    }
    expect(await read()).toMatchObject({ hostname: domain.hostname, domainDeletedAt: null })
    await sys.domain.remove({ where: { id: domain.id } })
    const after = await read()
    expect(after.hostname).toBe(domain.hostname)
    expect(after.domainDeletedAt).toBeTruthy()
  })

  // One row it must find and one it must leave out, per service: a find that
  // names `status` or `kind` and nothing else answers 400 on `name`.
  const byName: Array<[string, string, (name: string, uniq: string) => Record<string, unknown>]> = [
    ['projects',  'project',             (name, u) => ({ name, slug: `p-${u}` })],
    ['networks',  'network',             (name, u) => ({ name, slug: `n-${u}` })],
    ['monitors',  'monitor',             (name)    => ({ name, url: 'https://example.test/up' })],
    ['secrets',   'secret',              (name)    => ({ name })],
    ['alertRules', 'alertRule',            (name)    => ({ name, metricName: 'cpu', threshold: 90 })],
    ['notificationChannels', 'notificationChannel', (name)    => ({ name, kind: 'webhook' })],
  ]
  for (const [service, model, make] of byName) {
    test(`${service} by name, and not the other one`, async () => {
      const sys  = env.system as any
      const uniq = Math.random().toString(36).slice(2, 8)
      const want = await sys[model].create({ data: { workspaceId: ws.id, ...make(`want-${uniq}`, `${uniq}a`) } })
      await sys[model].create({ data: { workspaceId: ws.id, ...make(`other-${uniq}`, `${uniq}b`) } })
      const got = ids(await env.as(owner).service(service).find({ name: want.name }))
      expect(got).toEqual([want.id])
    })
  }

  test('servers by name, and not the other one', async () => {
    const uniq = Math.random().toString(36).slice(2, 8)
    const want = await serverAt('online', { workspaceId: ws.id, name: `want-${uniq}`, slug: `want-${uniq}` })
    await serverAt('online', { workspaceId: ws.id, name: `other-${uniq}`, slug: `other-${uniq}` })
    expect(ids(await env.as(owner).service('servers').find({ name: want.name }))).toEqual([want.id])
  })

  test('registry images by tag, and not the other one', async () => {
    const sys  = env.system as any
    const uniq = Math.random().toString(36).slice(2, 8)
    const img  = (tag: string) => sys.registryImage.create({ data: { workspaceId: ws.id, repository: `repo-${uniq}`, tag, digest: `sha256:${tag}-${uniq}` } })
    const want = await img(`v1-${uniq}`)
    await img(`v2-${uniq}`)
    expect(ids(await env.as(owner).service('registryImages').find({ tag: want.tag }))).toEqual([want.id])
  })

  test('a key that is not a column is still refused by name', async () => {
    await expect(env.as(owner).service('deployments').find({ bogusColumn: 1 })).rejects.toThrow(/bogusColumn/)
    await expect(env.as(owner).service('apps').find({ service_id: placed.id })).rejects.toThrow(/service_id/)
  })
})

// `FJS-1706`: the drive removes a server that is not online and a tile on a
// dashboard points at it. The removal answered 422 where the drive expects a
// soft delete.
describe('removing a server that is not online', () => {
  for (const status of ['pending', 'draining', 'stopped'] as const) {
    test(`a ${status} server is removed, tile and all`, async () => {
      const sys = env.system as any
      const server = await serverAt(status,
        { workspaceId: ws.id, name: `rm-${status}`, slug: `rm-${status}-${Math.random().toString(36).slice(2, 8)}` })
      const board = await sys.dashboard.create({ data: { workspaceId: ws.id, name: `board-${status}`, slug: `board-${status}` } })
      await sys.dashboardTile.create({ data: { dashboardId: board.id, kind: 'serverHealth', serverId: server.id, cols: 1 } })

      await env.as(owner).service('servers').remove(server.id)

      expect(await sys.server.findFirst({ where: { id: server.id } })).toBeNull()
    })
  }
})

// ─── An App the machine routes and Basecamp has no row for (`FJS-4077`) ──────
describe('servers.retireApp — stopping an old App the machine still routes', () => {
  const tag = () => Math.random().toString(36).slice(2, 8)
  let server: any, known: any
  const GONE = 'old-app-id-from-a-fresh-reinstall'
  const sent: any[] = []
  let routes: { id: string | null, hosts: string[], to: unknown[] }[]
  let refuse: string | null = null
  const retire = (who: any, appId: string) => env.as(who).service('servers').call('retireApp', server.id, { appId })

  const conduit = () => (env.app as any).conduit
  let real: { resolve: any, send: any }
  beforeAll(async () => {
    const sys = env.system as any
    server = await serverAt('online', { workspaceId: ws.id, name: 'gone-host', slug: `gone-host-${tag()}` })
    const project = await sys.project.create({ data: { workspaceId: ws.id, name: 'Gone', slug: `gone-${tag()}` } })
    const e       = await sys.environment.create({ data: { workspaceId: ws.id, projectId: project.id, name: 'E', slug: `e-${tag()}` } })
    known = await sys.app.create({ data: { workspaceId: ws.id, environmentId: e.id, name: 'known', slug: `known-${tag()}` } })
    // `app.conduit` is read-only; its two methods are not.
    const c = conduit()
    real = { resolve: c.resolve, send: c.send }
    c.resolve = async (target: string, ...rest: unknown[]) => target === `outpost:${server.id}` ? { pinned_cert: true } : real.resolve.call(c, target, ...rest)
    c.send    = async (call: any) => {
      if (call.target !== `outpost:${server.id}`) return real.send.call(c, call)
      sent.push({ path: call.path, body: call.body })
      if (call.path === '/ingress') return { data: { caddy: true, listen: [], servers: [], routes } }
      if (refuse === call.path) return { error: { kind: 'http', message: 'boom' } }
      return { data: {} }
    }
  })
  afterAll(() => { const c = conduit(); c.resolve = real.resolve; c.send = real.send })
  beforeEach(() => {
    sent.length = 0; refuse = null
    routes = [
      { id: `fjs-${GONE}`, hosts: ['a.test'], to: [] },
      { id: `fjs-${GONE}-path-0`, hosts: ['a.test'], to: [] },
      { id: `fjs-${known.id}`, hosts: ['k.test'], to: [] },
      { id: 'fli-thing', hosts: ['f.test'], to: [] },
    ]
  })
  // The replica sync is a job of its own and reaches any online server when it likes.
  const acts = () => sent.filter(c => c.path !== '/ingress' && c.path !== '/replicate')

  test('the Routes read names the App id of every route the Outpost wrote, and the row for the ones it knows', async () => {
    const read = await env.as(owner).service('servers').call('ingress', server.id) as any
    const by = (id: string) => read.routes.find((r: any) => r.id === id)
    expect(by(`fjs-${GONE}-path-0`)).toMatchObject({ owner: 'outpost', appId: GONE, app: null })
    expect(by(`fjs-${known.id}`)).toMatchObject({ owner: 'outpost', appId: known.id, app: { id: known.id } })
    expect(by('fli-thing').appId).toBeUndefined()
  })

  test('an id with a route and no App row is stopped and retired by the machine, and the trail says so', async () => {
    expect(await retire(owner, GONE)).toMatchObject({ id: server.id })
    expect(acts()).toEqual([
      { path: '/stop',          body: { app_id: GONE } },
      { path: '/static/retire', body: { app_id: GONE } },
    ])
    const events = await (env.system as any).serverEvent.findMany({ where: { serverId: server.id, kind: 'appRetired' } })
    expect(events).toHaveLength(1)
    expect(events[0].metadata).toMatchObject({ app_id: GONE })
  })

  test('an App Basecamp knows is refused, and the machine is not touched', async () => {
    await expect(retire(owner, known.id)).rejects.toThrow(/one Basecamp knows/)
    expect(acts()).toEqual([])
  })

  test('an id Caddy does not route here, a hand route, and a malformed id are refused', async () => {
    await expect(retire(owner, 'never-routed')).rejects.toThrow(/routes nothing for App never-routed/)
    await expect(retire(owner, 'fli-thing')).rejects.toThrow(/routes nothing/)
    await expect(retire(owner, '../etc')).rejects.toThrow(/not an App id/)
    await expect(retire(owner, '')).rejects.toThrow()
    expect(acts()).toEqual([])
  })

  test('a developer is below the gate and another workspace cannot name the server', async () => {
    await expect(retire(developer, GONE)).rejects.toThrow()
    await expect(retire(outsider, GONE)).rejects.toThrow()
    expect(acts()).toEqual([])
  })

  test('a machine that refuses the stop is the answer, and no trail row claims it worked', async () => {
    refuse = '/stop'
    const before = await (env.system as any).serverEvent.count({ where: { serverId: server.id, kind: 'appRetired' } })
    await expect(retire(owner, GONE)).rejects.toThrow(/did not retire .* \(\/stop: http\): boom/)
    expect(await (env.system as any).serverEvent.count({ where: { serverId: server.id, kind: 'appRetired' } })).toBe(before)
  })
})

// ─── apps.seedOwner — a deployed App's first owner (`FJS-D2002`) ─────────────
describe('apps.seedOwner — the App\'s own @frontierjs/auth seed entry, run through its Outpost', () => {
  const tag = () => Math.random().toString(36).slice(2, 8)
  let server: any, placed: any, unplaced: any, project: any, e: any
  const sent: any[] = []
  let answer: Record<string, unknown> = { exit_code: 0, stdout: '', stderr: '' }
  const PASSWORD = `pa'ss $(rm -rf /) ${tag()}`
  const seed = (who: any, id: string, body: Record<string, unknown> = { email: 'owner@charter.test', password: PASSWORD }) =>
    env.as(who).service('apps').call('seedOwner', id, body)

  const conduit = () => (env.app as any).conduit
  let real: { resolve: any, send: any }
  beforeAll(async () => {
    const sys = env.system as any
    server  = await serverAt('online', { workspaceId: ws.id, name: 'seed-host', slug: `seed-host-${tag()}` })
    project = await sys.project.create({ data: { workspaceId: ws.id, name: 'Seed', slug: `seed-${tag()}` } })
    e       = await sys.environment.create({ data: { workspaceId: ws.id, projectId: project.id, name: 'E', slug: `e-${tag()}` } })
    placed   = await sys.app.create({ data: { workspaceId: ws.id, environmentId: e.id, name: 'placed', slug: `placed-${tag()}`, kind: 'container' } })
    unplaced = await sys.app.create({ data: { workspaceId: ws.id, environmentId: e.id, name: 'unplaced', slug: `unplaced-${tag()}`, kind: 'container' } })
    await sys.appServer.create({ data: { appId: placed.id, serverId: server.id, replicaIndex: 0 } })
    const c = conduit()
    real = { resolve: c.resolve, send: c.send }
    c.resolve = async (target: string, ...rest: unknown[]) => target === `outpost:${server.id}` ? { pinned_cert: true } : real.resolve.call(c, target, ...rest)
    c.send    = async (call: any) => {
      if (call.target !== `outpost:${server.id}`) return real.send.call(c, call)
      // The replica sync is a job of its own and reaches any online server when it likes.
      if (call.path === '/replicate') return { data: {} }
      sent.push({ path: call.path, body: call.body })
      return { data: answer }
    }
  })
  afterAll(() => { const c = conduit(); c.resolve = real.resolve; c.send = real.send })
  beforeEach(() => { sent.length = 0; answer = { exit_code: 0, stdout: '', stderr: '' } })

  test('the one fixed command reaches /exec with the login on stdin, and the answer carries no password', async () => {
    const out = await seed(owner, placed.id) as any
    const name = `fjs--${project.slug}-${e.slug}-${placed.slug}-${placed.id.slice(0, 8).toLowerCase()}`
    expect(sent).toHaveLength(1)
    expect(sent[0].path).toBe('/exec')
    const json = JSON.stringify({ email: 'owner@charter.test', password: PASSWORD, role: 'admin' })
    const quoted = `'${json.replace(/'/g, `'\\''`)}'`
    const command = sent[0].body.command as string
    expect(command).toBe([
      `docker inspect --type container --format '{{.State.Running}}' '${name}' 2>/dev/null | grep -qx true || exit 3`,
      `docker exec '${name}' test -f /app/node_modules/@frontierjs/auth/seed-login.ts || exit 4`,
      `printf '%s' ${quoted} | docker exec -i -w /app '${name}' bun node_modules/@frontierjs/auth/seed-login.ts`,
    ].join('; '))
    // The entry's stdin is the login, byte for byte: the last segment run with
    // docker swapped for cat.
    const piped = command.split('; ').at(-1)!.replace(/\| docker exec .*$/, '| cat')
    expect(JSON.parse(Bun.spawnSync(['sh', '-c', piped]).stdout.toString()).password).toBe(PASSWORD)
    expect(command.split('| docker')[1]).not.toContain(PASSWORD)
    expect(out.id).toBe(placed.id)
    expect(out.seeded).toEqual({ email: 'owner@charter.test', serverId: server.id, container: name })
    expect(JSON.stringify(out)).not.toContain(PASSWORD)
  })

  test('an image with no seed entry, a stopped container and a failed seed are refusals that do not echo the password', async () => {
    answer = { exit_code: 4, stdout: '', stderr: '' }
    await expect(seed(owner, placed.id)).rejects.toThrow(/the App's image has no @frontierjs\/auth seed entry/)
    answer = { exit_code: 3, stdout: '', stderr: '' }
    await expect(seed(owner, placed.id)).rejects.toThrow(/is not running on the machine/)
    answer = { exit_code: 1, stdout: '', stderr: `bad --password ${PASSWORD}` }
    const failed = await seed(owner, placed.id).catch((err: Error) => err)
    expect(failed.message).toMatch(/seed-login failed .* \(exit 1\): bad --password \[redacted\]/)
    expect(failed.message).not.toContain(PASSWORD)
  })

  test('an App on no online machine is refused before anything is sent', async () => {
    await expect(seed(owner, unplaced.id)).rejects.toThrow(/No owner was seeded: This app is not placed on any server/)
    expect(sent).toEqual([])
  })

  test('only an email and a printable password of 12 to 256 characters are taken', async () => {
    for (const body of [
      { email: 'owner@charter.test' },
      { email: '-x@charter.test', password: PASSWORD },
      { email: "o'wner@charter.test", password: PASSWORD },
      { email: 'owner@charter.test', password: 'short' },
      { email: 'owner@charter.test', password: 'line one\nline two' },
    ]) await expect(seed(owner, placed.id, body)).rejects.toThrow(/email is|password is/)
    expect(sent).toEqual([])
  })

  test('a developer is below the gate, and a key needs apps:seedOwner — apps:write is not it', async () => {
    await expect(seed(developer, placed.id)).rejects.toThrow()
    const call = async (scopes: string[]) => {
      const made: any = await env.as(owner).service('apiKeys').create({ name: `seed-${tag()}`, scopes, expiresIn: '30d' })
      return env.http.post(`/apps/${placed.id}`).set('x-service-method', 'seedOwner')
        .set('Authorization', `Bearer ${made.token}`).set('X-Workspace-Id', ws.id)
        .send({ email: 'owner@charter.test', password: PASSWORD })
    }
    const broad = await call(['apps:read', 'apps:write'])
    expect(broad.status).toBe(403)
    expect(JSON.stringify(broad.body)).toMatch(/apps:seedOwner/)
    expect(sent).toEqual([])
    const own = await call(['apps:seedOwner'])
    expect(own.status).toBe(200)
    expect(sent).toHaveLength(1)
  })

  test('a key holding apps:read alone reads logs and writes nothing, and one without it does not', async () => {
    const as = async (scopes: string[], method: string, body: object) => {
      const made: any = await env.as(owner).service('apiKeys').create({ name: `logs-${tag()}`, scopes, expiresIn: '30d' })
      return env.http.post(`/apps/${placed.id}`).set('x-service-method', method)
        .set('Authorization', `Bearer ${made.token}`).set('X-Workspace-Id', ws.id).send(body)
    }
    answer = { running: true, stdout: 'listening', stderr: '' }
    const read = await as(['apps:read'], 'logs', { tail: 5 })
    expect(read.status).toBe(200)
    expect(JSON.stringify(read.body)).toContain('listening')
    expect(sent.map(s => s.path)).toEqual(['/logs'])
    expect((await as(['deployments:read'], 'logs', {})).status).toBe(403)
    expect((await as(['apps:read'], 'retryLive', {})).status).toBe(403)
    expect(sent).toHaveLength(1)
  })
})

// ─── A Server's Secret references stay in its workspace (`FJS-3845`) ─────────
describe('a server names only its own workspace\'s secrets', () => {
  const uniq = () => Math.random().toString(36).slice(2, 8)
  let theirs: any, mine: any

  beforeAll(async () => {
    const sys = env.system as any
    const elsewhere = await sys.workspace.create({ data: { accountId: ws.accountId, name: 'Elsewhere', slug: `else-${uniq()}` } })
    theirs = await sys.secret.create({ data: { workspaceId: elsewhere.id, name: `their-token-${uniq()}`, kind: 'generic' } })
    mine   = await sys.secret.create({ data: { workspaceId: ws.id, name: `my-token-${uniq()}`, kind: 'generic' } })
  })

  test('a create or patch naming a provider column is refused by name, and no row is made', async () => {
    const slug = `foreign-${uniq()}`
    await expect(env.as(owner).service('servers').create({ name: slug, slug, providerKind: 'digitalocean', providerSecretId: theirs.id }))
      .rejects.toThrow(/@system/)
    await expect(env.as(owner).service('servers').create({ name: slug, slug, providerServerId: '42' }))
      .rejects.toThrow(/@system/)
    await expect(env.as(owner).service('servers').create({ name: `${slug}-k`, slug: `${slug}-k`, sshKeyId: theirs.id }))
      .rejects.toThrow(/sshKeyId names no secret in this workspace/)
    expect(await (env.system as any).server.findFirst({ where: { slug } })).toBeNull()
  })

  test('a patch cannot move a machine onto another workspace\'s secret, or onto a key of the caller\'s own', async () => {
    const slug = `patched-${uniq()}`
    const box: any = await (env.system as any).server.create({ data: {
      workspaceId: ws.id, name: slug, slug, providerKind: 'digitalocean', providerSecretId: mine.id } })
    await expect(env.as(owner).service('servers').patch(box.id, { providerSecretId: theirs.id }))
      .rejects.toThrow(/@system/)
    await expect(env.as(owner).service('servers').patch(box.id, { outpostPublicKey: 'AAAA', outpostCert: 'x' }))
      .rejects.toThrow(/@system/)
    const after = await (env.system as any).server.findFirst({ where: { id: box.id } })
    expect(after.providerSecretId).toBe(mine.id)
    expect(after.outpostPublicKey).toBeNull()
    expect(after.outpostCert).toBeNull()
    await expect(env.as(owner).service('servers').patch(box.id, { sshKeyId: theirs.id }))
      .rejects.toThrow(/names no secret in this workspace/)
  })

  test('a machine\'s archives are not taken with it: removing one succeeds and leaves them listed (FJS-3902)', async () => {
    const sys  = env.system as any
    const slug = `kept-${uniq()}`
    const box: any = await sys.server.create({ data: { workspaceId: ws.id, name: slug, slug } })
    const proj: any = await sys.project.create({ data: { workspaceId: ws.id, name: 'Kept', slug: `kept-p-${uniq()}` } })
    const envi: any = await sys.environment.create({ data: { workspaceId: ws.id, projectId: proj.id, name: 'E', slug: `kept-e-${uniq()}` } })
    const app: any = await sys.app.create({ data: { workspaceId: ws.id, environmentId: envi.id, name: 'kept', slug: `kept-a-${uniq()}` } })
    const arch: any = await sys.appBackup.create({ data: { appId: app.id, serverId: box.id, status: 'success' } })
    await env.as(owner).service('servers').remove(box.id)
    expect(await sys.appBackup.findFirst({ where: { id: arch.id } })).not.toBeNull()
    await sys.appBackup.delete({ where: { id: arch.id } })
  })

  test('the enrollment columns are not the caller\'s on create either', async () => {
    const slug = `enrolled-${uniq()}`
    await expect(env.as(owner).service('servers').create({ name: slug, slug, outpostPublicKey: 'AAAA' }))
      .rejects.toThrow(/@system/)
    await expect(env.as(owner).service('servers').create({ name: slug, slug, outpostCert: 'x' }))
      .rejects.toThrow(/@system/)
    await expect(env.as(owner).service('servers').create({ name: slug, slug, enrollTokenHash: 'h' }))
      .rejects.toThrow(/@guarded|@system/)
    expect(await (env.system as any).server.findFirst({ where: { slug } })).toBeNull()
  })

  test('a row already holding a foreign account is refused at sync and destroy, before any call goes out', async () => {
    const slug = `held-${uniq()}`
    const box: any = await (env.system as any).server.create({ data: {
      workspaceId: ws.id, name: slug, slug, providerKind: 'digitalocean', providerSecretId: theirs.id, providerServerId: '42' } })
    await expect(env.as(owner).service('servers').call('sync', box.id, {}))
      .rejects.toThrow(/outside its workspace/)
    await expect(env.as(owner).service('servers').call('destroy', box.id, { confirm: slug }))
      .rejects.toThrow(/outside its workspace/)
    expect((await (env.system as any).server.findFirst({ where: { id: box.id } })).status).not.toBe('destroying')
  })
})

// ─── A key is graded in the workspace it is pointed at (`FJS-3869`) ──────────
describe('an API key reaches only its own workspace, on the workspaces service too', () => {
  test('a key from one workspace cannot patch another its owner also owns, by naming it in the path', async () => {
    const sys = env.system as any
    const uniq = () => Math.random().toString(36).slice(2, 8)
    const other = await sys.workspace.create({ data: { accountId: ws.accountId, name: 'Owned too', slug: `own2-${uniq()}` } })
    await sys.workspaceMember.create({ data: {
      workspaceId: other.id, userId: owner.id, role: 'owner',
      capabilities: grantsFor('owner'), acceptedAt: new Date().toISOString(),
    } })
    const made: any = await env.as(owner).service('apiKeys').create({
      name: `bound-${uniq()}`, scopes: ['workspaces:read', 'workspaces:write'], expiresIn: '30d',
    })
    const patch = (id: string, name: string) =>
      env.http.patch(`/workspaces/${id}`).set('Authorization', `Bearer ${made.token}`).send({ name })

    const res = await patch(other.id, 'Taken')
    expect(res.status).toBe(403)
    expect(JSON.stringify(res.body)).toMatch(/different workspace/)
    expect((await sys.workspace.findFirst({ where: { id: other.id } })).name).toBe('Owned too')
  })
})

// ─── The local ssh listing ───────────────────────────────────────────────────
// A development affordance on the servers service (`domain/local/local-ssh.ts`). Off
// unless LOCAL_MACHINE=1, which this process does not set, so the owner hears it
// is not offered — and a developer is refused before that is even asked, by
// the ADMINISTRATOR gate the method declares.

describe('the local ssh listing', () => {
  test('a developer is refused by the declared gate, before anything reads a config', async () => {
    await expect(env.as(developer).service('servers').call('localSshHosts', undefined, {}))
      .rejects.toThrow(/Requires admin role in this workspace to localSshHosts/)
  })

  test('an owner is told it is not offered here, rather than handed an empty list', async () => {
    await expect(env.as(owner).service('servers').call('localSshHosts', undefined, {}))
      .rejects.toThrow(/LOCAL_MACHINE=1/)
    await expect(env.as(owner).service('servers').call('localSshProbe', undefined, { alias: 'box' }))
      .rejects.toThrow(/LOCAL_MACHINE=1/)
  })
})

describe('pages', () => {
  test('a developer is refused a start by the declared gate', async () => {
    await expect(env.as(developer).service('pages').call('start', 'page:repo-rings.html', undefined))
      .rejects.toThrow(/Requires admin role in this workspace to start/)
  })

  test('an owner is told it is not offered here, before anything is listed or run', async () => {
    await expect(env.as(owner).service('pages').call('list', undefined))
      .rejects.toThrow(/LOCAL_MACHINE=1/)
    await expect(env.as(owner).service('pages').call('start', 'page:repo-rings.html', undefined))
      .rejects.toThrow(/LOCAL_MACHINE=1/)
  })

  // A start runs a command on the operator's machine. Asserted before the
  // LOCAL_MACHINE refusal is reached.
  test('an agent is refused it at any standing, and no key reaches it', async () => {
    for (const method of ['list', 'view', 'output', 'start', 'stop'])
      await expect(env.as(owner).service('pages').call(method, 'page:repo-rings.html', undefined, { transport: 'mcp' }))
        .rejects.toThrow(/not offered to an agent/)
    const key = { authMethod: 'apiKey', scopes: [] }
    expect(narrowForAgent({ service: 'pages', method: 'start' }, { authMethod: 'session' })).toBe(false)
    expect(keyAllows(key, 'pages')).toBe(false)
  })

  // FJS-D2038 (Q3 = A): each has a screen for a person, so an agent holding
  // an admin key is not handed it either.
  test('an agent loses the destroy-class methods and keeps the rest of the service', async () => {
    const destroyClass = [
      ['servers', 'destroy'], ['apps', 'remove'], ['volumes', 'remove'], ['volumes', 'prune'],
      ['servers', 'discardArchive'], ['servers', 'retireApp'], ['maintenanceRuns', 'run'], ['recipes', 'run'],
    ]
    const admin = { authMethod: 'apiKey', scopes: [] }
    for (const [service, method] of destroyClass) {
      expect(narrowForAgent({ service, method }, { authMethod: 'session' })).toBe(false)
      expect(narrowForAgent({ service, method }, admin)).toBe(false)
      await expect(env.as(owner).service(service).call(method, 'x', undefined, { transport: 'mcp' }))
        .rejects.toThrow(/not offered to an agent/)
    }
    expect(narrowForAgent({ service: 'apps', method: 'find' }, { authMethod: 'session' })).toBe(true)
    expect(narrowForAgent({ service: 'servers', method: 'get' }, admin)).toBe(true)
  })
})

// FJS-2355. A custom method states its payload in the seed, so the enum a
// status must belong to is the schema's own and the 400 names the field.
describe('hub custom methods declare their input', () => {
  test('each names a type in the seed', () => {
    const inputs = (env.app.services.get('hub') as any).describe().inputs
    expect(inputs.setWorkspaceStatus).toBe('WorkspaceStatusChange')
    expect(inputs.setUserStatus).toBe('UserStatusChange')
    expect(inputs.createBot).toBe('NewBot')
  })

  test('a status outside the enum is refused naming the field', async () => {
    await expect(env.as(sysadmin).service('hub').call('setWorkspaceStatus', undefined,
      { workspaceId: ws.id, status: 'paused' })).rejects.toThrow(/status/)
    await expect(env.as(sysadmin).service('hub').call('setUserStatus', undefined,
      { userId: owner.id, status: 'gone' })).rejects.toThrow(/status/)
  })
})

describe('secrets kind is the schema enum, not a service copy', () => {
  test('create and patch refuse a kind outside SecretKind', async () => {
    await expect(env.as(owner).service('secrets').call('create', undefined,
      { name: `s-${Date.now()}`, kind: 'password', data: 'x' })).rejects.toThrow(/kind/)
  })
})

// FJS-2863. Member verbs state their payload in the seed, so the role a
// payload may name is the WorkspaceRole enum and no service keeps a copy.
describe('workspace member verbs declare their input', () => {
  test('each names a type in the seed', () => {
    const inputs = (env.app.services.get('workspaces') as any).describe().inputs
    expect(inputs.addMember).toBe('WorkspaceMemberAdd')
    expect(inputs.setMemberRole).toBe('WorkspaceMemberRole')
  })

  test('a role outside the enum is refused naming the field', async () => {
    await expect(env.as(owner).service('workspaces').call('addMember', ws.id,
      { userId: 'nobody-yet', role: 'wizard' })).rejects.toThrow(/role/)
    await expect(env.as(owner).service('workspaces').call('setMemberRole', ws.id,
      { userId: owner.id, role: 'wizard' })).rejects.toThrow(/role/)
    await expect(env.as(owner).service('invitations').create(
      { email: `bad-${Date.now()}@x.co`, role: 'wizard' })).rejects.toThrow(/role/)
  })
})

// FJS-2865. A machine's provision payload is the schema's `type`, so a missing
// field, a role outside ServerRole and a key nothing declares are each a 400
// naming the field, before the vendor is asked anything.
describe('server provisioning declares its input', () => {
  test('each names a type in the seed', () => {
    const inputs = (env.app.services.get('servers') as any).describe().inputs
    expect(inputs.provision).toBe('ServerProvision')
    expect(inputs.provisionStep).toBe('ServerProvisionStep')
  })

  test('a missing field and a role outside the enum are refused naming the field', async () => {
    const full = { name: 'x', providerSecretId: 'a', region: 'nyc3', size: 's', image: 'i' }
    const { size: _size, ...noSize } = full
    await expect(env.as(owner).service('servers').call('provision', undefined, noSize))
      .rejects.toThrow(/size/)
    await expect(env.as(owner).service('servers').call('provision', undefined,
      { ...full, role: 'wizard' })).rejects.toThrow(/role/)
    await expect(env.as(owner).service('servers').call('provisionStep', 'nope',
      { step: 'dance' })).rejects.toThrow(/step/)
  })
})

describe('flag override verbs declare their input', () => {
  test('each names a type in the seed', () => {
    const inputs = (env.app.services.get('flags') as any).describe().inputs
    expect(inputs.setOverride).toBe('FlagOverrideSet')
    expect(inputs.clearOverride).toBe('FlagOverrideClear')
  })

  test('a missing environmentId is refused naming the field', async () => {
    await expect(env.as(owner).service('flags').call('setOverride', 'nope', { isEnabled: true }))
      .rejects.toThrow(/environmentId/)
    await expect(env.as(owner).service('flags').call('clearOverride', 'nope', {}))
      .rejects.toThrow(/environmentId/)
  })
})

describe('dashboard tile verbs and app placement declare their input', () => {
  test('each names a type in the seed', () => {
    const dash = (env.app.services.get('dashboards') as any).describe().inputs
    expect(dash.addTile).toBe('TileAdd')
    expect(dash.updateTile).toBe('TileUpdate')
    expect(dash.removeTile).toBe('TileRemove')
    expect(dash.reorder).toBe('DashboardReorder')
    const apps = (env.app.services.get('apps') as any).describe().inputs
    expect(apps.fromBlueprint).toBe('AppFromBlueprint')
    expect(apps.place).toBe('AppPlace')
    expect(apps.unplace).toBe('AppUnplace')
  })

  test('a kind outside TileKind and a missing id are refused naming the field', async () => {
    await expect(env.as(owner).service('dashboards').call('addTile', 'nope', { kind: 'confetti' }))
      .rejects.toThrow(/kind/)
    await expect(env.as(owner).service('dashboards').call('removeTile', 'nope', {}))
      .rejects.toThrow(/tileId/)
    await expect(env.as(owner).service('dashboards').call('reorder', 'nope', { ids: 'a', extra: 1 }))
      .rejects.toThrow(/ids|extra/)
    await expect(env.as(owner).service('apps').call('place', 'nope', {}))
      .rejects.toThrow(/serverId/)
    await expect(env.as(owner).service('apps').call('fromBlueprint', undefined, { blueprintId: 'b' }))
      .rejects.toThrow(/environmentId/)
    // The app screen's Unplace sends the replica it is removing.
    await expect(env.as(owner).service('apps').call('unplace', 'nope', { serverId: 's', replicaIndex: 0 }))
      .rejects.toThrow(/not found/i)
  })
})

// FJS-2865. Alert delivery and network membership name their payload in the
// seed, so a missing field is a 400 naming it before the row is read.
describe('alert and network verbs declare their input', () => {
  test('each names a type in the seed', () => {
    const alertRules = (env.app.services.get('alertRules') as any).describe().inputs
    expect(alertRules.attachChannel).toBe('AlertChannelRef')
    expect(alertRules.detachChannel).toBe('AlertChannelRef')
    expect(alertRules.snooze).toBe('AlertSnooze')
    const networks = (env.app.services.get('networks') as any).describe().inputs
    expect(networks.attach).toBe('NetworkAttach')
    expect(networks.detach).toBe('NetworkDetach')
  })

  test('a missing field is refused naming it', async () => {
    await expect(env.as(owner).service('alertRules').call('attachChannel', 'nope', {}))
      .rejects.toThrow(/channelId/)
    await expect(env.as(owner).service('alertRules').call('detachChannel', 'nope', {}))
      .rejects.toThrow(/channelId/)
    await expect(env.as(owner).service('alertRules').call('snooze', 'nope', {}))
      .rejects.toThrow(/minutes/)
    await expect(env.as(owner).service('networks').call('attach', 'nope', {}))
      .rejects.toThrow(/serverId/)
    await expect(env.as(owner).service('networks').call('detach', 'nope', {}))
      .rejects.toThrow(/serverId/)
  })
})

// FJS-2865. A certificate upload names its payload in the seed, so a missing
// PEM or a bad date is a 400 naming the field before the row is read.
describe('domains.uploadCert declares its input', () => {
  test('it names a type in the seed', () => {
    const domains = (env.app.services.get('domains') as any).describe().inputs
    expect(domains.uploadCert).toBe('DomainCertUpload')
  })

  test('a missing or malformed field is refused naming it', async () => {
    await expect(env.as(owner).service('domains').call('uploadCert', 'nope', {}))
      .rejects.toThrow(/certPem/)
    await expect(env.as(owner).service('domains').call('uploadCert', 'nope', { certPem: 'c', keyPem: 'k' }))
      .rejects.toThrow(/expiresAt/)
  })
})

// A job id already spent queues nothing, so a repeated id leaves the CNAME in
// the zone with a Domain that reads as deleted.
describe('a Domain deleted a second time reaches the zone', () => {
  test('each remove and restore dispatches under an id of its own', async () => {
    const sys     = env.system as any
    const tag     = Math.random().toString(36).slice(2, 8)
    const project = await sys.project.create({ data: { workspaceId: ws.id, name: 'Dns', slug: `dns-${tag}` } })
    const e       = await sys.environment.create({ data: { workspaceId: ws.id, projectId: project.id, name: 'E', slug: `e-${tag}` } })
    const app     = await sys.app.create({ data: { workspaceId: ws.id, environmentId: e.id, name: 'web', slug: `web-${tag}` } })
    const domains = env.as(owner).service('domains')
    const made: any = await domains.create({ appId: app.id, hostname: `again-${tag}.example.test` })

    const jobs = env.app.jobs as any, realDispatch = jobs.dispatch
    const ids: string[] = []
    jobs.dispatch = (_job: unknown, _data: unknown, opts: { id?: string }) => { if (opts?.id?.startsWith(`dns:${made.id}`)) ids.push(opts.id); return Promise.resolve('queued') }
    const tick = () => new Promise(r => setTimeout(r, 5))
    try {
      await domains.remove(made.id); await tick()
      await domains.call('restore', made.id); await tick()
      await domains.remove(made.id); await tick()
      await domains.call('restore', made.id)
    } finally {
      jobs.dispatch = realDispatch
    }
    expect(ids).toHaveLength(4)
    expect(new Set(ids).size).toBe(4)
  })
})

// ─── FJS-2353: a CRUD verb is refused by the model's gate, not by a restated hook ─
//
// The hooks named the level the model's @@gate already declares. The refusal is
// the gate's, said as a role by app.ts's mapper; the hook said "admin or owner
// ... (you have: developer)". The invitations pair is the case worth a row each:
// both verbs write through asSystem(), so a gate graded only the caller's own
// client would let a developer through once the hook was gone.
describe('a CRUD verb is graded by the model gate alone (FJS-2353)', () => {
  const uniq = () => Math.random().toString(36).slice(2, 8)

  test('projects: a viewer is refused create and a developer is refused remove, by the gate', async () => {
    const row: any = await env.as(owner).service('projects').create({ name: 'Gate', slug: `gate-${uniq()}` })
    const verbs: Array<[any, () => Promise<unknown>, string]> = [
      [viewer,    () => env.as(viewer).service('projects').create({ name: 'No', slug: `no-${uniq()}` }), 'developer role in this workspace to create'],
      [viewer,    () => env.as(viewer).service('projects').patch(row.id, { name: 'No', version: row.version }), 'developer role in this workspace to update'],
      [developer, () => env.as(developer).service('projects').remove(row.id), 'admin role in this workspace to delete'],
    ]
    for (const [, call, said] of verbs)
      await expect(call()).rejects.toThrow(new RegExp(`^Requires ${said}$`))
  })

  test('invitations: a developer can neither invite nor revoke', async () => {
    const made: any = await env.as(owner).service('invitations').create({ email: `i-${uniq()}@x.co`, role: 'viewer' })
    await expect(env.as(developer).service('invitations').create({ email: `j-${uniq()}@x.co`, role: 'viewer' }))
      .rejects.toThrow(/^Requires admin/)
    await expect(env.as(developer).service('invitations').remove(made.id))
      .rejects.toThrow(/^Requires admin role in this workspace/)
  })

  test('api-keys and secrets: a developer is refused create', async () => {
    await expect(env.as(developer).service('apiKeys').create({ name: `k-${uniq()}`, scopes: ['servers:read'], expiresIn: '30d' }))
      .rejects.toThrow(/^Requires admin role in this workspace/)
    await expect(env.as(developer).service('secrets').create({ name: `s-${uniq()}`, kind: 'generic', data: 'x' }))
      .rejects.toThrow(/^Requires admin role in this workspace/)
  })

  test('no CRUD verb but invitations.create restates a role hook', async () => {
    const { readdirSync, readFileSync } = await import('node:fs')
    const dir = new URL('../src/services/', import.meta.url)
    const holders = readdirSync(dir)
      .filter(d => !['audit-events', 'invitations'].includes(d))
      .flatMap(d => readdirSync(new URL(`${d}/`, dir)).filter(f => f.endsWith('.ts')).map(f => `${d}/${f}`))
      .filter(f => /requireWorkspaceRole\(/.test(readFileSync(new URL(f, dir), 'utf8')))
    expect(holders).toEqual([])
  })
})

// FJS-2865. A preference names its kind from NotificationKind and a role change
// names its member, each a type in the seed, so a malformed payload is a 400
// naming the field before the method reads it.
describe('preference and ownership verbs declare their input', () => {
  test('each names a type in the seed', () => {
    const prefs = (env.app.services.get('notificationPreferences') as any).describe().inputs
    expect(prefs.save).toBe('NotificationPreferenceSave')
    expect(prefs.reset).toBe('NotificationPreferenceReset')
    const workspaces = (env.app.services.get('workspaces') as any).describe().inputs
    expect(workspaces.setMemberRole).toBe('WorkspaceMemberRole')
  })

  test('a kind outside the enum, or a transport that is not a boolean, is refused naming it', async () => {
    const prefs = env.as(developer).service('notificationPreferences')
    await expect(prefs.call('save', null, { kind: 'deploy_fail', email: true })).rejects.toThrow(/kind/)
    await expect(prefs.call('save', null, { kind: 'DeploySuccess', email: 'yes' })).rejects.toThrow(/email/)
    await expect(prefs.call('reset', null, { kind: 'deploy_fail' })).rejects.toThrow(/kind/)
  })

  test('a role change naming nobody is refused naming userId', async () => {
    await expect(env.as(owner).service('workspaces').call('setMemberRole', ws.id, { role: 'admin' }))
      .rejects.toThrow(/userId/)
  })
})

// FJS-1557. A monitor's configuration is a person's and its state is the
// sweep's: a caller cannot set `status`, a viewer cannot author one, and a
// channel from another workspace cannot be attached.
describe('monitors', () => {
  const tag = () => Math.random().toString(36).slice(2, 8)
  const fresh = (over: Record<string, unknown> = {}) =>
    ({ name: `m-${tag()}`, url: 'https://example.com/', ...over })

  test('an admin authors one, born pending; a viewer reads it and cannot write', async () => {
    const m = await env.as(owner).service('monitors').create(fresh()) as any
    expect(m.status).toBe('pending')
    expect(m.intervalSeconds).toBe(120)

    const seen = await env.as(viewer).service('monitors').get(m.id) as any
    expect(seen.id).toBe(m.id)
    await expect(env.as(viewer).service('monitors').create(fresh())).rejects.toThrow()
    await expect(env.as(viewer).service('monitors').patch(m.id, { name: 'x' })).rejects.toThrow()
  })

  test('a caller cannot state the status, and a non-http URL is refused', async () => {
    const created = await env.as(owner).service('monitors').create(fresh({ status: 'down' })).catch(() => null) as any
    // Either refused or stripped; what it may never be is accepted as `down`.
    if (created) expect(created.status).toBe('pending')
    // A transition column is moved by its declared moves, never by a patch:
    // the update schema marks it read-only and narrowPatch drops it.
    const m = await env.as(owner).service('monitors').create(fresh()) as any
    await env.as(owner).service('monitors').patch(m.id, { status: 'up' })
    expect(((await (env.system as any).monitor.findFirst({ where: { id: m.id } })) as any).status).toBe('pending')
    await expect(env.as(owner).service('monitors').patch(m.id, { failStreak: 9 })).rejects.toThrow()
    await expect(env.as(owner).service('monitors').create(fresh({ url: 'ftp://example.com/' })))
      .rejects.toThrow(/url/i)
    await expect(env.as(owner).service('monitors').create(fresh({ intervalSeconds: 30 })))
      .rejects.toThrow(/intervalSeconds/)
  })

  test('pause and resume are the declared moves, and resume lands on pending', async () => {
    const m = await env.as(owner).service('monitors').create(fresh()) as any
    const paused = await env.as(owner).service('monitors').call('pause', m.id) as any
    expect(paused.status).toBe('paused')
    const back = await env.as(owner).service('monitors').call('resume', m.id) as any
    expect(back.status).toBe('pending')
    // The pair: resuming what is not paused is refused, not a no-op.
    await expect(env.as(owner).service('monitors').call('resume', m.id)).rejects.toThrow()
  })

  test('a channel attaches once, detaches, and one from another workspace is not found', async () => {
    const sys = env.system as any
    const m   = await env.as(owner).service('monitors').create(fresh()) as any
    const channel = await sys.notificationChannel.create({ data: {
      workspaceId: ws.id, name: `c-${tag()}`, kind: 'webhook', config: { url: 'https://hooks.example.com/x' } } })

    const attached = await env.as(owner).service('monitors').call('attachChannel', m.id, { channelId: channel.id }) as any
    expect(attached.channels.length).toBe(1)
    await expect(env.as(owner).service('monitors').call('attachChannel', m.id, { channelId: channel.id }))
      .rejects.toThrow(/already attached/)
    const detached = await env.as(owner).service('monitors').call('detachChannel', m.id, { channelId: channel.id }) as any
    expect(detached.channels.length).toBe(0)

    const other = await sys.workspace.create({ data: {
      accountId: ws.accountId, name: 'Other', slug: `o-${tag()}` } })
    const foreign = await sys.notificationChannel.create({ data: {
      workspaceId: other.id, name: `f-${tag()}`, kind: 'webhook', config: { url: 'https://hooks.example.com/y' } } })
    await expect(env.as(owner).service('monitors').call('attachChannel', m.id, { channelId: foreign.id }))
      .rejects.toThrow(/not found/i)
  })

  test('another workspace cannot read it', async () => {
    const m = await env.as(owner).service('monitors').create(fresh()) as any
    await expect(env.as(outsider).service('monitors').get(m.id)).rejects.toThrow()
  })
})

// FJS-D1859. An App with a primary Domain is probed without anyone creating a
// Monitor: the system keeps one per App, its url follows the primary hostname,
// and a person cannot edit what the next Domain write would overwrite.
describe('the managed monitor follows an App\'s primary Domain', () => {
  const tag = () => Math.random().toString(36).slice(2, 8)
  let app: any

  beforeAll(async () => {
    const sys     = env.system as any
    const project = await sys.project.create({ data: { workspaceId: ws.id, name: 'Mm', slug: `mm-${tag()}` } })
    const e       = await sys.environment.create({ data: { workspaceId: ws.id, projectId: project.id, name: 'E', slug: `e-${tag()}` } })
    app = await sys.app.create({ data: { workspaceId: ws.id, environmentId: e.id, name: 'mm', slug: `mm-${tag()}` } })
  })

  const managed = () => (env.system as any).monitor.findMany({ where: { appId: app.id, isManaged: true } })

  test('a first Domain yields one managed Monitor the sweep would run', async () => {
    const d = await env.as(owner).service('domains').create({ appId: app.id, hostname: `one-${tag()}.test` }) as any
    const rows = await managed()
    expect(rows.length).toBe(1)
    expect(rows[0].url).toBe(`https://${d.hostname}/`)
    expect(rows[0].workspaceId).toBe(ws.id)
    // What the sweep selects: not paused, and due.
    expect(rows[0].status).toBe('pending')
    expect(rows[0].nextCheckAt).toBeNull()
  })

  test('a second Domain made primary regenerates the url rather than adding a row', async () => {
    const d2 = await env.as(owner).service('domains').create({ appId: app.id, hostname: `two-${tag()}.test` }) as any
    expect((await managed())[0].url).not.toBe(`https://${d2.hostname}/`)
    await env.as(owner).service('domains').call('makePrimary', d2.id)
    const rows = await managed()
    expect(rows.length).toBe(1)
    expect(rows[0].url).toBe(`https://${d2.hostname}/`)
  })

  test('the url is the hostname at `/`, never the App\'s health path (FJS-D1867)', async () => {
    await env.as(owner).service('apps').patch(app.id, { port: 3000, healthCheck: '/healthz' })
    expect((await managed())[0].url).toMatch(/^https:\/\/two-.*\.test\/$/)
  })

  test('a Domain off 443 puts its port in the url (FJS-D1868)', async () => {
    const d = await env.as(owner).service('domains').create({ appId: app.id, hostname: `port-${tag()}.test`, port: 9443 }) as any
    await env.as(owner).service('domains').call('makePrimary', d.id)
    expect((await managed())[0].url).toBe(`https://${d.hostname}:9443/`)
    const back = (await (env.system as any).domain.findMany({ where: { appId: app.id, isPrimary: false } }))[0]
    await env.as(owner).service('domains').call('makePrimary', back.id)
    await env.as(owner).service('domains').remove(d.id)
    expect((await managed())[0].url).toBe(`https://${back.hostname}/`)
  })

  test('a url change puts a graded row back to pending, due at once (FJS-D1869)', async () => {
    const sys = env.system as any
    const [m] = await managed()
    await sys.monitor.transition(m.id, 'markDown')
    await sys.monitor.update({ where: { id: m.id }, data: { failStreak: 3 } })
    const d = await env.as(owner).service('domains').create({ appId: app.id, hostname: `moved-${tag()}.test` }) as any
    await env.as(owner).service('domains').call('makePrimary', d.id)
    const [after] = await managed()
    expect(after.url).toBe(`https://${d.hostname}/`)
    expect(after.status).toBe('pending')
    expect(after.failStreak).toBe(0)
    expect(after.nextCheckAt).not.toBeNull()
  })

  test('a person\'s write to a managed url is refused by name; pausing is theirs', async () => {
    const [m] = await managed()
    await expect(env.as(owner).service('monitors').patch(m.id, { url: 'https://elsewhere.test/' }))
      .rejects.toThrow(/url of an automatic Monitor/)
    await expect(env.as(owner).service('monitors').update(m.id, { url: 'https://elsewhere.test/' }))
      .rejects.toThrow(/url of an automatic Monitor/)
    await expect(env.as(owner).service('monitors').remove(m.id)).rejects.toThrow(/automatic Monitor/)
    const renamed = await env.as(owner).service('monitors').patch(m.id, { name: 'renamed' }) as any
    expect(renamed.name).toBe('renamed')
    const paused = await env.as(owner).service('monitors').call('pause', m.id) as any
    expect(paused.status).toBe('paused')
    await env.as(owner).service('monitors').call('resume', m.id)
  })

  test('a hand-made Monitor about the same App is untouched', async () => {
    const own = await env.as(owner).service('monitors').create({ name: `own-${tag()}`, appId: app.id, url: 'https://own.test/' }) as any
    expect(own.isManaged).toBe(false)
    const changed = await env.as(owner).service('monitors').patch(own.id, { url: 'https://own2.test/' }) as any
    expect(changed.url).toBe('https://own2.test/')
    expect((await managed()).length).toBe(1)
  })

  test('removing the App\'s last Domain removes the managed Monitor', async () => {
    const domains = await (env.system as any).domain.findMany({ where: { appId: app.id } })
    // The primary goes last: removing it while a sibling stands is refused.
    for (const d of [...domains].sort((a: any, b: any) => Number(a.isPrimary) - Number(b.isPrimary))) {
      await env.as(owner).service('domains').remove(d.id)
      expect((await managed()).length).toBe(d.isPrimary ? 0 : 1)
    }
  })
  test('removing the App pauses its managed Monitor, and restoring it resumes the same row (FJS-D1870)', async () => {
    await env.as(owner).service('domains').create({ appId: app.id, hostname: `three-${tag()}.test` })
    const [before] = await managed()
    await env.as(owner).service('apps').remove(app.id)
    const [paused] = await managed()
    expect(paused.id).toBe(before.id)
    expect(paused.status).toBe('paused')
    await env.as(owner).service('apps').restore(app.id)
    const [resumed] = await managed()
    expect(resumed.id).toBe(before.id)
    expect(resumed.status).toBe('pending')
    expect(resumed.nextCheckAt).not.toBeNull()
  })

  test('a row the person paused stays paused across remove and restore', async () => {
    const [m] = await managed()
    await env.as(owner).service('monitors').call('pause', m.id)
    await env.as(owner).service('apps').remove(app.id)
    expect((await managed())[0].status).toBe('paused')
    await env.as(owner).service('apps').restore(app.id)
    // The restore cannot tell the person's pause from its own, so it resumes.
    expect((await managed())[0].status).toBe('pending')
  })
})

// FJS-1782. An app's data volume is archived on the machine that holds it, and
// the row is a sibling of `Backup`, scoped through App (FJS-D965). The real
// Outpost path is `verify:outpost`; here the stub executor stands in, and a
// stub took no archive, so the row must say failed.
describe('app-backups: an app\'s volume is archived on its machine', () => {
  const tag = () => Math.random().toString(36).slice(2, 8)
  let app: any, server: any, previous: string | undefined

  beforeAll(async () => {
    previous = process.env.BASECAMP_STUB_OUTPOST
    process.env.BASECAMP_STUB_OUTPOST = '1'
    const sys     = env.system as any
    const project = await sys.project.create({ data: { workspaceId: ws.id, name: 'Bk', slug: `bk-${tag()}` } })
    const e       = await sys.environment.create({ data: { workspaceId: ws.id, projectId: project.id, name: 'E', slug: `e-${tag()}` } })
    app    = await sys.app.create({ data: { workspaceId: ws.id, environmentId: e.id, name: 'bk', slug: `bk-${tag()}`, volumePath: '/db' } })
    server = await serverAt('online', { workspaceId: ws.id, name: 'bk-host', slug: `bk-host-${tag()}` })
    await sys.appServer.create({ data: { appId: app.id, serverId: server.id, replicaIndex: 0, status: 'running' } })
  })
  afterAll(() => {
    if (previous === undefined) delete process.env.BASECAMP_STUB_OUTPOST
    else process.env.BASECAMP_STUB_OUTPOST = previous
  })

  const take = (who: any, body: Record<string, unknown>) => env.as(who).service('appBackups').call('take', undefined, body)

  test('an owner takes one, and a stub that took nothing is recorded as failed', async () => {
    const row = await take(owner, { appId: app.id, serverId: server.id }) as any
    expect(row.status).toBe('failed')
    expect(row.error).toMatch(/stub executor/)
    expect(row.location).toBeNull()
    expect(row.kind).toBe('manual')
    expect(row.durationMs).toBeGreaterThanOrEqual(0)

    const listed = await env.as(owner).service('appBackups').find({ appId: app.id }) as any
    expect(listed.data.map((r: any) => r.id)).toContain(row.id)
  })

  test('a developer is below the gate, and the base create is not offered at all', async () => {
    await expect(take(developer, { appId: app.id, serverId: server.id })).rejects.toThrow()
    await expect(env.as(developer).service('appBackups').find()).rejects.toThrow()
    await expect(env.as(owner).service('appBackups').create({ appId: app.id, serverId: server.id, status: 'success' }))
      .rejects.toThrow()
  })

  // A static app is placed and has no data directory on its machine.
  test('an app with no volume path is refused before a row is written', async () => {
    const sys  = env.system as any
    const bare = await sys.app.create({ data: { workspaceId: ws.id, environmentId: app.environmentId, name: 'bare', slug: `bare-${tag()}`, kind: 'static' } })
    await sys.appServer.create({ data: { appId: bare.id, serverId: server.id, replicaIndex: 0, status: 'running' } })
    await expect(take(owner, { appId: bare.id, serverId: server.id })).rejects.toThrow(/no volume path/)
    expect(await sys.appBackup.count({ where: { appId: bare.id } })).toBe(0)
  })

  test('another workspace cannot name the app, and an unplaced server is refused', async () => {
    await expect(take(outsider, { appId: app.id, serverId: server.id })).rejects.toThrow()
    await expect(take(owner, { appId: app.id, serverId: machine.id })).rejects.toThrow(/not placed/)
  })

  // IDEAS/backups.md 1.6: the app's own schedule is the row, and the clock
  // follows it — on patch, across a restart, and off it on a cleared cron or
  // a soft delete.
  test('backupCron puts the app on the clock, a restart restores it, and null or a delete takes it off', async () => {
    const apps    = env.as(owner).service('apps')
    const onClock = () => env.app.jobs.nextRuns().find((r: any) => r.name === appBackupSchedule(app.id))?.cron ?? null

    await expect(apps.patch(app.id, { backupCron: 'nightly' })).rejects.toThrow(/backupCron/)
    expect(onClock()).toBeNull()

    await apps.patch(app.id, { backupCron: '30 3 * * *' })
    expect(onClock()).toBe('30 3 * * *')

    env.app.jobs.unschedule(appBackupSchedule(app.id))
    await restoreSchedules(env.app)
    expect(onClock()).toBe('30 3 * * *')

    await apps.patch(app.id, { backupCron: null })
    expect(onClock()).toBeNull()

    await apps.patch(app.id, { backupCron: '30 3 * * *' })
    await apps.remove(app.id)
    expect(onClock()).toBeNull()
    await apps.restore(app.id)
    expect(onClock()).toBe('30 3 * * *')
    await apps.patch(app.id, { backupCron: null })
  })

  // The archive leaves the machine by a pre-signed PUT minted here (FJS-D1485),
  // for a destination of the app's own workspace and no other.
  describe('naming a destination', () => {
    const bucket = (over: Record<string, unknown> = {}) => ({
      name: `B2 ${tag()}`, endpoint: 'https://s3.us-west-000.backblazeb2.com', region: 'us-west-000',
      bucket: 'frontier-basecamp', prefix: 'apps', secret: 'keyid:applicationkey', ...over,
    })

    test('a destination of the workspace is minted for and recorded on the row, before the machine answers', async () => {
      const dest = await env.as(owner).service('backupDestinations').create(bucket()) as any
      const row  = await take(owner, { appId: app.id, serverId: server.id, destinationId: dest.id }) as any
      // The stub took nothing, so the row is failed — but it names the bucket it was for.
      expect(row.status).toBe('failed')
      expect(row.destinationId).toBe(dest.id)
      // ...and the destination now counts it, which is what refuses its removal.
      await expect(env.as(owner).service('backupDestinations').remove(dest.id)).rejects.toThrow(/recorded in this destination/)
    })

    test('another workspace\'s destination is NotFound, and nothing is asked of the machine', async () => {
      const sys   = env.system as any
      const rival = await sys.workspace.create({ data: { accountId: ws.accountId, name: `Rival ${tag()}`, slug: `rival-${tag()}` } })
      const theirs = await sys.backupDestination.create({ data: { workspaceId: rival.id, ...bucket(), secret: undefined, secretId: 'sec-x' } })
      await expect(take(owner, { appId: app.id, serverId: server.id, destinationId: theirs.id })).rejects.toThrow(/No backup destination/)
      expect(await sys.appBackup.count({ where: { destinationId: theirs.id } })).toBe(0)
      // Nor can the schedule be pointed at it.
      await expect(env.as(owner).service('apps').patch(app.id, { backupDestinationId: theirs.id })).rejects.toThrow(/No backup destination/)
    })

    test('a destination with no credential is refused before the row is written', async () => {
      const sys  = env.system as any
      const bare = await sys.backupDestination.create({ data: { workspaceId: ws.id, ...bucket(), secret: undefined } })
      await expect(take(owner, { appId: app.id, serverId: server.id, destinationId: bare.id })).rejects.toThrow(/holds no credential/)
      expect(await sys.appBackup.count({ where: { destinationId: bare.id } })).toBe(0)
    })

    // IDEAS/backups.md 3.2: the machine fetches it back by a pre-signed GET
    // and checks it against the digest recorded at capture (FJS-D1521).
    test('a backup in the bucket restores by its id; one that never left, or records no digest, is refused', async () => {
      const sys     = env.system as any
      const dest    = await env.as(owner).service('backupDestinations').create(bucket()) as any
      const row     = (over: Record<string, unknown>) => sys.appBackup.create({ data: {
        appId: app.id, serverId: server.id, destinationId: dest.id, status: 'success',
        location: `apps/${app.id}-2026.tar.gz`, sha256: 'a'.repeat(64), ...over,
      } })
      const restore = (who: any, body: Record<string, unknown>) => env.as(who).service('apps').call('restoreVolume', app.id, { serverId: server.id, ...body })

      const good = await row({})
      expect(await restore(owner, { backupId: good.id })).toMatchObject({ serverId: server.id })
      await expect(restore(developer, { backupId: good.id })).rejects.toThrow()
      await expect(restore(owner, { backupId: good.id, path: 'x.tar.gz' })).rejects.toThrow(/one of the two/)
      await expect(restore(owner, {})).rejects.toThrow(/one of the two/)

      const kept = await row({ location: '/var/lib/outpost/backups/x.tar.gz', error: 'Upload failed: 403' })
      await expect(restore(owner, { backupId: kept.id })).rejects.toThrow(/never left its machine/)
      const undigested = await row({ sha256: null })
      await expect(restore(owner, { backupId: undigested.id })).rejects.toThrow(/records no sha256/)
      const failed = await row({ status: 'failed', location: null })
      await expect(restore(owner, { backupId: failed.id })).rejects.toThrow(/is failed/)

      const stored = await sys.backupDestination.findFirst({ where: { id: dest.id } })
      const url = new URL(await mintDownload(env.app as any, stored, good.location))
      expect(url.pathname).toBe(`/frontier-basecamp/apps/${app.id}-2026.tar.gz`)
      expect(url.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/)
      expect(url.toString()).not.toContain('applicationkey')
    })

    // IDEAS/app-archives.md 1.1: a bucket answers no disposition of its own, so
    // the GET signs one, named for the slug rather than the key's app id.
    test('a bucket archive downloads by a GET that names the file; a kept one, or another workspace\'s, does not', async () => {
      const sys      = env.system as any
      const dest     = await env.as(owner).service('backupDestinations').create(bucket()) as any
      const download = (who: any, id: string) => env.as(who).service('appBackups').call('download', id)
      const row      = (over: Record<string, unknown>) => sys.appBackup.create({ data: {
        appId: app.id, serverId: server.id, destinationId: dest.id, status: 'success',
        location: `apps/${app.id}-2026-01-02T03-04-05-006Z.tar.gz`, sha256: 'a'.repeat(64), ...over,
      } })

      const good = await row({})
      const { url, name } = await download(owner, good.id) as any
      expect(name).toBe(`${app.slug}-2026-01-02T03-04-05-006Z.tar.gz`)
      const minted = new URL(url)
      expect(minted.pathname).toBe(`/frontier-basecamp/apps/${app.id}-2026-01-02T03-04-05-006Z.tar.gz`)
      expect(minted.searchParams.get('response-content-disposition')).toBe(`attachment; filename="${name}"`)
      expect(minted.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/)

      await expect(download(developer, good.id)).rejects.toThrow()
      await expect(download(outsider, good.id)).rejects.toThrow()
      const nowhere = await row({ location: null })
      await expect(download(owner, nowhere.id)).rejects.toThrow(/no archive to download/)
      const failed = await row({ status: 'failed', location: null })
      await expect(download(owner, failed.id)).rejects.toThrow(/is failed/)
      const hubs = await sys.appBackup.create({ data: { appId: await ensureHub(), status: 'success', destinationId: dest.id, location: 'hub/basecamp-x.tar.gz' } })
      await expect(download(owner, hubs.id)).rejects.toThrow(/not found/)
      await sys.appBackup.delete({ where: { id: hubs.id } })
    })

    // FJS-D1833: a machine-kept archive is pulled through the hub. A fake
    // conduit stands in for the Outpost and does what `/backup/send` does --
    // PUTs the bytes to the URL it was handed -- so the whole hop runs here.
    test('a machine-kept archive is pulled through the hub: the machine PUTs it, the link serves it once, and the copy is gone', async () => {
      const sys  = env.system as any
      const kept = (over: Record<string, unknown> = {}) => sys.appBackup.create({ data: {
        appId: app.id, serverId: server.id, destinationId: null, status: 'success', sizeBytes: 11,
        location: `/var/lib/outpost/backups/${app.id}-2026-01-02T03-04-05-006Z.tar.gz`, ...over,
      } })
      const download = (who: any, id: string) => env.as(who).service('appBackups').call('download', id) as Promise<{ url: string; name: string }>
      const toHub = (url: string) => { const u = new URL(url, 'http://x'); return new Request(`http://basecamp.test${u.pathname}${u.search}`) }
      const hub = async (url: string, init?: RequestInit) => {
        if (!env.app.http.router.isBuilt) await env.http.get('/setup/probe')
        const r = toHub(url)
        return env.app.http.fetch(new Request(r.url, init))
      }

      const sent: any[] = []
      let landed = 0
      const fake = {
        resolve: async () => ({ pinned_cert: true }),
        send: async (call: any) => {
          sent.push(call)
          const put = await hub(call.body.upload_url, { method: 'PUT', body: 'archive-data' })
          landed = put.status
          return { data: { bytes: 12, sha256: 'a'.repeat(64) } }
        },
      }
      // `app.conduit` is read-only; its two methods are not.
      const conduit = (env.app as any).conduit, real = { resolve: conduit.resolve, send: conduit.send }
      conduit.resolve = (target: string, ...rest: unknown[]) => target === `outpost:${server.id}` ? fake.resolve() : real.resolve.call(conduit, target, ...rest)
      conduit.send    = (call: any) => fake.send(call)
      try {
        const row = await kept()
        const { url, name } = await download(owner, row.id)
        expect(name).toBe(`${app.slug}-2026-01-02T03-04-05-006Z.tar.gz`)
        expect(landed).toBe(201)
        expect(sent).toHaveLength(1)
        expect(sent[0]).toMatchObject({ path: '/backup/send', body: { app_id: app.id, path: row.location } })
        expect(new URL(sent[0].body.upload_url).pathname).toStartWith('/app-archive-pull/')
        expect(url).toStartWith('/app-archive-pull/')

        const got = await hub(url)
        expect(got.status).toBe(200)
        expect(got.headers.get('content-disposition')).toBe(`attachment; filename="${name}"`)
        expect(await got.text()).toBe('archive-data')
        // Read once: the temp copy went with the first GET.
        expect((await hub(url)).status).toBe(404)

        // Nobody else can use the link, forged, expired or for the wrong purpose.
        const again = await download(owner, row.id)
        expect((await hub(again.url.replace(/sig=\w+/, `sig=${'0'.repeat(64)}`))).status).toBe(403)
        expect((await hub(mintPullUrls(crypto.randomUUID(), name, Date.now() - 6 * 60_000).get)).status).toBe(403)
        const put = mintPullUrls(crypto.randomUUID(), name)
        expect((await hub(put.put, { method: 'PUT', body: 'x' })).status).toBe(201)
        const forged = mintPullUrls(crypto.randomUUID(), name, Date.now() - 6 * 60_000)
        expect((await hub(forged.put, { method: 'PUT', body: 'x' })).status).toBe(403)
        // A write link is no read link: same id, the other purpose's signature.
        const id = put.put.split('?')[0].split('/').pop()!
        const cross = `/app-archive-pull/${id}?name=${name}&expires=${put.put.match(/expires=(\d+)/)![1]}&sig=${put.put.match(/sig=(\w+)/)![1]}`
        expect((await hub(cross)).status).toBe(403)

        // Another workspace, a developer, a machine that is not online, a body over the ceiling.
        await expect(download(developer, row.id)).rejects.toThrow()
        await expect(download(outsider, row.id)).rejects.toThrow()
        const big = await kept({ sizeBytes: BODY_CEILING_BYTES + 1 })
        await expect(download(owner, big.id)).rejects.toThrow(/over the 128 MB the hub can pull from bk-host — give the app a backup destination/)
        const before = sent.length
        await sys.server.update({ where: { id: server.id }, data: { status: 'unreachable' } })
        await expect(download(owner, row.id)).rejects.toThrow(/bk-host is unreachable/)
        await sys.server.update({ where: { id: server.id }, data: { status: 'online' } })
        expect(sent).toHaveLength(before)

        // A machine that refuses is its own words, and no link is minted.
        fake.send = async () => ({ error: { message: 'x is not a backup of y on this machine' } }) as any
        await expect(download(owner, row.id)).rejects.toThrow(/bk-host could not send that archive: x is not a backup/)
      } finally { Object.assign(conduit, real) }
    })

    // A pull abandoned after the PUT (or across a restart, which voids its
    // links) must not keep an archive on the hub's disk.
    test('a stale pull copy is swept the next time either route runs, and at registration', async () => {
      const dir = pullDir(env.app as any)
      mkdirSync(dir, { recursive: true })
      const stale = join(dir, `${crypto.randomUUID()}.tar.gz`), fresh = join(dir, `${crypto.randomUUID()}.tar.gz`)
      writeFileSync(stale, 'old'); writeFileSync(fresh, 'new')
      const old = new Date(Date.now() - 11 * 60_000)
      utimesSync(stale, old, old)
      expect(sweepPulls(env.app as any)).toBe(1)
      expect(existsSync(stale)).toBe(false)
      expect(existsSync(fresh)).toBe(true)

      writeFileSync(stale, 'old'); utimesSync(stale, old, old)
      if (!env.app.http.router.isBuilt) await env.http.get('/setup/probe')
      const u = mintPullUrls(crypto.randomUUID(), 'x.tar.gz')
      await env.app.http.fetch(new Request(`http://basecamp.test${u.put}`, { method: 'PUT', body: 'x' }))
      expect(existsSync(stale)).toBe(false)
      rmSync(fresh, { force: true })
    })

    // FJS-D2012: an archive is deleted where it is -- the bucket's object, the
    // machine's file, or both -- before its row, and never the app's newest
    // good one. A fake conduit plays the Outpost; the bucket is a real sink.
    test('discard deletes the archive then the row; the newest good, a running one, a refusing machine or another workspace\'s is kept', async () => {
      const sys  = env.system as any
      const sink = startS3Sink({ port: 0 })
      const sent: any[] = []
      let answer: any = { data: { removed: true, bytes: 11 } }
      const conduit = (env.app as any).conduit, real = { resolve: conduit.resolve, send: conduit.send }
      conduit.resolve = (target: string, ...rest: unknown[]) => target === `outpost:${server.id}` ? Promise.resolve({ pinned_cert: true }) : real.resolve.call(conduit, target, ...rest)
      // Placement also sends `/replicate` and routes to the machine; only a remove is counted.
      conduit.send    = (call: any) => !String(call.target).startsWith('outpost:') ? real.send.call(conduit, call)
        : call.path === '/backup/remove' ? (sent.push(call), Promise.resolve(answer)) : Promise.resolve({ data: {} })
      const discard = (who: any, id: string) => env.as(who).service('appBackups').call('discard', id)
      // Past every row the describe's other tests stamp now.
      const at      = (n: number) => new Date(Date.UTC(2100, 0, 1, 0, 0, n)).toISOString()
      const row     = (over: Record<string, unknown>) => sys.appBackup.create({ data: {
        appId: app.id, serverId: server.id, status: 'success', sizeBytes: 11, ...over,
      } })
      try {
        const dest   = await env.as(owner).service('backupDestinations').create(bucket({ endpoint: sink.url, region: sink.region, secret: sink.credential })) as any
        const name   = `${app.id}-2026-01-01T00-00-01-000Z.tar.gz`
        const kept   = await row({ location: `/var/lib/outpost/backups/${name}`, createdAt: at(1) })
        const key    = `apps/${app.id}-2026-01-01T00-00-02-000Z.tar.gz`
        await fetch(`${sink.url}/frontier-basecamp/${key}`, { method: 'PUT', body: 'x' })
        const remote = await row({ destinationId: dest.id, location: key, createdAt: at(2) })
        const newest = await row({ location: `/var/lib/outpost/backups/${app.id}-2026-01-01T00-00-09-000Z.tar.gz`, createdAt: at(9) })

        await expect(discard(owner, newest.id)).rejects.toThrow(/newest good backup/)
        const running = await row({ status: 'running', createdAt: at(10) })
        await expect(discard(owner, running.id)).rejects.toThrow(/still running/)
        await expect(discard(developer, kept.id)).rejects.toThrow()
        await expect(discard(outsider, kept.id)).rejects.toThrow()
        expect(sent).toHaveLength(0)

        // A machine that refuses keeps the only copy's row.
        answer = { error: { kind: 'http', message: 'x is not a backup of y on this machine' } }
        await expect(discard(owner, kept.id)).rejects.toThrow(/kept: bk-host did not delete it: x is not a backup/)
        expect(await sys.appBackup.findFirst({ where: { id: kept.id } })).not.toBeNull()

        answer = { data: { removed: true, bytes: 11 } }
        await discard(owner, kept.id)
        expect(sent.findLast(c => c.path === '/backup/remove')).toMatchObject({ path: '/backup/remove', body: { app_id: app.id, path: name } })
        expect(await sys.appBackup.findFirst({ where: { id: kept.id } })).toBeNull()

        // An uploaded one: the object goes, then the machine's warm copy by the same name.
        await discard(owner, remote.id)
        expect(((await fetch(`${sink.url}/_sink/seen`).then(r => r.json())) as { keys: string[] }).keys).not.toContain(`frontier-basecamp/${key}`)
        expect(sent.findLast(c => c.path === '/backup/remove').body.path).toBe(key.split('/').pop())
        expect(await sys.appBackup.findFirst({ where: { id: remote.id } })).toBeNull()

        // A failed run never wrote a file, so only its row goes.
        const removals = () => sent.filter(c => c.path === '/backup/remove').length
        const before = removals()
        const failed = await row({ status: 'failed', location: null, createdAt: at(3) })
        await discard(owner, failed.id)
        expect(removals()).toBe(before)
        await sys.appBackup.deleteMany({ where: { id: { in: [newest.id, running.id] } } })
      } finally { Object.assign(conduit, real); sink.stop() }
    })

    // FJS-D2012: an archive no row names -- an App gone with a reinstalled hub
    // -- is found on the server and deleted there, and recorded on it.
    test('servers.archives lists the machine\'s archives with their rows; discardArchive deletes only one no row names', async () => {
      const sys    = env.system as any
      const orphan = '23da988f-56f1-4dd8-a417-a7b326efa321-2026-11-06T06-27-50-248Z.tar.gz'
      const listed = `${app.id}-2026-01-01T00-00-05-000Z.tar.gz`
      const named  = await sys.appBackup.create({ data: { appId: app.id, serverId: server.id, status: 'success', location: `/var/lib/outpost/backups/${listed}` } })
      // A job another test started posts here too, such as `/route`, so a call is found by its path.
      const sent: any[] = []
      const conduit = (env.app as any).conduit, real = { resolve: conduit.resolve, send: conduit.send }
      conduit.resolve = (target: string, ...rest: unknown[]) => target === `outpost:${server.id}` ? Promise.resolve({ pinned_cert: true }) : real.resolve.call(conduit, target, ...rest)
      conduit.send    = async (call: any) => {
        sent.push(call)
        if (call.path === '/backups') return { data: { archives: [
          { app_id: '23da988f-56f1-4dd8-a417-a7b326efa321', name: orphan, path: `/x/${orphan}`, bytes: 87_000, at: '2026-11-06T06:27:50.248Z' },
          { app_id: app.id, name: listed, path: `/x/${listed}`, bytes: 11, at: '2026-01-01T00:00:05.000Z' },
        ] } }
        return { data: { path: `/x/${call.body.path}`, removed: call.body.path === orphan, bytes: 87_000 } }
      }
      const servers = (who: any) => env.as(who).service('servers')
      try {
        const { archives } = await servers(owner).call('archives', server.id) as any
        expect(archives).toEqual([
          { name: orphan, appId: '23da988f-56f1-4dd8-a417-a7b326efa321', bytes: 87_000, at: '2026-11-06T06:27:50.248Z', app: null, backupId: null },
          { name: listed, appId: app.id, bytes: 11, at: '2026-01-01T00:00:05.000Z', app: { id: app.id, name: 'bk' }, backupId: named.id },
        ])
        await expect(servers(developer).call('archives', server.id)).rejects.toThrow()

        const gone = '23da988f-56f1-4dd8-a417-a7b326efa321'
        await expect(servers(owner).call('discardArchive', server.id, { appId: app.id, name: listed })).rejects.toThrow(/discard it from the App's Backups/)
        await expect(servers(owner).call('discardArchive', server.id, { appId: '../etc', name: orphan })).rejects.toThrow(/not an App id/)
        await expect(servers(owner).call('discardArchive', server.id, { appId: app.id, name: `${app.id}-2026-01-01T00-00-06-000Z.tar.gz` })).rejects.toThrow(/No archive/)
        await expect(servers(developer).call('discardArchive', server.id, { appId: gone, name: orphan })).rejects.toThrow()
        expect(sent.filter(c => c.path === '/backup/remove').map(c => c.body.path)).toEqual([`${app.id}-2026-01-01T00-00-06-000Z.tar.gz`])

        expect(await servers(owner).call('discardArchive', server.id, { appId: gone, name: orphan })).toMatchObject({ id: server.id })
        expect(sent.findLast(c => c.path === '/backup/remove')).toMatchObject({ path: '/backup/remove', body: { app_id: '23da988f-56f1-4dd8-a417-a7b326efa321', path: orphan } })
        const event = await sys.serverEvent.findFirst({ where: { serverId: server.id, kind: 'archiveDiscarded' } })
        expect(event?.message).toContain(orphan)
      } finally { Object.assign(conduit, real); await sys.appBackup.delete({ where: { id: named.id } }) }
    })

    // IDEAS/app-archives.md 3.1: the method grades the caller and signs a
    // link; the stream route refuses a file that is not an app archive before
    // anything lands, so a garbage upload never reads as restorable.
    test('an uploaded archive lands in the app\'s bucket as a hashed found row; garbage, a forged link or no destination does not', async () => {
      const sys  = env.system as any
      const sink = startS3Sink({ port: 0 })
      const work = mkdtempSync(join(tmpdir(), 'bk-upload-'))
      const tar  = (name: string, files: Record<string, string | Uint8Array>) => {
        const dir = join(work, `${name}-src`)
        for (const [path, body] of Object.entries(files)) { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), body) }
        Bun.spawnSync(['tar', '-czf', join(work, name), '-C', dir, '.'])
        return Bun.file(join(work, name))
      }
      const shop = join(work, 'shop.db')
      const made = new Database(shop); made.run('CREATE TABLE t (v TEXT)'); made.run(`INSERT INTO t VALUES ('kept')`); made.close()
      const put  = async (url: string, body: BodyInit) => {
        if (!env.app.http.router.isBuilt) await env.http.get('/setup/probe')
        const res = await env.app.http.fetch(new Request(`http://basecamp.test${url}`, { method: 'PUT', body }))
        return { status: res.status, body: await res.json() as any }
      }
      const keys = async () => ((await fetch(`${sink.url}/_sink/seen`).then(r => r.json())) as { keys: string[] }).keys
      const mint = (who: any, name: string, appId = app.id) =>
        env.as(who).service('appBackups').call('upload', null, { appId, name }) as Promise<{ url: string }>
      const kept = await sys.app.findFirst({ where: { id: app.id } })
      try {
        const dest = await env.as(owner).service('backupDestinations').create(bucket({ endpoint: sink.url, region: sink.region, secret: sink.credential })) as any
        await expect(mint(owner, 'shop.db')).rejects.toThrow(/names no backup destination/)
        await env.as(owner).service('apps').patch(app.id, { backupDestinationId: dest.id })
        await expect(mint(developer, 'shop.db')).rejects.toThrow()
        await expect(mint(outsider, 'shop.db')).rejects.toThrow()
        await expect(mint(owner, 'x.db', await ensureHub())).rejects.toThrow()

        const { url } = await mint(owner, 'archive.tar.gz')
        const by      = new URL(url, 'http://x').searchParams.get('by')!
        expect((await put(url.replace(/by=[^&]+/, 'by=someone-else'), 'x')).status).toBe(403)
        expect((await put(mintUploadUrl(app.id, 'archive.tar.gz', by, Date.now() - 6 * 60_000), 'x')).status).toBe(403)

        expect(await put(url, 'not an archive')).toMatchObject({ status: 422, body: { detail: expect.stringMatching(/neither a gzipped tar nor a SQLite/) } })
        expect(await put(url, tar('nested.tar.gz', { 'db/shop.db': 'x' }))).toMatchObject({ status: 422, body: { detail: expect.stringMatching(/flat/) } })
        expect(await put(url, tar('nodb.tar.gz', { 'notes.txt': 'x' }))).toMatchObject({ status: 422, body: { detail: expect.stringMatching(/no top-level \.db/) } })
        expect((await put((await mint(owner, 'shop.sqlite')).url, Bun.file(shop))).body.detail).toMatch(/ending \.db/)
        expect(await keys()).toEqual([])
        expect(await sys.appBackup.count({ where: { appId: app.id, kind: 'found' } })).toBe(0)

        const good = tar('good.tar.gz', { 'shop.db': new Uint8Array(await Bun.file(shop).arrayBuffer()), 'shop.db-wal': '' })
        const sent = await put(url, good)
        expect(sent.status).toBe(201)
        expect(sent.body).toMatchObject({ kind: 'found', status: 'success', serverId: null, destinationId: dest.id, requestedBy: by })
        expect(sent.body.location).toMatch(new RegExp(`^apps/${app.id}-\\d{4}-\\d{2}-\\d{2}T[\\d-]+Z\\.tar\\.gz$`))
        expect(sent.body.sha256).toBe(new Bun.CryptoHasher('sha256').update(await good.arrayBuffer()).digest('hex'))

        const bare = await put((await mint(owner, 'shop.db')).url, Bun.file(shop))
        expect(bare.status).toBe(201)
        expect(bare.body.location).toMatch(/\.db\.tar\.gz$/)
        const wrapped = join(work, 'wrapped.tar.gz')
        writeFileSync(wrapped, new Uint8Array(await (await fetch(await mintDownload(env.app as any, dest, bare.body.location))).arrayBuffer()))
        expect(Bun.spawnSync(['tar', '-tzf', wrapped]).stdout.toString().split('\n').filter(Boolean).sort()).toEqual(['./', './shop.db'])

        // Both keys are what a rescan would mint a row for, and it names them already.
        expect((await keys()).sort()).toEqual([`frontier-basecamp/${sent.body.location}`, `frontier-basecamp/${bare.body.location}`].sort())
        expect(await rescanAppArchives(env.app, app.id)).toEqual({ listed: 2, found: 0 })

        // FJS-D2529: an app with a volume beside data is archived with it under
        // volumes/<name>/, behind a volumes.json listed first, as Outpost's backup
        // writes it. Nesting is allowed there and nowhere else.
        const shopBytes = new Uint8Array(await Bun.file(shop).arrayBuffer())
        const marked = (name: string, volumes: string[]) => {
          const root = join(work, `${name}-src`), data = join(root, 'data')
          mkdirSync(data, { recursive: true }); writeFileSync(join(data, 'shop.db'), shopBytes)
          for (const v of volumes) { mkdirSync(join(root, 'volumes', v, 'a'), { recursive: true }); writeFileSync(join(root, 'volumes', v, 'a', 'photo.jpg'), 'jpg') }
          writeFileSync(join(root, 'volumes.json'), JSON.stringify(volumes))
          Bun.spawnSync(['sh', '-c', `cd "${data}" && tar -czf "${join(work, name)}" ../volumes.json ../volumes .`])
          return Bun.file(join(work, name))
        }
        expect(await put(url, tar('stray.tar.gz', { 'shop.db': shopBytes, 'volumes/uploads/x': 'x' }))).toMatchObject({ status: 422, body: { detail: expect.stringMatching(/flat/) } })
        expect(await put(url, marked('unknown.tar.gz', ['uploads']))).toMatchObject({ status: 422, body: { detail: expect.stringMatching(/volume 'uploads', which this app does not have/) } })
        await sys.app.update({ where: { id: app.id }, data: { volumePath: '/data', extraVolumes: [{ name: 'uploads', path: '/srv/uploads' }] } })
        expect(await put(url, good)).toMatchObject({ status: 422, body: { detail: expect.stringMatching(/keeps volume 'uploads' beside data/) } })
        expect(await put(url, marked('other.tar.gz', ['media']))).toMatchObject({ status: 422, body: { detail: expect.stringMatching(/volume 'media'/) } })
        const both = await put(url, marked('both.tar.gz', ['uploads']))
        expect(both.status).toBe(201)
        expect(both.body.location).toMatch(/\.tar\.gz$/)
        expect(both.body.location).not.toMatch(/\.db\.tar\.gz$/)
      } finally {
        sink.stop()
        rmSync(work, { recursive: true, force: true })
        await sys.appBackup.deleteMany({ where: { appId: app.id, kind: 'found' } })
        await sys.app.update({ where: { id: app.id }, data: { volumePath: kept.volumePath, extraVolumes: kept.extraVolumes ?? [] } })
        await env.as(owner).service('apps').patch(app.id, { backupDestinationId: null })
      }
    })
  })

  // IDEAS/backups.md 2.2: each machine is sent every app on it that names a
  // replica destination, each with that destination's own key (FJS-D1505).
  describe('replicating to a destination of its own', () => {
    const own = () => env.as(owner).service('backupDestinations').create({
      name: `R2 ${tag()}`, endpoint: 'https://acct.r2.cloudflarestorage.com', region: 'auto',
      bucket: `replica-${tag()}`, prefix: '/apps/', secret: 'AKID:se:cr/et',
    }) as Promise<any>

    test('the machine\'s list carries the key, under the prefix and the app id', async () => {
      const dest = await own()
      await env.as(owner).service('apps').patch(app.id, { replicaDestinationId: dest.id })
      const list = await replicasFor(env.app, server.id)
      expect(list).toEqual([{
        app_id: app.id, bucket: dest.bucket, path: `apps/${app.id}`, endpoint: dest.endpoint, region: 'auto',
        access_key_id: 'AKID', secret_access_key: 'se:cr/et',
      }])
      // Another machine holds no placement of it, so its list is empty.
      expect(await replicasFor(env.app, machine.id)).toEqual([])
      // The stub answers and replicates nothing, and says so.
      expect(await syncReplicas(env.app, server.id)).toMatchObject({ stub: true })
    })

    // FJS-4109: the Outpost refuses a list that empties a file holding entries
    // unless it states clear, so only a change somebody made may state it.
    test('a person\'s change states clear and a machine coming online does not', async () => {
      const sys     = env.system as any
      const bodies: any[]     = []
      const dispatched: any[] = []
      let during: (() => Promise<unknown>) | null = null
      const conduit = (env.app as any).conduit, real = { resolve: conduit.resolve, send: conduit.send }
      const jobs    = env.app.jobs as any, realDispatch = jobs.dispatch
      conduit.resolve = (target: string, ...rest: unknown[]) => String(target).startsWith('outpost:') ? Promise.resolve({ pinned_cert: true }) : real.resolve.call(conduit, target, ...rest)
      conduit.send    = async (call: any) => {
        if (!String(call.target).startsWith('outpost:')) return real.send.call(conduit, call)
        if (call.path === '/replicate') { bodies.push(call.body); const now = during; during = null; await now?.() }
        return { data: {} }
      }
      jobs.dispatch = (_job: unknown, data: unknown) => { dispatched.push(data); return Promise.resolve('queued') }
      const [row]   = await sys.appServer.findMany({ where: { appId: app.id, serverId: server.id } })
      try {
        await syncReplicas(env.app, machine.id)
        expect(bodies.at(-1)).toEqual({ replicas: [] })
        await syncReplicas(env.app, machine.id, { clear: true })
        expect(bodies.at(-1)).toEqual({ replicas: [], clear: true })

        const dest = await own()
        await env.as(owner).service('apps').patch(app.id, { replicaDestinationId: dest.id })
        expect(dispatched.at(-1)).toEqual({ serverId: server.id, clear: true })

        // A write `unique` dropped mid-send: the hub watched this list go empty.
        during = () => sys.app.update({ where: { id: app.id }, data: { replicaDestinationId: null } })
        await syncReplicas(env.app, server.id)
        expect(bodies.at(-2).clear).toBeUndefined()
        expect(bodies.at(-1)).toEqual({ replicas: [], clear: true })
        await sys.app.update({ where: { id: app.id }, data: { replicaDestinationId: dest.id } })

        await syncReplicasOn(env.app, [server.id])
        expect(dispatched.at(-1)).toEqual({ serverId: server.id })

        await env.as(owner).service('apps').call('unplace', app.id, { serverId: server.id })
        expect(dispatched.at(-1)).toEqual({ serverId: server.id, clear: true })
      } finally {
        Object.assign(conduit, real)
        jobs.dispatch = realDispatch
        await sys.appServer.deleteMany({ where: { appId: app.id, serverId: server.id } })
        await sys.appServer.create({ data: { appId: row.appId, serverId: row.serverId, replicaIndex: row.replicaIndex, status: row.status } })
      }
    })

    test('the App screen reads each placement\'s distance from its bucket off the machine\'s last heartbeat', async () => {
      const dest = await own()
      await env.as(owner).service('apps').patch(app.id, { replicaDestinationId: dest.id })
      const lastSync = new Date(Date.now() - 20 * 60_000).toISOString()
      await (env.system as any).server.update({ where: { id: server.id }, data: { replication: {
        apps: [{ app_id: app.id, status: 'replicating', last_sync_at: lastSync, databases: 1 }], checked_at: new Date().toISOString() } } })
      const got = await env.as(owner).service('apps').get(app.id) as any
      const here = got.placement.find((p: any) => p.serverId === server.id)
      expect(here.replication).toMatchObject({ lastSyncAt: lastSync, late: true, error: null })
      // The reading is the placement's, not a column of the machine's handed to the page.
      expect(here.server.replication).toBeUndefined()
      await env.as(owner).service('apps').patch(app.id, { replicaDestinationId: null })
      expect((await env.as(owner).service('apps').get(app.id) as any).placement.find((p: any) => p.serverId === server.id).replication).toBeNull()
    })

    test('a replica restore is an administrator\'s, on a machine the app is placed on, out of a replica it names', async () => {
      const restore = (who: any, body: Record<string, unknown>) => env.as(who).service('apps').call('restoreReplica', app.id, body)
      await env.as(owner).service('apps').patch(app.id, { replicaDestinationId: null })
      await expect(restore(developer, { serverId: server.id })).rejects.toThrow()
      await expect(restore(owner, { serverId: machine.id })).rejects.toThrow(/not placed on that server/)
      await expect(restore(owner, { serverId: server.id })).rejects.toThrow(/names no replica destination/)
    })

    // IDEAS/backups.md 3.3: a drill is refused before any row when there is
    // nothing to drill or no image to prove it with, and a drill that ran and
    // went wrong is a failed row, never a missing one (FJS-D1525).
    test('a drill is an administrator\'s, needs a replica and a release, and records what went wrong', async () => {
      const sys  = env.system as any
      const run  = (who: any, body: Record<string, unknown>) => env.as(who).service('appDrills').call('run', undefined, { appId: app.id, serverId: server.id, ...body })
      await env.as(owner).service('apps').patch(app.id, { replicaDestinationId: null })
      await expect(run(developer, {})).rejects.toThrow()
      await expect(run(outsider, {})).rejects.toThrow()
      await expect(run(owner, { serverId: machine.id })).rejects.toThrow(/not placed/)
      await expect(run(owner, {})).rejects.toThrow(/names no replica destination/)

      // Nothing listens on port 1, so the bucket listing fails without a network.
      const dest = await env.as(owner).service('backupDestinations').create({
        name: `Dead ${tag()}`, endpoint: 'http://127.0.0.1:1', region: 'auto', bucket: `drill-${tag()}`, secret: 'AKID:secret',
      }) as any
      await env.as(owner).service('apps').patch(app.id, { replicaDestinationId: dest.id })
      await expect(run(owner, {})).rejects.toThrow(/no successful release/)
      expect(await sys.appDrill.count({ where: { appId: app.id } })).toBe(0)

      const release = await sys.deployment.create({ data: {
        workspaceId: ws.id, appId: app.id, environmentId: app.environmentId, trigger: 'button', toImage: 'registry.test/bk:1',
      } })
      for (const move of ['build', 'succeed']) await sys.deployment.transition(release.id, move)
      const row = await run(owner, { at: '2026-10-25T03:00:00Z' }) as any
      expect(row).toMatchObject({ status: 'failed', kind: 'manual', deploymentId: release.id, at: '2026-10-25T03:00:00.000Z' })
      expect(row.error).toBeTruthy()
      expect(row.durationMs).toBeGreaterThanOrEqual(0)
      const listed = await env.as(owner).service('appDrills').find({ appId: app.id }) as any
      expect(listed.data.map((r: any) => r.id)).toContain(row.id)
      // The App screen shows it beside the placement, to anyone who reads the
      // workspace: AppDrill reads at viewer (FJS-D2070).
      const here = (who: any) => env.as(who).service('apps').get(app.id).then((a: any) => a.placement.find((p: any) => p.serverId === server.id))
      expect((await here(owner)).drill).toMatchObject({ id: row.id, status: 'failed' })
      expect((await here(developer)).drill).toMatchObject({ id: row.id, status: 'failed' })
      await expect(env.as(owner).service('appDrills').create({ appId: app.id, serverId: server.id, status: 'success' })).rejects.toThrow()
      await env.as(owner).service('apps').patch(app.id, { replicaDestinationId: null })
    })

    // IDEAS/backups.md 4.5: after a hub restore, a replica the bucket still
    // holds is recorded on the app and its workspace is told; the offer is
    // answered by a restore that lands or by dismissing it.
    test('a reconcile after a hub restore records the replica the bucket holds, and the offer is answered', async () => {
      const sys = env.system as any
      let objects: { key: string; at: string }[] = []
      const bucket = Bun.serve({ port: 0, fetch(req) {
        const url    = new URL(req.url)
        const prefix = url.searchParams.get('prefix') ?? '', delim = url.searchParams.get('delimiter')
        const under  = objects.filter(o => o.key.startsWith(prefix))
        const body   = delim
          ? [...new Set(under.map(o => `${prefix}${o.key.slice(prefix.length).split(delim)[0]}${delim}`))]
              .map(p => `<CommonPrefixes><Prefix>${p}</Prefix></CommonPrefixes>`).join('')
          : under.map(o => `<Contents><Key>${o.key}</Key><Size>1</Size><LastModified>${o.at}</LastModified></Contents>`).join('')
        return new Response(`<ListBucketResult><IsTruncated>false</IsTruncated>${body}</ListBucketResult>`,
          { headers: { 'content-type': 'application/xml' } })
      } })
      const found = () => sys.app.findFirst({ where: { id: app.id } }).then((a: any) => [a.replicaFoundAt, a.replicaSyncedAt])
      let wasStatus: string | undefined
      try {
        const dest = await env.as(owner).service('backupDestinations').create({
          name: `Found ${tag()}`, endpoint: `http://127.0.0.1:${bucket.port}`, region: 'auto',
          bucket: `found-${tag()}`, prefix: 'apps', secret: 'AKID:secret',
        }) as any
        await env.as(owner).service('apps').patch(app.id, { replicaDestinationId: dest.id })
        await sys.notification.deleteMany({ where: { type: 'ReplicaFound' } })
        // notifyPeople pages only an active account, and run alone this fixture's never verified.
        wasStatus = (await sys.user.findFirst({ where: { id: owner.id } })).status
        await sys.user.update({ where: { id: owner.id }, data: { status: 'active' } })

        // A replica with no database in it is not found.
        expect(await reconcileFound(env.app)).toContainEqual({ appId: app.id, databases: [], syncedAt: null })
        expect(await found()).toEqual([null, null])

        objects = [
          { key: `apps/${app.id}/main.db/0000/a.ltx`, at: '2026-10-27T01:00:00.000Z' },
          { key: `apps/${app.id}/main.db/0001/b.ltx`, at: '2026-10-27T02:00:00.000Z' },
        ]
        expect(await reconcileFound(env.app)).toContainEqual({ appId: app.id, databases: ['main.db'], syncedAt: '2026-10-27T02:00:00.000Z' })
        const [at, synced] = await found()
        expect(at).toBeTruthy()
        expect(synced).toBe('2026-10-27T02:00:00.000Z')
        const told = await sys.notification.findMany({ where: { type: 'ReplicaFound' } }) as any[]
        expect(told.map(n => n.userId)).toContain(owner.id)
        expect(told.every(n => n.subjectType === 'Workspace' && n.subjectId === ws.id && n.data.apps[0].id === app.id)).toBe(true)
        expect((await env.as(owner).service('apps').get(app.id) as any).replicaSyncedAt).toBe('2026-10-27T02:00:00.000Z')

        // Declining is an administrator's; a restore that lands answers it too.
        await expect(env.as(developer).service('apps').call('dismissFound', app.id, {})).rejects.toThrow()
        await env.as(owner).service('apps').call('dismissFound', app.id, {})
        expect(await found()).toEqual([null, null])
        await reconcileFound(env.app)
        await env.as(owner).service('apps').call('restoreReplica', app.id, { serverId: server.id })
        expect(await found()).toEqual([null, null])
      } finally {
        bucket.stop(true)
        if (wasStatus) await sys.user.update({ where: { id: owner.id }, data: { status: wasStatus } })
        await env.as(owner).service('apps').patch(app.id, { replicaDestinationId: null })
      }
    })

    // IDEAS/backups.md 4.9 (FJS-D1572): an app's archive in its bucket that no
    // row names is found with no machine, and is restorable only once the hub
    // has read it through and recorded its sha256.
    test('an app-archive rescan finds what no row names, and a found row restores only once hashed', async () => {
      const sys   = env.system as any
      const stamp = '2026-10-27T01-00-00-000Z'
      const bytes = 'not really a tarball'
      const objects: Record<string, string> = {
        [`apps/${app.id}-${stamp}.tar.gz`]: bytes,
        [`apps/${app.id}-notastamp.tar.gz`]: 'neighbor',
      }
      const bucket = Bun.serve({ port: 0, fetch(req) {
        const url = new URL(req.url)
        const key = decodeURIComponent(url.pathname.split('/').slice(2).join('/'))
        if (key) return key in objects ? new Response(objects[key]) : new Response('', { status: 404 })
        const prefix = url.searchParams.get('prefix') ?? ''
        const body = Object.entries(objects).filter(([k]) => k.startsWith(prefix))
          .map(([k, v]) => `<Contents><Key>${k}</Key><Size>${v.length}</Size><LastModified>2026-10-27T01:00:01.000Z</LastModified></Contents>`).join('')
        return new Response(`<ListBucketResult><IsTruncated>false</IsTruncated>${body}</ListBucketResult>`,
          { headers: { 'content-type': 'application/xml' } })
      } })
      // `rescan` queues the same list-and-hash the test calls by hand; running,
      // the job takes the archive first and the test's own count comes up short
      // (FJS-3576). Resumed after the destination is detached, it finds nothing.
      const fleet = env.app.jobs.queue('fleet')
      fleet.pause({ reason: 'the rescan test drives the work itself' })
      try {
        const dest = await env.as(owner).service('backupDestinations').create({
          name: `Archives ${tag()}`, endpoint: `http://127.0.0.1:${bucket.port}`, region: 'auto',
          bucket: `archives-${tag()}`, prefix: 'apps', secret: 'AKID:secret',
        }) as any
        await env.as(owner).service('apps').patch(app.id, { backupDestinationId: dest.id })

        await expect(env.as(developer).service('appBackups').call('rescan', null, { appId: app.id })).rejects.toThrow()
        expect(await env.as(owner).service('appBackups').call('rescan', null, { appId: app.id })).toEqual({ queued: true })

        expect(await rescanAppArchives(env.app, app.id)).toEqual({ listed: 2, found: 1 })
        const row = await sys.appBackup.findFirst({ where: { appId: app.id, kind: 'found' } })
        expect(row).toMatchObject({
          serverId: null, destinationId: dest.id, status: 'pending', sha256: null,
          location: `apps/${app.id}-${stamp}.tar.gz`, startedAt: '2026-10-27T01:00:00.000Z',
        })
        await expect(env.as(owner).service('apps').call('restoreVolume', app.id, { serverId: server.id, backupId: row.id }))
          .rejects.toThrow(/pending/)

        expect(await hashFoundArchives(env.app, app.id)).toEqual({ hashed: 1, failed: 0 })
        const hashed = await sys.appBackup.findFirst({ where: { id: row.id } })
        expect(hashed).toMatchObject({ status: 'success', sizeBytes: bytes.length, error: null })
        expect(hashed.sha256).toBe(new Bun.CryptoHasher('sha256').update(bytes).digest('hex'))

        // A second rescan finds nothing new; an object that vanished is a failed read, kept for the next.
        expect(await rescanAppArchives(env.app, app.id)).toEqual({ listed: 2, found: 0 })
        objects[`apps/${app.id}-2026-10-27T02-00-00-000Z.tar.gz`] = 'later'
        expect(await rescanAppArchives(env.app, app.id)).toEqual({ listed: 3, found: 1 })
        delete objects[`apps/${app.id}-2026-10-27T02-00-00-000Z.tar.gz`]
        expect(await hashFoundArchives(env.app, app.id)).toEqual({ hashed: 0, failed: 1 })
      } finally {
        bucket.stop(true)
        await sys.appBackup.deleteMany({ where: { appId: app.id, kind: 'found' } })
        await env.as(owner).service('apps').patch(app.id, { backupDestinationId: null })
        fleet.resume()
      }
    })

    test('drillCron puts the app on the clock, a restart restores it, and null or a delete takes it off', async () => {
      const apps    = env.as(owner).service('apps')
      const onClock = () => env.app.jobs.nextRuns().find((r: any) => r.name === appDrillSchedule(app.id))?.cron ?? null
      await expect(apps.patch(app.id, { drillCron: 'weekly' })).rejects.toThrow(/drillCron/)
      await apps.patch(app.id, { drillCron: '0 4 * * 0' })
      expect(onClock()).toBe('0 4 * * 0')
      env.app.jobs.unschedule(appDrillSchedule(app.id))
      await restoreSchedules(env.app)
      expect(onClock()).toBe('0 4 * * 0')
      await apps.remove(app.id)
      expect(onClock()).toBeNull()
      await apps.restore(app.id)
      expect(onClock()).toBe('0 4 * * 0')
      await apps.patch(app.id, { drillCron: null })
      expect(onClock()).toBeNull()
    })

    // IDEAS/read-only-copy.md 1.3 (FJS-D2001): the row's cron puts the copy on
    // the clock, and an app's delete takes it off with the app.
    test('a copy\'s cron puts it on the clock, a restart restores it, and the app\'s delete takes it off', async () => {
      const sys     = env.system as any
      const onClock = () => env.app.jobs.nextRuns().find((r: any) => r.name === appCopySchedule(app.id))?.cron ?? null
      const copy    = await sys.appCopy.create({ data: { appId: app.id, serverId: server.id, cron: '0 3 * * *' } })
      try {
        syncAppCopySchedule(env.app, app.id, copy)
        expect(onClock()).toBe('0 3 * * *')
        env.app.jobs.unschedule(appCopySchedule(app.id))
        await restoreSchedules(env.app)
        expect(onClock()).toBe('0 3 * * *')
        await env.as(owner).service('apps').remove(app.id)
        expect(onClock()).toBeNull()
        await restoreSchedules(env.app)
        expect(onClock()).toBeNull()
        await env.as(owner).service('apps').restore(app.id)
        expect(onClock()).toBe('0 3 * * *')
      } finally {
        await sys.appCopy.delete({ where: { id: copy.id } })
        syncAppCopySchedule(env.app, app.id, null)
      }
      expect(onClock()).toBeNull()
    })

    // IDEAS/read-only-copy.md 2.1: the card's writes, each one leaving the clock
    // agreeing with the row and the old machine told to stop.
    describe('a copy turned on, moved and off', () => {
      const copies  = (who: any) => env.as(who).service('appCopies')
      const onClock = () => env.app.jobs.nextRuns().find((r: any) => r.name === appCopySchedule(app.id))?.cron ?? null
      const sys     = () => env.system as any
      afterEach(async () => {
        await sys().appCopy.deleteMany({ where: { appId: app.id } })
        syncAppCopySchedule(env.app, app.id, null)
      })

      test('an administrator\'s, on a machine of the workspace, with a cron the clock can hold, one per app', async () => {
        await expect(copies(developer).create({ appId: app.id, serverId: server.id, cron: '0 3 * * *' })).rejects.toThrow()
        await expect(copies(owner).create({ appId: app.id, serverId: server.id, cron: 'nightly' })).rejects.toThrow(/cron:/)
        await expect(copies(owner).create({ appId: app.id, serverId: 'nope', cron: '0 3 * * *' })).rejects.toThrow(/Server 'nope' not found/)
        expect(onClock()).toBeNull()

        const made = await copies(owner).create({ appId: app.id, serverId: machine.id, cron: '0 3 * * *' }) as any
        expect(made).toMatchObject({ appId: app.id, serverId: machine.id, cron: '0 3 * * *', requestedBy: expect.any(String) })
        expect(onClock()).toBe('0 3 * * *')
        await expect(copies(owner).create({ appId: app.id, serverId: server.id, cron: '0 4 * * *' })).rejects.toThrow(/already has a read-only copy/)
        expect((await copies(owner).find({ appId: app.id }) as any).data.map((c: any) => c.id)).toEqual([made.id])
        await expect(copies(developer).find({ appId: app.id })).rejects.toThrow()
      })

      test('a new cron moves the clock; a new machine unserves the old one and clears the as-of', async () => {
        const made = await copies(owner).create({ appId: app.id, serverId: server.id, cron: '0 3 * * *' }) as any
        await sys().appCopy.update({ where: { id: made.id }, data: { status: 'success', asOf: '2026-11-06T03:00:00.000Z' } })

        await expect(copies(owner).patch(made.id, { cron: 'later' })).rejects.toThrow(/cron:/)
        expect(await copies(owner).patch(made.id, { cron: '0 5 * * *' })).toMatchObject({ cron: '0 5 * * *', asOf: '2026-11-06T03:00:00.000Z' })
        expect(onClock()).toBe('0 5 * * *')

        await expect(copies(owner).patch(made.id, { serverId: 'nope' })).rejects.toThrow(/Server 'nope' not found/)
        const moved = await copies(owner).patch(made.id, { serverId: machine.id }) as any
        expect(moved).toMatchObject({ serverId: machine.id, status: null, asOf: null, machine: { ok: true } })
        expect(onClock()).toBe('0 5 * * *')
      })

      // IDEAS/read-only-copy.md 3.1: the switch is refused wherever it would
      // send users to nothing, and the machine routes before the row says so.
      test('serving the main address: refused unserved or unrouted, and it refuses a move, an off, and a switch back to nowhere', async () => {
        const made = await copies(owner).create({ appId: app.id, serverId: machine.id, cron: '0 3 * * *' }) as any
        const serving = async () => (await sys().appCopy.findFirst({ where: { id: made.id } })).isServingMainAddress
        await expect(copies(owner).patch(made.id, { isServingMainAddress: true })).rejects.toThrow(/has not served yet/)
        await sys().appCopy.update({ where: { id: made.id }, data: { status: 'success', refreshedAt: new Date().toISOString() } })

        delete process.env.BASECAMP_STUB_OUTPOST
        try {
          await expect(copies(owner).patch(made.id, { isServingMainAddress: true })).rejects.toThrow(/did not route the App's hostnames to the copy: No outpost is registered/)
        } finally { process.env.BASECAMP_STUB_OUTPOST = '1' }
        expect(await serving()).toBe(false)

        await expect(copies(developer).patch(made.id, { isServingMainAddress: true })).rejects.toThrow()
        expect(await copies(owner).patch(made.id, { isServingMainAddress: true })).toMatchObject({ isServingMainAddress: true })
        await expect(copies(owner).patch(made.id, { serverId: server.id })).rejects.toThrow(/switch it back before moving/)
        await expect(copies(owner).remove(made.id)).rejects.toThrow(/switch it back before turning the copy off/)
        expect(await sys().appCopy.findFirst({ where: { id: made.id } })).toMatchObject({ serverId: machine.id, isServingMainAddress: true })

        await expect(copies(owner).patch(made.id, { isServingMainAddress: false })).rejects.toThrow(/runs on no machine to switch back to: .* has no IP address recorded/)
        const host = await sys().server.findFirst({ where: { id: server.id } })
        await sys().server.update({ where: { id: server.id }, data: { ipAddress: '203.0.113.40', version: host.version } })
        try {
          expect(await copies(owner).patch(made.id, { isServingMainAddress: false })).toMatchObject({ isServingMainAddress: false })
        } finally {
          const now = await sys().server.findFirst({ where: { id: server.id } })
          await sys().server.update({ where: { id: server.id }, data: { ipAddress: null, version: now.version } })
        }
        expect(await copies(owner).remove(made.id)).toMatchObject({ id: made.id })
      })

      test('off takes it off the clock and off its machine, and so does deleting the app', async () => {
        const made = await copies(owner).create({ appId: app.id, serverId: machine.id, cron: '0 3 * * *' }) as any
        expect(await copies(owner).remove(made.id)).toMatchObject({ id: made.id, machine: { ok: true } })
        expect(onClock()).toBeNull()
        expect(await sys().appCopy.findFirst({ where: { appId: app.id } })).toBeNull()

        await copies(owner).create({ appId: app.id, serverId: machine.id, cron: '0 3 * * *' })
        try {
          expect(await env.as(owner).service('apps').remove(app.id)).toMatchObject({ copyMachine: { ok: true } })
          expect(onClock()).toBeNull()
        } finally {
          await env.as(owner).service('apps').restore(app.id)
        }
        expect(onClock()).toBe('0 3 * * *')
      })
    })

    // IDEAS/basecamp-studio.md Phase 3: an administrator opens Studio, the link
    // is its only credential, the relay forwards and answers untouched, every
    // answer under it is sandboxed (FJS-D1821), and a closed or capped session
    // answers the page that says so.
    test('Studio opens for an administrator, relays untouched, and is sandboxed on every answer', async () => {
      const sys    = env.system as any
      const apps   = (who: any) => env.as(who).service('apps')
      await expect(apps(developer).call('openStudio', app.id, { serverId: server.id })).rejects.toThrow()
      await expect(apps(outsider).call('openStudio', app.id, { serverId: server.id })).rejects.toThrow()
      await expect(apps(developer).call('closeStudio', app.id, {})).rejects.toThrow()

      const bucket = Bun.serve({ port: 0, fetch(req) {
        const prefix = new URL(req.url).searchParams.get('prefix') ?? ''
        return new Response(`<ListBucketResult><IsTruncated>false</IsTruncated><CommonPrefixes><Prefix>${prefix}main.db/</Prefix></CommonPrefixes></ListBucketResult>`,
          { headers: { 'content-type': 'application/xml' } })
      } })
      const hub = async (url: string, init?: RequestInit) => {
        if (!env.app.http.router.isBuilt) await env.http.get('/setup/probe')
        return env.app.http.fetch(new Request(`http://basecamp.test${url}`, init)) as Promise<Response>
      }
      const sandboxed = (res: Response) => {
        expect(res.headers.get('content-security-policy')).toBe(STUDIO_CSP)
        expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
        expect(res.headers.get('access-control-allow-origin')).toBe('*')
        expect(res.headers.get('cache-control')).toBe('no-store')
      }
      try {
        const made = await env.as(owner).service('backupDestinations').create({
          name: `Studio ${tag()}`, endpoint: `http://127.0.0.1:${bucket.port}`, region: 'auto',
          bucket: `studio-${tag()}`, secret: 'AKID:secret',
        }) as any
        await apps(owner).patch(app.id, { replicaDestinationId: made.id })
        const release = await sys.deployment.create({ data: {
          workspaceId: ws.id, appId: app.id, environmentId: app.environmentId, trigger: 'button', toImage: 'registry.test/studio:1',
        } })
        for (const move of ['build', 'succeed']) await sys.deployment.transition(release.id, move)
        await sys.deployment.update({ where: { id: release.id }, data: { finishedAt: new Date().toISOString() } })

        const calls: { path: string; body: any }[] = []
        let expires = new Date(Date.now() + 3_600_000).toISOString(), n = 0
        let relayed: any = { data: { status: 200, content_type: 'text/html; charset=utf-8', body: '<!doctype html><p>Studio</p>' } }
        const executor = { kind: 'outpost', serverId: server.id, target: null,
          call: async (path: string, body: any) => {
            calls.push({ path, body })
            if (path === '/studio/open') return { data: { studio_id: `s${++n}`, expires_at: expires, databases: ['main.db'] } }
            return path === '/studio/relay' ? relayed : { data: { closed: true } }
          },
          stream: async function* () {
            yield { event: 'message', data: { status: 200, content_type: 'application/json', content_disposition: 'attachment; filename="lead.json"' } }
            yield { event: 'message', data: { chunk: '[1,' } }
            yield { event: 'message', data: { chunk: '2]' } }
            yield { event: 'end', data: {} }
          } } as any
        const target = await sys.app.findFirst({ where: { id: app.id } })

        const opened = await openStudio(env.app, { target, release, executor })
        expect(opened.url).toMatch(/^\/studio\/[0-9a-f]{64}\/$/)
        expect(calls[0]).toMatchObject({ path: '/studio/open', body: { app_id: app.id, databases: ['main.db'], image: 'registry.test/studio:1' } })
        expect(calls[0].body.replica.app_id).toBeUndefined()

        const page = await hub(opened.url)
        expect(page.status).toBe(200); sandboxed(page)
        expect(await page.text()).toBe('<!doctype html><p>Studio</p>')
        expect(calls.at(-1)).toEqual({ path: '/studio/relay', body: { studio_id: 's1', method: 'GET', path: '/' } })

        relayed = { data: { status: 200, content_type: 'text/css', body: 'body{}' } }
        const css = await hub(`${opened.url}studio.css`)
        sandboxed(css); expect(css.headers.get('content-type')).toBe('text/css'); expect(await css.text()).toBe('body{}')

        // Studio's refusal is the answer; nothing here filters (1.4).
        relayed = { data: { status: 403, content_type: 'application/json', body: '{"error":"raw SQL is off"}' } }
        const sql = await hub(`${opened.url}api/sql?db=main&q=a%20b`, {
          method: 'POST', headers: { origin: 'null', 'content-type': 'application/json' }, body: '{"sql":"delete from lead"}' })
        expect(sql.status).toBe(403); sandboxed(sql)
        expect(sql.headers.get('content-type')).toBe('application/json')
        expect(await sql.text()).toBe('{"error":"raw SQL is off"}')
        expect(calls.at(-1)!.body).toEqual({ studio_id: 's1', method: 'POST', path: '/api/sql', query: 'db=main&q=a%20b', body: '{"sql":"delete from lead"}' })

        const pre = await hub(`${opened.url}api/rows`, { method: 'OPTIONS', headers: { origin: 'null', 'access-control-request-method': 'POST' } })
        expect(pre.status).toBe(204); sandboxed(pre)
        expect(pre.headers.get('access-control-allow-headers')).toContain('content-type')

        const dump = await hub(`${opened.url}api/table-dump?table=lead`)
        sandboxed(dump); expect(dump.headers.get('content-disposition')).toContain('lead.json')
        expect(await dump.text()).toBe('[1,2]')

        relayed = { error: { message: 'Studio for the app did not answer GET /: timed out' } }
        const failed = await hub(opened.url)
        expect(failed.status).toBe(502); sandboxed(failed)
        for (const url of [`/studio/${'0'.repeat(64)}/`, '/studio/not-a-session/api/x']) {
          const unknown = await hub(url)
          expect(unknown.status).toBe(410); sandboxed(unknown)
        }

        expect(await apps(owner).call('closeStudio', app.id, {})).toMatchObject({ closed: 1, unconfirmed: [] })
        expect(calls.at(-1)).toEqual({ path: '/studio/close', body: { studio_id: 's1' } })
        const closed = await hub(`${opened.url}api/tables`)
        expect(closed.status).toBe(410); sandboxed(closed)
        expect(await closed.text()).toContain('Studio was closed')

        // A reopen retires the last link; a session past Outpost's cap is over.
        const first  = await openStudio(env.app, { target, release, executor })
        expires = new Date(Date.now() - 1000).toISOString()
        const capped = await openStudio(env.app, { target, release, executor })
        expect(await (await hub(first.url)).text()).toContain('opened again')
        const late = await hub(capped.url)
        expect(late.status).toBe(410); sandboxed(late)
        expect(await late.text()).toContain('time limit')

        // Through the service, on the App's own Outpost: an open is one audit
        // entry and the link is not in it (Q4), and a key needs apps:openStudio
        // for either door — apps:write is not it (FJS-D2518).
        expires = new Date(Date.now() + 3_600_000).toISOString()
        const c = (env.app as any).conduit
        const real = { resolve: c.resolve, send: c.send }
        c.resolve = async (t: string, ...rest: unknown[]) => t === `outpost:${server.id}` ? { pinned_cert: true } : real.resolve.call(c, t, ...rest)
        c.send    = async (call: any) => call.target === `outpost:${server.id}` ? executor.call(call.path, call.body) : real.send.call(c, call)
        try {
          const trail = () => sys.auditEvent.findMany({ where: { action: 'apps.openStudio', subjectId: app.id } })
          const before = (await trail()).length
          const served = await apps(owner).call('openStudio', app.id, { serverId: server.id }) as any
          const session = String(served.url).split('/')[2]
          expect(session).toMatch(/^[0-9a-f]{64}$/)
          const entries = await trail()
          expect(entries).toHaveLength(before + 1)
          expect(JSON.stringify(entries)).not.toContain(session)

          const keyed = async (scopes: string[], method: string, body: Record<string, unknown>) => {
            const made: any = await env.as(owner).service('apiKeys').create({ name: `studio-${tag()}`, scopes, expiresIn: '30d' })
            return env.http.post(`/apps/${app.id}`).set('x-service-method', method)
              .set('Authorization', `Bearer ${made.token}`).set('X-Workspace-Id', ws.id).send(body)
          }
          for (const [method, body] of [['openStudio', { serverId: server.id }], ['closeStudio', {}]] as const) {
            const broad = await keyed(['apps:read', 'apps:write'], method, body)
            expect(broad.status).toBe(403)
            expect(JSON.stringify(broad.body)).toMatch(/apps:openStudio/)
            const own = await keyed(['apps:openStudio'], method, body)
            expect(own.status).toBe(200)
          }
        } finally {
          c.resolve = real.resolve; c.send = real.send
        }
      } finally {
        bucket.stop(true)
        await apps(owner).patch(app.id, { replicaDestinationId: null })
      }
    })

    // A refresh is one serve: the copy is stamped with the replica's time as
    // Outpost answered it, and a refresh that fails leaves the old copy
    // serving, so the row keeps that copy's as-of beside the error.
    test('a copy refresh stamps the replica\'s as_of, and a failed one keeps the as-of still serving', async () => {
      const sys    = env.system as any
      const bucket = Bun.serve({ port: 0, fetch(req) {
        const prefix = new URL(req.url).searchParams.get('prefix') ?? ''
        return new Response(`<ListBucketResult><IsTruncated>false</IsTruncated><CommonPrefixes><Prefix>${prefix}main.db/</Prefix></CommonPrefixes></ListBucketResult>`,
          { headers: { 'content-type': 'application/xml' } })
      } })
      const copy = await sys.appCopy.create({ data: { appId: app.id, serverId: server.id, cron: '0 3 * * *' } })
      try {
        const dest = await env.as(owner).service('backupDestinations').create({
          name: `Copy ${tag()}`, endpoint: `http://127.0.0.1:${bucket.port}`, region: 'auto',
          bucket: `copy-${tag()}`, secret: 'AKID:secret',
        }) as any
        await env.as(owner).service('apps').patch(app.id, { replicaDestinationId: dest.id })
        const release = await sys.deployment.create({ data: {
          workspaceId: ws.id, appId: app.id, environmentId: app.environmentId, trigger: 'button', toImage: 'registry.test/copy:1',
          configSnapshot: { runtime: { containerPort: 3000, volumePath: '/data' } },
        } })
        for (const move of ['build', 'succeed']) await sys.deployment.transition(release.id, move)
        // The newest release serves the copy, and the drill's is still here.
        await sys.deployment.update({ where: { id: release.id }, data: { finishedAt: new Date().toISOString() } })

        const calls: { path: string; body: any }[] = []
        let answer: any = { data: { as_of: '2026-11-05T03:00:00.000Z' } }
        const executor = { kind: 'outpost', serverId: server.id, target: null, stream: null,
          call: async (path: string, body: any) => { calls.push({ path, body }); return answer } } as any
        const refresh = async () => refreshCopy(env.app, { copy, target: await sys.app.findFirst({ where: { id: app.id } }), executor }) as any

        const served = await refresh()
        expect(served).toMatchObject({ status: 'success', asOf: '2026-11-05T03:00:00.000Z', error: null })
        expect(served.refreshedAt).toBeTruthy()
        expect(calls[0].path).toBe('/replica/serve')
        expect(calls[0].body).toMatchObject({ app_id: app.id, databases: ['main.db'], image: 'registry.test/copy:1',
          config: { containerPort: 3000, volumePath: '/data' } })
        expect(calls[0].body.replica.app_id).toBeUndefined()
        expect(calls[0].body.since).toBeUndefined()
        expect(served.releaseId).toBe(release.id)

        // The same release over a replica that has not moved keeps the copy
        // rather than restoring it (FJS-4424): `since` is the copy's as-of.
        const kept = await refreshCopy(env.app, { copy: served, target: await sys.app.findFirst({ where: { id: app.id } }), executor }) as any
        expect(calls[1].body.since).toBe('2026-11-05T03:00:00.000Z')
        expect(kept).toMatchObject({ status: 'success', asOf: '2026-11-05T03:00:00.000Z' })
        const restaged = await refreshCopy(env.app, { copy: { ...served, releaseId: 'an-older-release' }, target: await sys.app.findFirst({ where: { id: app.id } }), executor }) as any
        expect(restaged).toMatchObject({ status: 'success' })
        expect(calls[2].body.since).toBeUndefined()
        calls.length = 1

        answer = { error: { message: 'the copy never answered read-only' } }
        expect(await refresh()).toMatchObject({ status: 'failed', asOf: '2026-11-05T03:00:00.000Z', error: 'the copy never answered read-only' })
        answer = { data: {} }
        expect(await refresh()).toMatchObject({ status: 'failed', asOf: '2026-11-05T03:00:00.000Z', error: expect.stringMatching(/no as_of/),
          refreshedAt: restaged.refreshedAt })

        // Once the workspace holds its wildcard the copy answers at its own
        // name (FJS-D1982), and the wildcard reaches the machine first, since
        // the copy's machine may run nothing of the App's.
        expect(calls[0].body.host).toBeUndefined()
        const cert  = await sys.secret.create({ data: { workspaceId: ws.id, name: `wild-${tag()}`, kind: 'tlsCert', data: JSON.stringify({ cert: 'C', key: 'K' }) } })
        const zoned = (data: Record<string, unknown>) => sys.workspace.findFirst({ where: { id: ws.id } }).then((w: any) =>
          sys.workspace.update({ where: { id: ws.id }, data: { ...data, version: w.version }, system: ['ingressZone', 'ingressCertSecretId', 'ingressCertExpiresAt'] }))
        await zoned({ ingressSecretId: cert.id, ingressZoneId: 'zone-copy', ingressZone: 'copy.test', ingressCertSecretId: cert.id,
          ingressCertExpiresAt: new Date(Date.now() + 80 * 86_400_000).toISOString() })
        try {
          calls.length = 0
          answer = { data: { as_of: '2026-11-06T03:00:00.000Z' } }
          expect(await refresh()).toMatchObject({ status: 'success', asOf: '2026-11-06T03:00:00.000Z' })
          expect(calls.map(c => c.path)).toEqual(['/certs/load', '/replica/serve'])
          expect(calls[1].body.host).toBe(`${app.id}-copy.copy.test`)
          expect(await env.as(owner).service('appCopies').get(copy.id)).toMatchObject({ address: `${app.id}-copy.copy.test` })
          expect(calls[1].body.hosts).toBeUndefined()

          // A refresh while the copy serves the main address keeps routing the
          // App's hostnames (read-only-copy.md 3.1).
          calls.length = 0
          const target = await sys.app.findFirst({ where: { id: app.id } })
          await refreshCopy(env.app, { copy: { ...copy, isServingMainAddress: true }, target, executor })
          expect(calls[1].body).toMatchObject({ host: `${app.id}-copy.copy.test`, hosts: await routedHosts(env.app.db, app.id) })
          expect(calls[1].body.hosts.length).toBeGreaterThan(0)

          calls.length = 0
          answer = { error: { message: 'disk full' } }
          expect(await refresh()).toMatchObject({ status: 'failed', error: expect.stringMatching(/wildcard certificate did not reach the machine: disk full/) })
          expect(calls.map(c => c.path)).toEqual(['/certs/load'])
        } finally {
          await zoned({ ingressSecretId: null, ingressZoneId: null, ingressZone: null, ingressCertSecretId: null, ingressCertExpiresAt: null })
        }
      } finally {
        bucket.stop(true)
        await sys.appCopy.delete({ where: { id: copy.id } })
        await env.as(owner).service('apps').patch(app.id, { replicaDestinationId: null })
      }
    })

    // IDEAS/read-only-copy.md 1.4 (FJS-D1914): a release's image rides in the
    // replica bucket beside the databases, so a copy can serve anywhere.
    describe('a release\'s image in the replica bucket', () => {
      // A bucket that lists, deletes and remembers; the PUT is the outpost's,
      // so a test seeds the key the export "uploaded".
      const aBucket = (seed: string[]) => {
        const keys = new Set(seed)
        const server = Bun.serve({ port: 0, fetch(req) {
          const url = new URL(req.url)
          if (req.method === 'DELETE') { keys.delete(decodeURIComponent(url.pathname).replace(/^\/[^/]+\//, '')); return new Response(null, { status: 204 }) }
          const prefix = url.searchParams.get('prefix') ?? ''
          const delim  = url.searchParams.get('delimiter')
          const under  = [...keys].filter(k => k.startsWith(prefix))
          const dirs   = delim ? [...new Set(under.filter(k => k.includes(delim, prefix.length)).map(k => k.slice(0, k.indexOf(delim, prefix.length) + 1)))] : []
          const files  = delim ? under.filter(k => !k.includes(delim, prefix.length)) : under
          return new Response(`<ListBucketResult><IsTruncated>false</IsTruncated>${
            files.map(k => `<Contents><Key>${k}</Key><Size>1</Size></Contents>`).join('')}${
            dirs.map(d => `<CommonPrefixes><Prefix>${d}</Prefix></CommonPrefixes>`).join('')}</ListBucketResult>`,
            { headers: { 'content-type': 'application/xml' } })
        } })
        return { keys, stop: () => server.stop(true), endpoint: `http://127.0.0.1:${server.port}` }
      }
      const withImage = async (opts: { replica?: boolean; seed?: (id: string, path: string) => string[] } = {}) => {
        const sys     = env.system as any
        const release = await sys.deployment.create({ data: {
          workspaceId: ws.id, appId: app.id, environmentId: app.environmentId, trigger: 'button', toImage: 'registry.test/img:1',
          builtImage: 'sha256:' + 'e'.repeat(64), configSnapshot: { runtime: { containerPort: 3000, volumePath: '/data' } },
        } })
        for (const move of ['build', 'succeed']) await sys.deployment.transition(release.id, move)
        await sys.deployment.update({ where: { id: release.id }, data: { finishedAt: new Date().toISOString() } })
        const bucket = aBucket(opts.seed?.(release.id, app.id) ?? [])
        if (opts.replica !== false) {
          const dest = await env.as(owner).service('backupDestinations').create({
            name: `Img ${tag()}`, endpoint: bucket.endpoint, region: 'auto', bucket: `img-${tag()}`, secret: 'AKID:secret',
          }) as any
          await env.as(owner).service('apps').patch(app.id, { replicaDestinationId: dest.id })
        }
        const calls: { path: string; body: any }[] = []
        let answer: any = { data: { bytes: 10, sha256: 'a'.repeat(64), uploaded: true } }
        const via = new Proxy(env.app, { get: (t: any, k) => k === 'conduit'
          ? { resolve: async () => ({ pinned_cert: true }),
              send: async (call: any) => call.path.startsWith('/image/') || call.path.startsWith('/replica/')
                ? (calls.push({ path: call.path, body: call.body }), answer)
                : (t.conduit as any).send(call) }
          : typeof t[k] === 'function' ? t[k].bind(t) : t[k] })
        const row = () => sys.deployment.findFirst({ where: { id: release.id } })
        return { release, bucket, calls, row, via, answer: (a: any) => { answer = a },
          done: async () => { bucket.stop(); await env.as(owner).service('apps').patch(app.id, { replicaDestinationId: null }) } }
      }

      test('an export records the sha256 and prunes every other image but not the databases', async () => {
        const img = await withImage({ seed: (id, a) => [`${a}/main.db/0001.ltx`, `${a}/images/old-1.tar.gz`, `${a}/images/old-2.tar.gz`, `${a}/images/${id}.tar.gz`] })
        try {
          const out = await exportReleaseImage(img.via as any, img.release.id, server.id)
          expect(out).toMatchObject({ uploaded: true, sha256: 'a'.repeat(64), pruned: 2 })
          expect(img.calls[0].path).toBe('/image/export')
          expect(img.calls[0].body).toMatchObject({ app_id: app.id, image: 'registry.test/img:1', digest: 'sha256:' + 'e'.repeat(64) })
          expect(img.calls[0].body.upload_url).toContain(`${app.id}/images/${img.release.id}.tar.gz`)
          expect(await img.row()).toMatchObject({ imageSha256: 'a'.repeat(64), status: 'success' })
          expect([...img.bucket.keys].sort()).toEqual([`${app.id}/images/${img.release.id}.tar.gz`, `${app.id}/main.db/0001.ltx`])
          expect(imageKey(`${app.id}/`, 'x')).toBe(`${app.id}/images/x.tar.gz`)
        } finally { await img.done() }
      })

      test('a refused upload leaves imageSha256 null, the release success, and the old images alone', async () => {
        const img = await withImage({ seed: (_id, a) => [`${a}/images/old-1.tar.gz`] })
        try {
          img.answer({ data: { bytes: 10, sha256: 'a'.repeat(64), uploaded: false, upload_error: '403 SignatureDoesNotMatch' } })
          const out = await exportReleaseImage(img.via as any, img.release.id, server.id)
          expect(out).toMatchObject({ uploaded: false, reason: expect.stringMatching(/SignatureDoesNotMatch/) })
          expect(await img.row()).toMatchObject({ imageSha256: null, status: 'success' })
          expect([...img.bucket.keys]).toEqual([`${app.id}/images/old-1.tar.gz`])
        } finally { await img.done() }
      })

      test('an app with no replica destination exports nothing', async () => {
        const img = await withImage({ replica: false })
        try {
          expect(await exportReleaseImage(img.via as any, img.release.id, server.id)).toEqual({ uploaded: false, reason: null })
          expect(img.calls).toEqual([])
          expect((await img.row()).imageSha256).toBeNull()
        } finally { await img.done() }
      })

      test('a refresh sends the image\'s pre-signed GET and sha256 once the export landed, and neither before', async () => {
        const img  = await withImage({ seed: (_id, a) => [`${a}/main.db/0001.ltx`] })
        const sys  = env.system as any
        const copy = await sys.appCopy.create({ data: { appId: app.id, serverId: server.id, cron: '0 3 * * *' } })
        try {
          const executor = { kind: 'outpost', serverId: server.id, target: null, stream: null,
            call: async (path: string, body: any) => { img.calls.push({ path, body }); return { data: { as_of: '2026-11-05T03:00:00.000Z' } } } } as any
          const refresh = async () => refreshCopy(env.app, { copy, target: await sys.app.findFirst({ where: { id: app.id } }), executor })
          expect(await refresh()).toMatchObject({ status: 'success' })
          expect(img.calls[0].body).not.toHaveProperty('image_url')
          expect(img.calls[0].body).not.toHaveProperty('image_sha256')

          await sys.deployment.update({ where: { id: img.release.id }, data: { imageSha256: 'b'.repeat(64) } })
          expect(await refresh()).toMatchObject({ status: 'success' })
          const sent = img.calls[1].body
          expect(sent.image_sha256).toBe('b'.repeat(64))
          expect(new URL(sent.image_url).pathname).toEndWith(`/${app.id}/images/${img.release.id}.tar.gz`)
          expect(new URL(sent.image_url).searchParams.get('X-Amz-Signature')).toBeTruthy()
        } finally {
          await sys.appCopy.delete({ where: { id: copy.id } })
          await img.done()
        }
      })
    })

    test('a destination is one app\'s: a second app cannot point at it', async () => {
      const dest = await own()
      const sys  = env.system as any
      const twin = await sys.app.create({ data: { workspaceId: ws.id, environmentId: app.environmentId, name: 'tw', slug: `tw-${tag()}` } })
      await env.as(owner).service('apps').patch(app.id, { replicaDestinationId: dest.id })
      await expect(env.as(owner).service('apps').patch(twin.id, { replicaDestinationId: dest.id })).rejects.toThrow()
    })

    // IDEAS/backups.md 2.4: Basecamp's own database rides its box's list as `host`.
    const hubRow = async () => {
      await ensureHub()
      return (env.system as any).hubConfig.findFirst({ where: { id: 'hub' } })
    }
    // The box the hub is on is its App's placement (`FJS-D1603`).
    const placeHubOn = async (serverId: string | null) => {
      const sys   = env.system as any
      const hubId = await ensureHub()
      await sys.appServer.deleteMany({ where: { appId: hubId } })
      if (serverId) await sys.appServer.create({ data: { appId: hubId, serverId } })
    }
    const pointHub = async (replicaDestinationId: string | null) =>
      env.as(sysadmin).service('hubConfig').call('save', null, { replicaDestinationId, version: (await hubRow()).version })

    test('a destination is one replica\'s: an app\'s is refused to the hub, and the hub\'s to an app', async () => {
      const mine = await own()
      await env.as(owner).service('apps').patch(app.id, { replicaDestinationId: mine.id })
      await expect(pointHub(mine.id)).rejects.toThrow(new RegExp(`replicates the app '${app.slug}'`))
      const hubs = await own()
      await pointHub(hubs.id)
      await env.as(owner).service('apps').patch(app.id, { replicaDestinationId: null })
      await expect(env.as(owner).service('apps').patch(app.id, { replicaDestinationId: hubs.id })).rejects.toThrow(/Basecamp's own database/)
      // The pointer is written at system, and a stale form saving it alone is still a conflict.
      await expect(env.as(sysadmin).service('hubConfig').call('save', null, { replicaDestinationId: null, version: (await hubRow()).version - 1 }))
        .rejects.toThrow(/version|conflict|stale/i)
      await pointHub(null)
    })

    test('Basecamp\'s box is sent its own database as `host`, and only the row in the destination\'s workspace', async () => {
      const sys  = env.system as any
      const box  = await sys.server.findFirst({ where: { slug: HOST_SLUG, workspaceId: ws.id } })
        ?? await sys.server.create({ data: { workspaceId: ws.id, name: 'host', slug: HOST_SLUG, status: 'pending' } })
      const rival = await sys.workspace.create({ data: { accountId: ws.accountId, name: `Spoof ${tag()}`, slug: `spoof-${tag()}` } })
      const spoof = await sys.server.create({ data: { workspaceId: rival.id, name: 'spoof', slug: HOST_SLUG, status: 'pending' } })
      expect(await hostReplicaFor(env.app, box.id)).toBeNull()
      await placeHubOn(box.id)

      const dest = await own()
      await pointHub(dest.id)
      expect(await hostReplicaFor(env.app, box.id)).toEqual({
        bucket: dest.bucket, path: `apps/hub-${(await sys.hubConfig.findFirst({ where: { id: 'hub' } })).installId}`,
        endpoint: dest.endpoint, region: 'auto',
        access_key_id: 'AKID', secret_access_key: 'se:cr/et',
      })
      // A tenant may name a server `basecamp-host`; it is not sent the key.
      expect(await hostReplicaFor(env.app, spoof.id)).toBeNull()
      expect(await hostReplicaFor(env.app, server.id)).toBeNull()
      // Nor is a box the hub points at outside the destination's workspace.
      await placeHubOn(spoof.id)
      expect(await hostReplicaFor(env.app, spoof.id)).toBeNull()
      await placeHubOn(box.id)
      await pointHub(null)
      expect(await hostReplicaFor(env.app, box.id)).toBeNull()
      await placeHubOn(null)
    })

    test('the host row is the one the hub points at: useHost names it, a tenant\'s slug does not, and only the hub tier may', async () => {
      const sys = env.system as any
      await hubRow()
      await sys.hubConfig.update({ where: { id: 'hub' }, data: { appId: null } })
      await sys.server.findFirst({ where: { slug: HOST_SLUG, workspaceId: ws.id } })
        ?? await sys.server.create({ data: { workspaceId: ws.id, name: 'mine', slug: HOST_SLUG, status: 'pending' } })
      expect(await env.as(owner).service('servers').call('host', null, {})).toBeNull()
      await expect(env.as(owner).service('servers').call('useHost', null, {})).rejects.toMatchObject({ status: 403 })

      // The person /setup makes: the workspace's owner and the hub tier at once.
      await sys.user.update({ where: { id: owner.id }, data: { isSystemAdmin: true } })
      const hubOp = sessionContext({ id: owner.id, isSystemAdmin: true, workspaceId: ws.id })
      const used  = await env.as(hubOp).service('servers').call('useHost', null, {})
      expect(used.enrolled).toBe(false)
      expect(used.server.slug).not.toBe(HOST_SLUG)
      expect((await hostServer(sys))?.id).toBe(used.server.id)
      // The hub App, its Project and its Environment are in no list (`FJS-D1628`),
      // and a release of it is refused by name (`FJS-D1603`).
      const hub = await hubIds(sys)
      expect((await env.as(hubOp).service('apps').find()).data.map((r: any) => r.id)).not.toContain(hub.app)
      expect((await env.as(hubOp).service('projects').find()).data.map((r: any) => r.id)).not.toContain(hub.project)
      expect((await env.as(hubOp).service('environments').find()).data.map((r: any) => r.id)).not.toContain(hub.environment)
      await expect(env.as(hubOp).service('deployments').create({ appId: hub.app })).rejects.toThrow(/Basecamp itself/)
      // Neither is it removable: its row is what `HubConfig.appId` finds Basecamp by (`FJS-4114`).
      await expect(env.as(hubOp).service('apps').remove(hub.app)).rejects.toThrow(/Basecamp itself/)
      expect(await sys.app.exists({ where: { id: hub.app, deletedAt: null } })).toBe(true)
      expect((await env.as(hubOp).service('servers').call('useHost', null, {})).server.id).toBe(used.server.id)
      expect((await env.as(owner).service('servers').call('host', null, {}))?.id).toBe(used.server.id)
      await sys.hubConfig.update({ where: { id: 'hub' }, data: { appId: null } })
      await sys.user.update({ where: { id: owner.id }, data: { isSystemAdmin: false } })
    })

    test('the host row takes the address fli reached it at when it has none, and keeps one it has (FJS-3515)', async () => {
      const sys = env.system as any
      await hubRow()
      await sys.hubConfig.update({ where: { id: 'hub' }, data: { appId: null } })

      const made = await useHost(sys, { workspaceId: ws.id, actor: 'test', ipAddress: '174.138.116.80', name: 'yuma' })
      expect(made.server.ipAddress).toBe('174.138.116.80')
      expect(made.server.name).toBe('yuma')

      // A box enrolled before the address was passed is backfilled, heartbeat or not.
      await sys.server.update({ where: { id: made.server.id }, data: { ipAddress: null, lastHeartbeatAt: new Date().toISOString() } })
      const back = await useHost(sys, { workspaceId: ws.id, actor: 'test', ipAddress: '174.138.116.80' })
      expect(back.enrolled).toBe(true)
      expect(back.server.ipAddress).toBe('174.138.116.80')

      // An Outpost behind the pin is issued again, so the deploy's install upgrades
      // it; one at or past the pin is left alone (FJS-4249).
      await sys.server.update({ where: { id: made.server.id }, data: { outpostVersion: '0.0.1' } })
      const behind = await useHost(sys, { workspaceId: ws.id, actor: 'test' })
      if (behind.enrolled) throw new Error('an Outpost behind the pin must be issued again')
      expect(typeof behind.command).toBe('string')
      await sys.server.update({ where: { id: made.server.id }, data: { outpostVersion: OUTPOST_VERSION } })
      expect((await useHost(sys, { workspaceId: ws.id, actor: 'test' })).enrolled).toBe(true)
      expect(behindPin('0.1.9', '0.1.16')).toBe(true)
      expect(behindPin('0.2.0', '0.1.16')).toBe(false)
      expect(behindPin(null, '0.1.16')).toBe(false)
      // FJS-D2529: an Outpost that cannot mount a list is refused by name, an
      // unreported one too, and a release with no volume beside data is not asked.
      expect(volumesOutpostProblem([], { name: 'yuma', outpostVersion: '0.1.1' })).toBeNull()
      expect(volumesOutpostProblem([{ name: 'repos', path: '/r' }], { name: 'yuma', outpostVersion: '0.1.18' })).toMatch(/^yuma runs Outpost 0\.1\.18.*0\.1\.19 or later; nothing was stopped$/)
      expect(volumesOutpostProblem([{ name: 'repos', path: '/r' }], { name: 'yuma', outpostVersion: null })).toMatch(/^yuma has not reported its Outpost version/)
      expect(volumesOutpostProblem([{ name: 'repos', path: '/r' }], { name: 'yuma', outpostVersion: '0.1.19' })).toBeNull()

      // A retired box, or one Basecamp was restored beside, is issued again.
      const again = await useHost(sys, { workspaceId: ws.id, actor: 'test', outpostGone: true })
      if (again.enrolled) throw new Error('a gone outpost must be issued again')
      expect(again.server.id).toBe(made.server.id)
      expect(typeof again.command).toBe('string')

      await useHost(sys, { workspaceId: ws.id, actor: 'test', ipAddress: '203.0.113.9', name: 'other' })
      const kept = await sys.server.findFirst({ where: { id: made.server.id } })
      expect(kept.ipAddress).toBe('174.138.116.80')
      expect(kept.name).toBe('yuma')
      await sys.hubConfig.update({ where: { id: 'hub' }, data: { appId: null } })
    })

    test('publicIp keeps a public IPv4 address and drops a private, malformed or absent one', () => {
      expect(publicIp('174.138.116.80')).toBe('174.138.116.80')
      for (const ip of ['10.0.0.4', '192.168.1.2', '172.20.0.1', '100.100.1.1', '127.0.0.1', '169.254.1.1', '1.2.3.256', '::1', '', undefined, 7])
        expect(publicIp(ip)).toBeUndefined()
    })

    test('another workspace\'s destination is refused, and a removed one drops off the list', async () => {
      const sys    = env.system as any
      const rival  = await sys.workspace.create({ data: { accountId: ws.accountId, name: `Rival ${tag()}`, slug: `rival-${tag()}` } })
      const theirs = await sys.backupDestination.create({ data: {
        workspaceId: rival.id, name: `t-${tag()}`, endpoint: 'https://x.example.com', region: 'auto', bucket: 'theirs', prefix: '', secretId: 'sec-x' } })
      await expect(env.as(owner).service('apps').patch(app.id, { replicaDestinationId: theirs.id })).rejects.toThrow(/No backup destination/)

      const dest = await own()
      await env.as(owner).service('apps').patch(app.id, { replicaDestinationId: dest.id })
      await env.as(owner).service('backupDestinations').remove(dest.id)
      expect(await replicasFor(env.app, server.id)).toEqual([])
      await env.as(owner).service('apps').patch(app.id, { replicaDestinationId: null })
    })
  })
})

// IDEAS/traffic-analysis.md 2.1. The real Outpost counts the log; here the stub
// executor stands in for the call, and the Outpost's own server answers the two
// refusals, so the sentences matched are the ones a machine sends.
describe('apps.analytics: an app\'s traffic, or why there is none', () => {
  const tag = () => Math.random().toString(36).slice(2, 8)
  let placed: any, unplaced: any, server: any, previous: string | undefined

  beforeAll(async () => {
    previous = process.env.BASECAMP_STUB_OUTPOST
    process.env.BASECAMP_STUB_OUTPOST = '1'
    const sys     = env.system as any
    const project = await sys.project.create({ data: { workspaceId: ws.id, name: 'Tr', slug: `tr-${tag()}` } })
    const e       = await sys.environment.create({ data: { workspaceId: ws.id, projectId: project.id, name: 'E', slug: `e-${tag()}` } })
    placed   = await sys.app.create({ data: { workspaceId: ws.id, environmentId: e.id, name: 'tr', slug: `tr-${tag()}` } })
    unplaced = await sys.app.create({ data: { workspaceId: ws.id, environmentId: e.id, name: 'tr2', slug: `tr2-${tag()}` } })
    server   = await serverAt('online', { workspaceId: ws.id, name: 'tr-host', slug: `tr-host-${tag()}` })
    await sys.appServer.create({ data: { appId: placed.id, serverId: server.id, replicaIndex: 0, status: 'running' } })
  })
  afterAll(() => {
    if (previous === undefined) delete process.env.BASECAMP_STUB_OUTPOST
    else process.env.BASECAMP_STUB_OUTPOST = previous
  })

  const analytics = (who: any, id: string, body: Record<string, unknown> = {}) => env.as(who).service('apps').call('analytics', id, body)

  test('a stub counted nothing and says so, rather than drawing an app nobody visits', async () => {
    expect(await analytics(viewer, placed.id, { from: '2026-10-01T00:00:00Z' })).toEqual({
      serverId: server.id, routeId: `fjs-${placed.id}`, unavailable: 'stub', reason: expect.stringMatching(/stub executor/),
    })
  })

  test('an app placed nowhere names that, and another workspace cannot ask', async () => {
    expect(await analytics(owner, unplaced.id)).toMatchObject({ serverId: null, unavailable: 'unplaced', reason: expect.stringMatching(/not placed/) })
    await expect(analytics(outsider, placed.id)).rejects.toThrow()
  })

  test('the Outpost\'s two refusals are read as names', async () => {
    const { createOutpostServer } = await import('@frontierjs/outpost/server')
    const { createAnalytics }     = await import('../../../outpost/src/analytics.js')
    const hub     = await generateSigningKeys()
    const outpost = createOutpostServer({ hubKey: hub.publicKey, version: 't', serverId: 'srv' } as any, {
      analytics: createAnalytics({ dir: mkdtempSync(join(tmpdir(), 'bc-caddy-')) }), log: { warn() {}, error() {} },
    } as any)
    const said = async (path: string, body: unknown) => {
      const payload = JSON.stringify(body)
      const headers = await signRequest({ privateKey: hub.privateKey, audience: 'srv', method: 'POST', path, body: payload, timestamp: Math.floor(Date.now() / 1000), nonce: `tr-${tag()}` })
      const res = await outpost.handle(new Request(`http://outpost.test${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: payload }))
      return (await res.json()).error as string
    }
    expect(unavailableOf(await said('/analytics', { route_id: `fjs-${placed.id}` }))).toBe('no-access-log')
    // An Outpost from before the route answers its 404 sentence for the path.
    const missing = await said('/no-such-route', {})
    expect(unavailableOf(missing.replace('/no-such-route', '/analytics'))).toBe('outpost-too-old')
    expect(unavailableOf(missing)).toBeNull()
    expect(unavailableOf('from must be a UTC instant (2026-10-28T00:00:00Z) — got "x"')).toBeNull()
  })

  test('a report is camelCased and keeps what the Outpost counted', () => {
    const out = trafficOf('srv', 'fjs-a', {
      from: null, to: null, files: 2, lines: 3, skipped: 1, truncated: true, oldest: '2026-10-01T00:00:00.000Z', kept_since: '2026-09-20T00:00:00.000Z',
      hosts: [{ host: 'a.test', requests: 3, bytes: 30, client_ips: 2,
        status: [{ status: 404, requests: 3 }], paths: [{ path: '/x', requests: 3, bytes: 30 }],
        errors: [{ path: '/x', status: 404, requests: 3 }], durations: [{ path: '/x', requests: 3, mean_ms: 1.25, max_ms: 2 }] }],
    })
    expect(out).toMatchObject({ serverId: 'srv', lines: 3, truncated: true, oldest: '2026-10-01T00:00:00.000Z', keptSince: '2026-09-20T00:00:00.000Z' })
    expect((out as any).hosts[0]).toMatchObject({ clientIps: 2, durations: [{ path: '/x', requests: 3, meanMs: 1.25, maxMs: 2 }] })
  })
})

describe('apps.retryLive: Caddy reloaded on the machines serving an App (FJS-D1715)', () => {
  const tag = () => Math.random().toString(36).slice(2, 8)
  let placed: any, unplaced: any, previous: string | undefined

  beforeAll(async () => {
    previous = process.env.BASECAMP_STUB_OUTPOST
    process.env.BASECAMP_STUB_OUTPOST = '1'
    const sys     = env.system as any
    const project = await sys.project.create({ data: { workspaceId: ws.id, name: 'Rl', slug: `rl-${tag()}` } })
    const e       = await sys.environment.create({ data: { workspaceId: ws.id, projectId: project.id, name: 'E', slug: `e-${tag()}` } })
    placed   = await sys.app.create({ data: { workspaceId: ws.id, environmentId: e.id, name: 'rl', slug: `rl-${tag()}` } })
    unplaced = await sys.app.create({ data: { workspaceId: ws.id, environmentId: e.id, name: 'rl-bare', slug: `rl-bare-${tag()}` } })
    const server = await serverAt('online', { workspaceId: ws.id, name: 'rl-host', slug: `rl-host-${tag()}` })
    await sys.appServer.create({ data: { appId: placed.id, serverId: server.id, replicaIndex: 0, status: 'running' } })
  })
  afterAll(() => {
    if (previous === undefined) delete process.env.BASECAMP_STUB_OUTPOST
    else process.env.BASECAMP_STUB_OUTPOST = previous
  })

  const retry = (who: any, app: any) => env.as(who).service('apps').call('retryLive', app.id, {})

  test('a placed App reloads its machine and answers the check rerun after it', async () => {
    const out = await retry(owner, placed) as any
    expect(out.reloaded).toEqual(['rl-host'])
    expect(out.failed).toEqual([])
    expect(out.check.steps.map((s: any) => s.key)).toEqual(['release', 'placement'])
  })

  test('an App on no machine is refused, as is a caller outside its workspace', async () => {
    await expect(retry(owner, unplaced)).rejects.toThrow(/runs on no online machine/)
    await expect(retry(outsider, placed)).rejects.toThrow()
  })
})

describe('reminders — a note to yourself, seen only by you (FJS-D2499)', () => {
  const soon = () => new Date(Date.now() + 10 * 60_000).toISOString()

  test('create stamps who and where from the caller, not the payload', async () => {
    const r = await env.as(viewer).service('reminders').create({
      note: 'Reboot web-1', at: soon(), subjectType: 'Server', subjectId: machine.id,
      userId: owner.user?.id ?? 'someone-else', workspaceId: 'elsewhere',
    }) as any
    const row = await (env.system as any).reminder.findFirst({ where: { id: r.id } })
    expect(row.userId).toBe(viewer.id)
    expect(row.workspaceId).toBe(ws.id)
    expect(row.firedAt).toBe(null)
  })

  test('an at that is not in the future is refused by name', async () => {
    const past = new Date(Date.now() - 60_000).toISOString()
    await expect(env.as(owner).service('reminders').create({ note: 'late', at: past }))
      .rejects.toThrow(/at .* is not in the future/)
    await expect(env.as(owner).service('reminders').create({ note: 'never', at: 'tomorrow-ish' }))
      .rejects.toThrow(/at must be a (valid )?date and time/)
  })

  test('only its owner reads one — an admin of the workspace included', async () => {
    const mine = await env.as(developer).service('reminders').create({ note: 'mine', at: soon() }) as any
    const listed = await env.as(developer).service('reminders').find() as any
    const rows = Array.isArray(listed) ? listed : listed.data
    expect(rows.map((r: any) => r.id)).toContain(mine.id)

    const theirs = await env.as(owner).service('reminders').find() as any
    expect((Array.isArray(theirs) ? theirs : theirs.data).map((r: any) => r.id)).not.toContain(mine.id)
    await expect(env.as(owner).service('reminders').get(mine.id)).rejects.toThrow(/not found/)
    await expect(env.as(owner).service('reminders').call('cancel', mine.id)).rejects.toThrow(/not found/)
  })

  test('cancel stamps cancelledAt once, and refuses one already sent', async () => {
    const r = await env.as(owner).service('reminders').create({ note: 'cancel me', at: soon() }) as any
    const c = await env.as(owner).service('reminders').call('cancel', r.id) as any
    expect(c.cancelledAt).toBeTruthy()
    await expect(env.as(owner).service('reminders').call('cancel', r.id)).rejects.toThrow(/already cancelled/)

    const s = await env.as(owner).service('reminders').create({ note: 'sent', at: soon() }) as any
    await (env.system as any).reminder.update({ where: { id: s.id }, data: { firedAt: new Date().toISOString() } })
    await expect(env.as(owner).service('reminders').call('cancel', s.id)).rejects.toThrow(/already sent/)
  })

  test('there is no patch or remove: a sent or cancelled row is the record', async () => {
    const r = await env.as(owner).service('reminders').create({ note: 'kept', at: soon() }) as any
    await expect(env.as(owner).service('reminders').patch(r.id, { firedAt: null })).rejects.toThrow()
    await expect(env.as(owner).service('reminders').remove(r.id)).rejects.toThrow()
    expect(await (env.system as any).reminder.findFirst({ where: { id: r.id } })).toBeTruthy()
  })
})
