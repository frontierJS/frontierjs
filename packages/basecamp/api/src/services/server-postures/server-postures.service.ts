// src/services/server-postures/server-postures.service.ts
// A fleet machine's security posture: what its Outpost read, graded.
//
// Mounted at /serverPostures. Custom methods dispatch on X-Service-Method:
//   report — the outpost's, no session, signed; one report per call
//   check  — *check now*: asks the machine's outpost through conduit, then the same ingest
//   latest — one machine's newest report, graded for staleness on read
//   fleet  — every machine in the workspace, worst first, and the vulnerable
//            dependency count; what /security/ draws
//   host   — the box this Basecamp runs on, hub only; what /hub/security/ draws.
//            It is the server the hub App is placed on (`FJS-D1603`), graded with the `hub.*`
//            controls beside its own (FJS-D1241)
//
// The Outpost reports facts and `domain/host/posture.ts` grades them (IDEAS/server-posture.md
// § Outpost reads, Basecamp grades). **A failing control never refuses a
// deploy**: it is a ServerEvent, a metric and a notification, because refusing
// releases over an sshd setting turns a hygiene finding into an outage.
//
// `ServerPosture` has no `workspaceId`; its scope is the join through Server,
// which litestone walks, so a read through `db()` is confined like Volume's.

import { createService, NotFound, BadRequest, $ } from '@frontierjs/junction'
import { LEVELS } from '@frontierjs/litestone'
import { sessionScope, workspaceChannel } from '../../core/hooks.ts'
import { db, ws }   from '../../core/resource.ts'
import { declaredFor, gradePosture, gradeReplication, gradeCopies, gradeRuntimeContainers, gradeRuntimeUnits, gradeIngressNames, lastKnownControls, postureChanges, postureRank, POSTURE_INTERVAL_MS } from '../../domain/host/posture.ts'
import type { Control, CopyReading, PostureReadings } from '../../domain/host/posture.ts'
import { cronGapMs } from '../../domain/host/host-machine.ts'
import { LONG_RUNNING_KINDS } from '../../domain/host/runtime.ts'
import { ingressStateOf } from '../../domain/release/runtime.ts'
import { notifyPeople, workspaceMembers } from '../../domain/notification/notify.ts'
import { checkComponents, statusOf } from '../../core/dependencies.ts'
import { keyScope } from '../../domain/api-key/scopes.ts'
import { hostReplicaDestination } from '../../jobs/replicate-sync.job.ts'
import { OUTPOST_VERSION } from '../../providers/compute/enrollment.ts'

// ─── The outpost's wire contract ───────────────────────────────────────────
// `inspector.posture()` in packages/outpost, snake_case and relayed as-is.

interface ReportData {
  server_id?: string
  at?:        string
  readings?:  PostureReadings
}

const sys = (): any => $.db.asSystem()

/**
 * Grade one report and keep it.
 *
 * The expected set is read from the rows at the moment the report lands —
 * the apps placed on the machine NOW, the key it was given NOW — so a
 * placement made since the last report is not a stranger on the next.
 */
/** How far back a control's last known grade is looked for. */
const PRIOR_REPORTS = 50

async function ingest(server: any, data: ReportData) {
  const readings = data.readings && typeof data.readings === 'object' ? data.readings : null
  // Before the rows are read, because it is the one step that waits on a network.
  const components = readings ? await checkComponents($.app, readings.versions) : null

  const apps = await sys().app.findMany({
    where:  { appServers: { some: { serverId: server.id } } },
    select: { kind: true, port: true, hasExposedPort: true },
  })
  const key = server.sshKeyId
    // Scoped to the machine's own workspace: `sshKeyId` is a caller-written
    // reference, and a key from another workspace must not be graded here (`FJS-3845`).
    ? await sys().secret.findFirst({ where: { id: server.sshKeyId, workspaceId: server.workspaceId } })
    : null
  const declared = declaredFor({ sshPort: server.sshPort, apps, sshKeyData: key?.data ?? null,
    expectedOutpostVersion: OUTPOST_VERSION, outpostVersion: server.outpostVersion })

  const now      = Date.now()
  const at       = typeof data.at === 'string' && Number.isFinite(Date.parse(data.at)) ? data.at : new Date(now).toISOString()
  const controls = gradePosture(readings, declared, { at, now, components })
  const failing  = controls.filter(c => c.ok === false).length
  const unknown  = controls.filter(c => c.ok === 'unknown').length

  // Recent reports, not just the last: a move is graded against the last
  // KNOWN true/false per control, so an unknown report in between hides nothing.
  const recent = await sys().serverPosture.findMany({
    where: { serverId: server.id }, orderBy: { at: 'desc' }, limit: PRIOR_REPORTS,
  })
  const row = await sys().serverPosture.create({ data: {
    serverId: server.id, at, readings: readings ?? {}, controls, failing, unknown,
  } })

  // The history that answers *when did this stop holding*. Unknown on either
  // side is not a move: a box whose sshd -T failed once did not get fixed.
  const { failed, restored } = postureChanges(recent.length ? lastKnownControls(recent.map((r: any) => r.controls as Control[])) : null, controls)
  for (const c of failed)
    await sys().serverEvent.create({ data: { serverId: server.id, kind: 'postureFailed',
      message: `${c.id}: ${c.message}`, metadata: { control: c.id, severity: c.severity, posture_id: row.id } } })
  for (const c of restored)
    await sys().serverEvent.create({ data: { serverId: server.id, kind: 'postureRestored',
      message: `${c.id}: ${c.message}`, metadata: { control: c.id, posture_id: row.id } } })

  // Into the metric store so an AlertRule covers a threshold unchanged.
  const metrics = ($.app as { metrics?: { record: Function } }).metrics
  if (metrics) await metrics.record('server.posture.failing', failing, {
    type: 'gauge', unit: 'count', labels: { serverId: server.id }, at: Date.parse(at),
  })

  if (failed.length)
    await notifyPeople($.app, 'PostureFailed', await workspaceMembers($.app, server.workspaceId), {
      serverId:   server.id,
      serverName: server.name,
      failed:     failed.map(c => `${c.id}: ${c.message}`),
    }, server.workspaceId)

  // A signal naming the machine, not a row to merge: the server page re-reads
  // `latest` on it.
  $.dispatch = { serverId: server.id }
  return { id: row.id, at, failing, unknown, failed: failed.map(c => c.id), restored: restored.map(c => c.id) }
}

/**
 * A stored report as a screen reads it. Staleness is graded HERE, on read:
 * a report stops being true by sitting in the table, and a box whose Outpost
 * died would otherwise keep its last clean answer forever.
 */
export async function postureView(server: any, row: any, { readings = false } = {}) {
  const host    = !!await hostReplicaDestination(sys(), server)
  const now     = Date.now()
  // The heartbeat's readings, graded here rather than in the six-hourly report,
  // so they turn red inside one beat and age into unknown on their own clock.
  const beat    = [
    gradeReplication(server.replication, await replicatingOn(server.id), now, host),
    gradeRuntimeContainers(server.runtime, await placedOn(server.id), now),
    gradeRuntimeUnits(server.runtime, now),
    gradeIngressNames(await servedIngressNames(server.id)),
    gradeCopies(await copiesOn(server.id), now),
  ]
  if (!row) return {
    serverId: server.id, serverName: server.name, status: server.status,
    reported: false, stale: false, at: null, controls: beat,
    failing: beat.filter(c => c.ok === false).length,
    unknown: beat.filter(c => c.ok === 'unknown').length, rank: 5_000 + postureRank(beat),
  }
  const stale    = now - Date.parse(row.at) > 2 * POSTURE_INTERVAL_MS
  const controls = [...(row.controls as Control[]).map(c => stale
    ? { ...c, ok: 'unknown' as const, message: `Stale — last said: ${c.message}` }
    : c), ...beat]
  return {
    serverId: server.id, serverName: server.name, status: server.status,
    reported: true, stale, at: row.at, controls,
    failing:  controls.filter(c => c.ok === false).length,
    unknown:  controls.filter(c => c.ok === 'unknown').length,
    rank:     postureRank(controls) + (stale ? 5_000 : 0),
    ...(readings ? { readings: row.readings } : {}),
  }
}

/** The apps placed on a machine that name a replica — what `backup.replica-lag` expects to hear of. */
async function replicatingOn(serverId: string): Promise<{ id: string; slug: string }[]> {
  const placed = await sys().appServer.findMany({ where: { serverId }, select: { appId: true } }) as { appId: string }[]
  if (!placed.length) return []
  return sys().app.findMany({
    where:  { id: { in: [...new Set(placed.map(p => p.appId))] }, replicaDestinationId: { not: null } },
    select: { id: true, slug: true }, orderBy: { slug: 'asc' },
  })
}

/** The read-only copies a machine serves, each with the age its schedule allows — what `backup.copy-age` grades. */
async function copiesOn(serverId: string): Promise<CopyReading[]> {
  const rows = await sys().appCopy.findMany({ where: { serverId } }) as
    { appId: string; cron: string; refreshedAt: string | null; status: string | null; error: string | null; createdAt: string }[]
  if (!rows.length) return []
  const apps = await sys().app.findMany({
    where: { id: { in: rows.map(r => r.appId) } }, select: { id: true, slug: true }, orderBy: { slug: 'asc' },
  }) as { id: string; slug: string }[]
  return apps.map(a => {
    const r = rows.find(r => r.appId === a.id)!
    return { name: a.slug, maxAgeMs: 2 * cronGapMs(r.cron), refreshedAt: r.refreshedAt, status: r.status, error: r.error, createdAt: r.createdAt }
  })
}

/** The apps live on a machine (a placement a deploy finished) that `runtime.containers` expects a container for. */
async function placedOn(serverId: string): Promise<{ id: string; slug: string }[]> {
  const placed = await sys().appServer.findMany({ where: { serverId, status: 'running' }, select: { appId: true } }) as { appId: string }[]
  if (!placed.length) return []
  return sys().app.findMany({
    where:  { id: { in: [...new Set(placed.map(p => p.appId))] }, kind: { in: LONG_RUNNING_KINDS } },
    select: { id: true, slug: true }, orderBy: { slug: 'asc' },
  })
}

/** The ingress names the running Apps on a machine are served at, by the read the App page's state uses. */
async function servedIngressNames(serverId: string): Promise<string[]> {
  const placed = await sys().appServer.findMany({ where: { serverId, status: 'running' }, select: { appId: true } }) as { appId: string }[]
  const states = await Promise.all([...new Set(placed.map(p => p.appId))].map(id => ingressStateOf($.db, id)))
  return states.filter(s => s.state === 'served').map(s => s.name as string)
}

async function scopedServer(id: string) {
  const server = await db().server.findFirst({ where: { id } })
  if (!server) throw new NotFound(`Server '${id}' not found`)
  return server
}

export default createService({
  name:    'serverPostures',
  scope:   keyScope('serverPostures'),
  model:   'ServerPosture',
  channel: workspaceChannel,

  // No CRUD: a report is what a machine said, and editing one edits the record
  // rather than the box. `report` is the outpost's — no session, HMAC at the
  // transport, so it states gate 0 (`FJS-826`).
  // `check` is thirty process spawns on the machine, so not a viewer's button.
  // Basecamp's own box is `hub.hostPosture`, not a method here: a service named
  // for a tenant model is claim-guarded, and a system admin need not be a member
  // of the workspace the host row is in (`FJS-D1751`).
  methods: ['latest', 'fleet', { method: 'check', gate: LEVELS.USER }, { method: 'report', gate: 0 }],

  // ── report — POST /serverPostures  X-Service-Method: report ──────────────
  async report() {
    const data     = $.data as ReportData
    const serverId = data?.server_id
    if (!serverId) throw new BadRequest('A posture report names its server_id')

    // asSystem(): an outpost holds no session. `outpostScope` has already
    // matched the signature to this server_id.
    const server = await sys().server.findUnique({ where: { id: serverId } })
    if (!server) throw new NotFound(`Server '${serverId}' not found`)
    $.locals.workspaceId = server.workspaceId

    return ingest(server, data)
  },

  // ── check — POST /serverPostures/:serverId  X-Service-Method: check ──────
  async check() {
    const server = await scopedServer($.id as string)
    if (!('conduit' in $.app)) throw new BadRequest('Outbound delivery is not configured on this server — no conduit plugin')
    const target = `outpost:${server.id}`
    if (!await $.app.conduit.resolve(target))
      throw new BadRequest(`No outpost is registered for '${server.name}'. An outpost registers itself on its first heartbeat.`)

    const res = await $.app.conduit.send({ target, method: 'POST', path: '/posture', body: {} })
    if (res.error) throw new BadRequest(`The outpost on '${server.name}' did not answer (${res.error.kind})`)

    await ingest(server, res.data as ReportData)
    return await postureView(server, await sys().serverPosture.findFirst({ where: { serverId: server.id }, orderBy: { at: 'desc' } }), { readings: true })
  },

  // ── latest — POST /serverPostures/:serverId  X-Service-Method: latest ────
  async latest() {
    $.dispatch = false   // read-shaped
    const server = await scopedServer($.id as string)
    const row    = await db().serverPosture.findFirst({ where: { serverId: server.id }, orderBy: { at: 'desc' } })
    return await postureView(server, row, { readings: true })
  },

  // ── fleet — POST /serverPostures  X-Service-Method: fleet ────────────────
  async fleet() {
    $.dispatch = false   // read-shaped
    const servers = await db().server.findMany({ where: { workspaceId: ws() }, limit: 500 })
    const rows = []
    for (const server of servers)
      rows.push(await postureView(server, await db().serverPosture.findFirst({
        where: { serverId: server.id }, orderBy: { at: 'desc' },
      })))
    rows.sort((a, b) => b.rank - a.rank || a.serverName.localeCompare(b.serverName))

    // The code half of *am I exposed*: a dependency whose installed version an
    // advisory names, across every project in the workspace.
    const deps = await db().dependency.findMany({ include: { uses: true } })
    const vulnerable = deps.filter((d: any) => statusOf({
      installed:  [...new Set(d.uses.map((u: any) => u.installed).filter(Boolean))] as string[],
      latest:     d.latest, deprecated: d.deprecation,
      advisories: d.advisories ?? {}, checkedAt: d.checkedAt,
    }).status === 'vulnerable').length

    return { servers: rows, dependencies: { vulnerable } }
  },

  hooks: {
    before: {
      all:   [sessionScope({ except: ['report'] })],
    },
  },
})
