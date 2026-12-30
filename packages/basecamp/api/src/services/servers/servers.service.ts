// src/services/servers/servers.service.ts
// Server fleet — provisioned and imported machines.
//
// CRUD — mounted at /servers, NOT /api/servers. Junction mounts a service at
// /{name}; the /api prefix in the old header was aspirational and every path
// below it 404'd.
//   GET    /servers        → find
//   GET    /servers/:id    → get
//   POST   /servers        → create
//   PATCH  /servers/:id    → patch
//   DELETE /servers/:id    → remove
//
// Custom methods dispatch on the X-Service-Method HEADER, not a sub-path
// (DECISIONS.md). `POST /servers/:id/drain` is a 404; the call is
// `POST /servers/:id` with `X-Service-Method: drain`.
//   events · patchRun · drain · undrain · sync · setBackups · adopt · retireApp
//   heartbeat — the outpost's, HMAC at the transport, exempted from sessionScope
//
// The wire contract is the SCHEMA's field names, because autoValidate strips
// anything else: `ipAddress`, not `ip_address`. A snake_case key does not
// error — it silently vanishes and the column comes back null.
//
// ─── Data access ─────────────────────────────────────────────────────────
// Every read and write goes through the Litestone client. There is no raw SQL
// in this file, and adding some would reintroduce the drift that made the
// previous version unrunnable: it queried snake_case columns (`workspace_id`,
// `created_at`) and epoch-ms timestamps, neither of which the schema emits.
//
// The scoped helpers — getScoped / findScoped / narrowPatch, changesNothing — come from
// core/resource.ts and are shared with the other six workspace-scoped services.
// This file used to carry its own copies of all of them, which meant the
// workspace clause was written out by hand here and could have been omitted in
// one method without any other service disagreeing. Add to the shared module,
// not beside it.
//
// `asSystem()` appears exactly once, in heartbeat, and is commented there.
//
// JSON columns (`plan`, `health`, `labels`, `dockerState`, `actualSpecs`,
// `metadata`) are `Json` in the schema, so the client hands back objects.
// The old parseServer()/parseEvent() JSON.parse helpers are gone — parsing an
// already-parsed object is how you get "[object Object]" in a column.

import { createService, NotFound, BadRequest, BadGateway, Conflict, Forbidden, seriesKey, isStale, parseWhere, $ } from '@frontierjs/junction'
import { normalizeOrderBy, type SortParam } from '@frontierjs/toolbelt/query'
import { LEVELS }                from '@frontierjs/litestone'
import { sessionScope, internalOnly, workspaceChannel, getPagination, WORKSPACE_QUERY } from '../../core/hooks.ts'
import { db, ws, actor, findScoped, getScoped, deriveSlug, narrowPatch, changesNothing, slugify } from '../../core/resource.ts'
import { HUB_SIGNING_REF }       from '../../core/credentials.ts'
import { recordHealth, SERVER_SERIES, SERVER_READINGS } from '../../domain/host/server-metrics.ts'
import { connectorFor, targetFor, computeProviders, markFor, fleetMark, priceIn, sizeRegions, backupCost, keepsPolicy } from '../../providers/compute/index.ts'
import type { AccountSend, ComputeConnector, MachineBackups } from '../../providers/compute/index.ts'
import { sendVia, mayReachOutpost } from '../../providers/compute/accounts.ts'
import { DEPLOY_TIMEOUT_MS }     from '../../providers/executor.ts'
import { mintEnrollToken, cloudInit, outpostUnpublished, OUTPOST_PORT } from '../../providers/compute/enrollment.ts'
import { issueEnrollmentFor, refusePlaceholderKey, useHost, findHost, hostServer } from '../../domain/host/host-machine.ts'
import serverPatchJob from '../../jobs/server-patch.job.ts'
import { LONG_RUNNING_KINDS, runtimeEdges, stampRestarts } from '../../domain/host/runtime.ts'
import type { RuntimeEdge, RuntimeReading } from '../../domain/host/runtime.ts'
import { env, localMachineRefusal } from '../../core/env.ts'
import { listSshHosts, probeSshHost } from '../../domain/local/local-ssh.ts'
import { outbound, outpostFor } from '../../providers/outpost.ts'
import { removeOnMachine }       from '../../domain/backup/backup-archives.ts'
import { asPublicKey }           from '../apps/apps.service.ts'

import type { TargetDescriptor } from '@frontierjs/conduit'
import type { BackupPolicy, ProviderKind, ServerEventKind } from '#db/schema.d.ts'
import { keyScope } from '../../domain/api-key/scopes.ts'
import { resolveServer } from '../../domain/notification/owed.ts'
import { syncReplicasOn } from '../../jobs/replicate-sync.job.ts'

// A Server names its cloud account (`providerSecretId`) and its key (`sshKeyId`) by
// Secret id, and sync, destroy and the posture read spend that id asSystem —
// so an id copied from another workspace had Basecamp call that workspace's
// cloud with its token, or grade against its key (`FJS-3845`). `providerSecretId` is
// `@system` now, written by `provision` from an account it just read in the
// caller's workspace; `sshKeyId` is still the caller's, so this refuses a
// REFERENCE the caller supplied that does not resolve in its own workspace.
// The gate is still the schema's, and the read runs at the caller's standing.
const SECRET_REFS = ['sshKeyId'] as const

async function refuseForeignSecrets(data: Record<string, unknown>): Promise<void> {
  for (const field of SECRET_REFS) {
    if (data[field] == null) continue
    const found = await db().secret.findFirst({
      where: { id: String(data[field]), workspaceId: ws() }, select: { id: true },
    })
    if (!found) throw new BadRequest(`${field} names no secret in this workspace`)
  }
}

// The use-site half: a row written before the check above, or by any path that
// skips it, still may not spend a Secret outside the Server's own workspace.
async function refuseForeignAccount(server: Record<string, unknown>, field: 'providerSecretId' | 'sshKeyId' = 'providerSecretId'): Promise<void> {
  if (server[field] == null) return
  const found = await ($.db.asSystem() as any).secret.findFirst({
    where: { id: String(server[field]), workspaceId: server.workspaceId }, select: { id: true },
  })
  if (!found) throw new BadRequest(`This machine's ${field} names a secret outside its workspace`)
}

// A machine destroyed or removed keeps nothing that lets it act: its enrolled
// key is what `outpostCredential` verifies a signature with and its cert is
// what the outbound target pins, so either one left behind is a box that is
// gone on screen and still answered as `outpost:<id>` (`FJS-3891`).
async function retireOutpost(id: string, { keys = true } = {}): Promise<void> {
  if (keys)
    await ($.db.asSystem() as any).server.update({ where: { id }, data: { outpostPublicKey: null, outpostCert: null } })
  const conduit = $.app.conduit
  if (!conduit) return
  const target = `outpost:${id}`
  if (await conduit.resolve(target).catch(() => null)) await conduit.deregister(target)
}

// ─── Types ───────────────────────────────────────────────────────────────

export interface HeartbeatData {
  outpost_version: string
  health:        Record<string, unknown>
  specs?:        Record<string, unknown>
  docker?:       Record<string, unknown>
  outpost_url?:    string
  replication?:  { apps?: { app_id: string; status: string | null; last_sync_at: string | null; databases: number }[]; error?: string }
  /** The public half of each App's deploy key the machine holds (`FJS-D1555`). */
  deploy_keys?:  { app_id: string; public_key: string }[]
  /** The containers, units and boot id, read every beat (`domain/host/runtime.ts`). */
  runtime?:      RuntimeReading
}

/** The runtime edges a beat owes, its containers named by App slug and kept
 *  only for an App that holds one up. Read only when a container moved, so a
 *  quiet beat costs no query. */
async function runtimeEdgesFor(sys: any, serverId: string, before: RuntimeReading | null, after: RuntimeReading | undefined): Promise<RuntimeEdge[]> {
  const edges = runtimeEdges(before, after)
  if (!edges.some(e => e.kind.startsWith('container'))) return edges
  const ids  = [...new Set((after?.containers ?? []).map(c => c.app_id).filter(Boolean))] as string[]
  const apps = await sys.app.findMany({ where: { id: { in: ids }, kind: { in: LONG_RUNNING_KINDS } }, select: { id: true, slug: true } }) as { id: string; slug: string }[]
  const slug = new Map(apps.map(a => [a.id, a.slug]))
  return runtimeEdges(before, after, appId => (appId ? slug.get(appId) : undefined))
    .filter(e => !e.kind.startsWith('container') || slug.has(e.metadata.app_id as string))
}

/**
 * The deploy keys a heartbeat reports, onto `App.deployPublicKey`. Only an App
 * placed on THIS server: the machine is trusted to name its own keys and no
 * other App's, or one enrolled machine could put its key on every App's screen
 * and be added at forges it was never meant to clone from.
 */
async function recordDeployKeys(sys: any, serverId: string, reported: unknown): Promise<void> {
  if (!Array.isArray(reported) || !reported.length) return
  const placed = new Set((await sys.appServer.findMany({ where: { serverId }, select: { appId: true } }))
    .map((p: { appId: string }) => p.appId))
  for (const entry of reported as Record<string, unknown>[]) {
    const appId = entry?.app_id
    const key   = asPublicKey(entry?.public_key)
    if (typeof appId !== 'string' || !placed.has(appId) || !key) continue
    const app = await sys.app.findUnique({ where: { id: appId }, select: { id: true, deployPublicKey: true } })
    if (!app || app.deployPublicKey === key) continue
    await sys.app.update({ where: { id: appId }, data: { deployPublicKey: key }, system: ['deployPublicKey'] })
  }
}

// What a provider's own word for a state means here, as a NAMED MOVE rather
// than a target value. The move is what `@@transitions` declares, so the
// from-list that decides whether the report may be acted on lives in the
// schema with every other one — this table only translates vocabulary.
//
// Two provider words share a move on purpose: `starting` and `rebuilding` are
// both `provisioning` here, and `stopping` lands on `stopped` because a machine
// on its way down is not one basecamp should route work to.
const PROVIDER_MOVES: Record<string, string> = {
  running:    'reportRunning',
  off:        'reportStopped',
  stopping:   'reportStopped',
  rebuilding: 'reportRebuilding',
  starting:   'reportRebuilding',
  deleting:   'reportDestroyed',
}

// Where each of those moves lands. Only for the sentence in the event and for
// the already-there check — the write reads the target out of the schema.
const PROVIDER_TARGET: Record<string, string> = {
  reportRunning:    'online',
  reportStopped:    'stopped',
  reportRebuilding: 'provisioning',
  reportDestroyed:  'destroyed',
}

// ─── Factory ─────────────────────────────────────────────────────────────

async function recordEvent(
  serverId: string,
  kind:     ServerEventKind,
  message:  string,
  metadata: Record<string, unknown> = {}
) {
  await db().serverEvent.create({ data: { serverId, kind, message, metadata } })
}

/**
 * The vendor's word on a machine's own backups, onto `Server.backupReading`.
 * A refused read — DO's `image:read` missing from a scoped token — keeps the
 * last reading: writing *off* over it would show a box with seven backups as
 * having none. Null from the vendor is the machine gone, which the status
 * read beside this already answers, so nothing is written for it.
 * `cost` is priced here, where the connector's share is known, so the Server
 * screen reads it without a vendor call.
 */
async function readBackups(
  serverId:   string,
  connector:  ComputeConnector,
  send:       AccountSend,
  providerSecretId: string,
  targetId:   string,
  plan:       Record<string, unknown> | null,
) {
  let reading: MachineBackups | null
  try {
    reading = await connector.backups(send, providerSecretId)
  } catch (err) {
    $.app.logger.error('conduit: backup read failed', { target: targetId, serverId, error: String(err) })
    await recordEvent(serverId, 'backupsReadFailed',
      `Could not read this machine's backups from ${connector.label}: ${reasonOf(err)}`,
      { target: targetId, error: String(err) })
    return
  }
  if (!reading) return
  await storeReading(serverId, connector, plan, reading)
  return reading
}

async function storeReading(
  serverId:  string,
  connector: ComputeConnector,
  plan:      Record<string, unknown> | null,
  reading:   MachineBackups,
) {
  await db().asSystem().server.update({
    where: { id: serverId },
    data:  { backupReading: {
      ...reading,
      cost:   reading.enabled && reading.plan ? backupCost(connector, reading.plan, plan) : null,
      readAt: new Date().toISOString(),
    } },
  })
}

/**
 * Off deletes every backup the vendor has taken, so it is a destructive move
 * (`docs/vision.md` constraint 5): the caller sends back the count it was
 * shown and, when that is not none, the machine's name. The count is checked
 * against a read made now, because a backup taken since the screen's last
 * Sync is one nobody agreed to delete; that read is stored, so the screen
 * shows the number to confirm again.
 */
async function confirmOff(
  server:    { id: string, name: string, plan: Record<string, unknown> | null, providerServerId: unknown },
  connector: ComputeConnector,
  send:      AccountSend,
  deletes:   unknown,
  confirm:   unknown,
): Promise<number> {
  if (!Number.isInteger(deletes) || (deletes as number) < 0)
    throw new BadRequest(`Turning backups off says how many taken backups ${connector.label} deletes with them`)
  if ((deletes as number) > 0 && confirm !== server.name)
    throw new BadRequest(
      `Type the machine's name to turn its backups off — '${server.name}'. `
      + `${connector.label} deletes the backups it has taken, and that cannot be undone.`)

  let reading: MachineBackups | null
  try {
    reading = await connector.backups(send, String(server.providerServerId))
  } catch (err) {
    throw new BadGateway(reasonOf(err))
  }
  if (!reading) throw new NotFound(`${connector.label} no longer has this machine`)
  await storeReading(server.id, connector, server.plan, reading)
  if (reading.taken.length !== deletes)
    throw new Conflict(
      `${connector.label} now holds ${backupCount(reading.taken.length)} of ${server.name}, not ${deletes}; `
      + 'confirm again with the new count')
  return reading.taken.length
}

const backupCount = (n: number) => `${n} backup${n === 1 ? '' : 's'}`

/**
 * Put a managed policy back where the vendor's reading disagrees (`FJS-D1862`),
 * once per sync: a push the vendor refuses is recorded and left for the next
 * sync, not retried here. A reading with a backup action still running is the
 * vendor partway through a change, the person's or this one's, and not drift.
 */
async function restoreBackups(
  serverId:   string,
  connector:  ComputeConnector,
  send:       AccountSend,
  providerSecretId: string,
  targetId:   string,
  plan:       Record<string, unknown> | null,
  policy:     BackupPolicy,
  reading:    MachineBackups,
) {
  if (reading.pending || keepsPolicy(reading, policy)) return
  const found  = { enabled: reading.enabled, plan: reading.plan, hour: reading.hour, weekday: reading.weekday }
  const said   = describeReading(reading, connector.label)
  const wanted = describePolicy(policy, connector.label)

  try {
    if (!await connector.setBackups(send, providerSecretId, policy)) return
  } catch (err) {
    $.app.logger.error('conduit: backup restore failed', { target: targetId, serverId, error: String(err) })
    await recordEvent(serverId, 'backupsRestoreFailed',
      `${connector.label} has machine backups ${said}; could not put back ${wanted}: ${reasonOf(err)}`,
      { target: targetId, found, policy, error: String(err) })
    return
  }
  await recordEvent(serverId, 'backupsRestored',
    `${connector.label} had machine backups ${said}; put back ${wanted}`, { found, policy })
  await readBackups(serverId, connector, send, providerSecretId, targetId, plan)
}

/**
 * Make a new machine keep the backups it was bought with. Hetzner enables them
 * only on a server that exists; at DigitalOcean the create sent them, so this
 * reads, agrees and sends nothing. A refusal leaves the provision standing:
 * the policy is stored, so the next sync pushes it again.
 *
 * Stored before any vendor holds it, the reverse of `setBackups`, because the
 * machine does not exist when `provision` writes the row. `unheldBackups`
 * refused there what no vendor keeps, so what is left to fail is the push.
 */
async function startBackups(
  serverId:   string,
  connector:  ComputeConnector,
  send:       AccountSend,
  providerSecretId: string,
  targetId:   string,
  plan:       Record<string, unknown> | null,
  policy:     BackupPolicy,
) {
  const wanted = describePolicy(policy, connector.label)
  try {
    if (!await connector.setBackups(send, providerSecretId, policy)) return
  } catch (err) {
    $.app.logger.error('conduit: backup start failed', { target: targetId, serverId, error: String(err) })
    await recordEvent(serverId, 'backupsRestoreFailed',
      `${connector.label} did not start machine backups ${wanted} on the new machine; the next sync asks again: ${reasonOf(err)}`,
      { target: targetId, policy, at: 'create', error: String(err) })
    return
  }
  await recordEvent(serverId, 'backupsSet', `Machine backups set ${wanted} on the new machine`, { policy, at: 'create' })
  await readBackups(serverId, connector, send, providerSecretId, targetId, plan)
}

/** A vendor refusal as the trail's sentence ends it. The connector's message
 *  carries the scope a 403 lacked, the one thing a person can act on, so it
 *  is kept whole rather than summarized. */
const reasonOf = (err: unknown) => err instanceof Error ? err.message : String(err)

/** A policy as the trail says it: `daily at 20:00 UTC`, `weekly, SUN at 16:00 UTC`. */
function describePolicy(policy: BackupPolicy, label: string): string {
  const hour = policy.hour == null ? `, at a window ${label} picks` : ` at ${String(policy.hour).padStart(2, '0')}:00 UTC`
  return policy.plan === 'weekly' ? `weekly, ${policy.weekday}${hour}` : `daily${hour}`
}

/** What the vendor keeps, as the trail says it: `off`, `on a custom_daily plan`. */
function describeReading(reading: MachineBackups, label: string): string {
  if (!reading.enabled) return 'off'
  if (reading.plan !== 'daily' && reading.plan !== 'weekly') return `on a ${reading.plan ?? 'unnamed'} plan`
  return describePolicy({ plan: reading.plan, hour: reading.hour, weekday: reading.weekday } as BackupPolicy, label)
}

/** An Outpost-written Caddy route is `fjs-<appId>`, with `-redirects` or `-path-<n>` for the ones beside it. */
const OUTPOST_ROUTE = /^fjs-(.+?)(-redirects|-path-\d+)?$/
const appOfRoute    = (routeId: string | null) => OUTPOST_ROUTE.exec(routeId ?? '')?.[1] ?? null

/** A name an Outpost will take as a directory and a container label. Anything else never leaves this app. */
const APP_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,62}$/

type MachineArchive = { app_id: string, name: string, bytes: number, at: string }

/** Each archive file name an AppBackup row of these Apps names, to its row --
 *  a machine path, or the object key an uploaded copy took the same name to. */
async function archiveRows(appIds: string[]): Promise<Map<string, string>> {
  if (!appIds.length) return new Map()
  const rows = await db().asSystem().appBackup.findMany({
    where: { appId: { in: appIds }, location: { not: null } }, select: { id: true, location: true },
  }) as { id: string, location: string }[]
  return new Map(rows.map(r => [r.location.split('/').pop()!, r.id]))
}

type LiveIngress = {
  caddy: boolean, said?: string, listen: string[]
  routes: { id: string | null, hosts: string[], to: Record<string, unknown>[] }[]
  servers: { name: string, listen: string[], routes: number }[]
  config?: Record<string, unknown> | null
}

/** The machine's Caddy, read live. The one reader, so `ingress` and `release` cannot disagree on what is routed. */
async function readIngress(target: string, serverName: string): Promise<LiveIngress> {
  const res = await outbound($.app).send<LiveIngress>({ target, method: 'POST', path: '/ingress', body: {} })
  if (res.error)
    throw new BadRequest(`The outpost on '${serverName}' did not answer (${res.error.kind}): ${res.error.message}`)
  return res.data!
}

/**
 * Make a named move, then record it — the shape drain/undrain share.
 *
 * The from-list and the level both live in `@@transitions(status, …)` on
 * `model Server`, so this function decides neither. What it used to do was
 * read the row, compare the status against a list written here, and write in
 * a second statement — three properties hand-rolled, and the last one wrong:
 * two concurrent drains both read `online`, both passed and both wrote.
 * `transition()` narrows the UPDATE's own WHERE to the from-state, so the
 * loser gets a retryable `TransitionConflictError` instead of nothing.
 *
 * `getScoped` still leads, and it is not a duplicate of the from-check: it is
 * the ownership check. Without it a caller naming a server in another
 * workspace would get a transition error rather than a 404 — a state oracle
 * over a row they may not read.
 */
async function transition(opts: { name: string; kind: ServerEventKind; message: string }) {
  const id = $.id as string
  await getScoped('server', 'Server')   // 404s outside the caller's workspace

  const moved = await db().server.transition(id, opts.name)
  await recordEvent(id, opts.kind, opts.message, { requested_by: actor() })

  return moved
}

export default createService({
  name:  'servers',
  scope: keyScope('servers'),
  model: 'Server',   // ← schema-derived validation; see note at the bottom
  paginate: { default: 20, max: 500 },
  // Announced by the service DEFINITION, not by an after hook: `callService`
  // is junction's one announcement point and it excludes `find`/`get` by name,
  // where an `after: { all: [...] }` hook broadcast every read to every browser
  // in the workspace (FJS-031). Declaring both is refused at construction.
  channel: workspaceChannel,
  // ?workspace_id= is not a filter — see core/hooks.ts. Nor is ?search=,
  // the list's name box: no column is called that, and it is not the
  // full-text `$search` directive either, which needs @@fts (FJS-1284).
  reservedQuery: [...WORKSPACE_QUERY, 'search'],

  // Declared because `heartbeat` has to be, and a `methods:` list is the
  // whole surface or it is a narrowing — so every verb this service answers
  // is named here. `gate: 0` on the heartbeat is the outpost: it holds no
  // session and authenticates by HMAC at the transport, so the read-gate
  // floor a custom method otherwise takes would refuse the one caller it is
  // for (`FJS-826`). The signature is what guards it, and it is checked
  // before this service is reached.
  methods: [
    // `update` and `restore` are the BASE's, written nowhere in this file — a
    // `methods:` list is the whole surface, so leaving them out silently
    // stopped answering them. `app.snapshot.md` is what caught it.
    'find', 'get', 'create', 'update', 'patch', 'remove', 'restore',
    'events', 'feed', 'logEvent', 'metrics',
    // What the machine's Caddy routes, read live — never stored, because a
    // copy here is a second answer to a question Caddy already holds.
    { method: 'ingress', read: true },
    // Stops an old App's container on the machine; the weight of `adopt`.
    { method: 'retireApp', input: 'ServerRetireApp', gate: LEVELS.ADMINISTRATOR },
    // The archives on the machine's disk, and one deleted that no AppBackup
    // row names: an App gone with a reinstalled hub left its files behind.
    { method: 'archives', read: true, gate: LEVELS.ADMINISTRATOR },
    { method: 'discardArchive', input: 'ServerDiscardArchive', gate: LEVELS.ADMINISTRATOR },
    'drain', 'undrain',
    // The one door to a reboot (`FJS-D2498`): drain's level, because it drains.
    { method: 'patchRun', gate: LEVELS.ADMINISTRATOR },
    // `sync`, `catalog` and `reconcile` act on a machine or SPEND the
    // workspace's vendor token before any write, and a rate limit is per
    // token, so a viewer refreshing a picker is somebody else's failed
    // deploy. No model's gate reaches them, so the level is stated here.
    { method: 'sync', gate: LEVELS.USER },
    // A vendor write that bills, at the weight of buying a machine.
    { method: 'setBackups', input: 'ServerSetBackups', gate: LEVELS.ADMINISTRATOR },
    // Points a row at a machine that bills, and writes the columns `sync` and
    // `destroy` spend as the application: the weight of `provision`.
    { method: 'adopt', input: 'ServerAdopt', gate: LEVELS.ADMINISTRATOR },
    { method: 'catalog', gate: LEVELS.USER },
    // `providers` reads rows this app owns and discloses account names, which
    // is the model's own read gate, never a token.
    'providers',
    // `provision` is a person spending money; `provisionStep` is the job it
    // dispatched, and is internalOnly.
    { method: 'provision', input: 'ServerProvision' },
    { method: 'provisionStep', input: 'ServerProvisionStep' },
    // `destroy` is a person, with a typed confirmation; `destroyStep` is the
    // job. `reconcile` reads a cloud and writes nothing.
    'destroy', 'destroyStep',
    { method: 'reconcile', gate: LEVELS.USER },
    // `issueEnrollment` hands out a credential that makes a machine a member
    // of this fleet, the same weight as buying or destroying one, which are
    // `@gate(5)` moves. It is not a move, so the level is declared here.
    { method: 'issueEnrollment', gate: LEVELS.ADMINISTRATOR },
    // The box is the installation's, and its row is what the hub grades.
    { method: 'useHost', gate: LEVELS.SYSADMIN },
    { method: 'host', read: true },
    // The operator's own ~/.ssh/config, on a Basecamp running on their
    // machine and nowhere else (`domain/local/local-ssh.ts`). Reads, so a keyed
    // retry runs them again rather than replaying a stale listing. At
    // ADMINISTRATOR, the weight of enrolling a machine: the listing is the
    // operator's own ssh config and the probe dials with their agent.
    { method: 'localSshHosts', read: true, gate: LEVELS.ADMINISTRATOR },
    { method: 'localSshProbe', read: true, gate: LEVELS.ADMINISTRATOR },
    { method: 'heartbeat', gate: 0 },
  ],

  // ── find ──────────────────────────────────────────────────────────
  async find() {
    const search = $.reserved.search as string | undefined

    const where: Record<string, unknown> = parseWhere($.query)
    if (search) where.name   = { contains: search }

    // `$orderBy` is honored rather than ignored: this list is sorted from the
    // URL, so the order has to survive a reload and a pasted link like every
    // other part of the query. autoSort has already run — it validates the
    // key against the schema and answers a 400 naming it — but it leaves the
    // value RAW, so the parse is junction's own `normalizeOrderBy` rather
    // than a second reading of the same three spellings written here.
    //
    // findScoped merges workspaceId into the where-clause. Building it here
    // instead is the one place a filter set could ship without it.
    const sort = $.directives?.orderBy
    return findScoped('server', {
      where,
      ...getPagination(),
      ...(sort ? { orderBy: normalizeOrderBy(sort as SortParam) } : {}),
    })
  },

  // ── get ───────────────────────────────────────────────────────────
  async get() {
    return getScoped('server', 'Server')
  },

  // ── create ────────────────────────────────────────────────────────
  async create() {
    const data = $.data as Record<string, unknown>

    // $.data has already been through autoValidate(model, 'create'): unknown
    // keys are stripped and types are checked against the schema, so it is a
    // clean Server-shaped payload. Spreading it is the whole point of
    // `model: 'Server'` — every default this used to restate by hand
    // (status, role, providerKind, region, sshPort, sshUser, registerMethod,
    // plan, labels) is declared in schema.lite and applied by the client.
    //
    // Corollary: the wire contract is the SCHEMA's field names. `ipAddress`,
    // not `ip_address` — a snake_case key is silently stripped and the column
    // comes back null.
    await refuseForeignSecrets(data)
    const server = await db().server.create({ data })

    await recordEvent(server.id, 'created', 'Server registered', { created_by: actor() })
    return server
  },

  // ── patch ─────────────────────────────────────────────────────────
  async patch() {
    const id = $.id as string
    await getScoped('server', 'Server')   // 404s outside the caller's workspace

    // autoValidate(model, 'patch') has already stripped unknown keys and
    // checked types, so $.data is a partial Server. narrowPatch drops the
    // rest — a client must not move a server between workspaces, rewrite its
    // slug, or set status behind the drain/reboot transitions.
    const patch = narrowPatch($.data as Record<string, unknown>)

    if (changesNothing(patch)) return getScoped('server', 'Server')
    await refuseForeignSecrets(patch)

    // updatedAt is a schema trigger — setting it here would fight the DB.
    return db().server.update({ where: { id }, data: patch })
  },

  // ── remove ────────────────────────────────────────────────────────
  async remove() {
    const id     = $.id as string
    const server = await getScoped('server', 'Server')

    if (server.status === 'online')
      throw new BadRequest('Cannot remove an online server — drain it first')

    // remove() is the soft delete (schema has @@softDelete); delete() would
    // be the hard one. The row stays, stamped, and drops out of every read.
    //
    // The event is written FIRST, in the same transaction: a foreign key is a
    // read (`FJS-D576`), so once the server is stamped removed an event naming
    // it is refused as a parent the caller cannot see, and the removal answers
    // 422 after it has already happened.
    const removed = await db().$transaction(async (tx: any) => {
      await tx.serverEvent.create({
        data: { serverId: id, kind: 'removed', message: 'Server removed', metadata: { removed_by: actor() } },
      })
      await tx.server.update({ where: { id }, data: { outpostPublicKey: null, outpostCert: null }, system: ['outpostPublicKey', 'outpostCert'] })
      return tx.server.remove({ where: { id } })
    })
    await retireOutpost(id, { keys: false })
    return Array.isArray(removed) ? removed[0] : removed
  },

  // ── ingress — POST /servers/:id  X-Service-Method: ingress ────────
  // The machine's Caddy routes beside the rows that should explain them. A
  // route Outpost wrote is `fjs-<appId>` and is explained by that App's live
  // Domain rows; a hostname it routes that no row names is left over from
  // something done by hand or a Domain removed while the machine was away.
  // `fli-` routes are `fli deploy`'s and no row here describes them.
  async ingress() {
    const id     = $.id as string
    const server = await getScoped('server', 'Server') as { id: string, name: string }

    const target = await outpostFor($.app, id)
    if (!target) return { outpost: false, caddy: null, listen: [], servers: [], routes: [], config: null }

    const live = await readIngress(target, server.name)

    const appIds = [...new Set(live.routes.map(r => appOfRoute(r.id)).filter(Boolean))] as string[]
    const apps:    { id: string, name: string }[]        = appIds.length ? await db().app.findMany({ where: { id: { in: appIds } } }) : []
    const domains: { appId: string, hostname: string }[] = appIds.length ? await db().domain.findMany({ where: { appId: { in: appIds } } }) : []
    // A host an App answers only a prefix of is named by a path route, not by a Domain of its own.
    const held = appIds.length ? await db().domainRoute.findMany({ where: { appId: { in: appIds } }, include: { domain: true } }) : []
    for (const h of held as { appId: string, domain?: { hostname: string } }[])
      if (h.domain) domains.push({ appId: h.appId, hostname: h.domain.hostname })

    const routes = live.routes.map(r => {
      const owned = appOfRoute(r.id)
      if (!owned) return { ...r, owner: r.id?.startsWith('fli-') ? 'fli' : 'hand', app: null, stray: [] }
      const app   = apps.find(a => a.id === owned) ?? null
      const named = new Set(domains.filter(d => d.appId === owned).map(d => d.hostname.toLowerCase()))
      return {
        ...r, owner: 'outpost', appId: owned,
        app:   app ? { id: app.id, name: app.name } : null,
        stray: r.hosts.filter(h => !named.has(h.toLowerCase())),
      }
    })
    // An Outpost released before `config` sends none; the card says so.
    return { outpost: true, caddy: live.caddy, said: live.said ?? null, listen: live.listen, servers: live.servers, routes, config: live.config ?? null }
  },

  // ── retireApp — POST /servers/:id  X-Service-Method: retireApp ───────
  // The Routes card's "app gone" row: Caddy holds routes, and a container may
  // run, for an App id this database has no row for (a fresh reinstall, an App
  // removed while the machine was away). The Outpost refuses a new App on a
  // hostname such a route holds, and nothing else in the fleet can name it.
  // Refused for any id that is not exactly that: an App Basecamp knows is
  // stopped by `apps`, and an id Caddy does not route here is not this
  // machine's to touch. Both Outpost calls run, since the id may be a
  // container App or a static one, and each is a no-op for the half it lacks.
  async retireApp() {
    const id     = $.id as string
    const server = await getScoped('server', 'Server') as { id: string, name: string }
    const appId  = String((($.data ?? {}) as Record<string, unknown>).appId ?? '')
    if (!APP_ID.test(appId)) throw new BadRequest(`'${appId}' is not an App id`)

    const target = await outpostFor($.app, id)
    if (!target) throw new BadRequest(`'${server.name}' has no outpost to release a route through`)

    const live = await readIngress(target, server.name)
    if (!live.routes.some(r => appOfRoute(r.id) === appId))
      throw new BadRequest(`'${server.name}' routes nothing for App ${appId}`)
    if (await db().app.findFirst({ where: { id: appId } }))
      throw new BadRequest(`App ${appId} is one Basecamp knows; stop it from the App`)

    // Stop first: it takes the container and every route for the id. The
    // static retire then takes what a static App held on disk.
    for (const path of ['/stop', '/static/retire']) {
      const res = await outbound($.app).send({ target, method: 'POST', path, body: { app_id: appId } })
      if (res.error)
        throw new BadGateway(`The outpost on '${server.name}' did not retire ${appId} (${path}: ${res.error.kind}): ${res.error.message}`)
    }
    await recordEvent(id, 'appRetired', `Stopped App ${appId}, which Basecamp has no record of, and released its routes`,
      { app_id: appId, requested_by: actor() })
    return getScoped('server', 'Server', id)
  },

  // ── archives — POST /servers/:id  X-Service-Method: archives ──────
  /** Every archive `/backup` left on the machine, each with the App and the
   *  row that name it. `backupId` null is one only `discardArchive` reaches. */
  async archives() {
    const id     = $.id as string
    const server = await getScoped('server', 'Server') as { id: string, name: string }
    const target = await outpostFor($.app, id)
    if (!target) return { outpost: false, archives: [] }

    const res = await outbound($.app).send({ target, method: 'POST', path: '/backups', body: {} })
    if (res.error)
      throw new BadGateway(`The outpost on '${server.name}' did not list its archives (${res.error.kind}): ${res.error.message}`)
    const listed = ((res.data ?? {}) as { archives?: MachineArchive[] }).archives ?? []
    const appIds = [...new Set(listed.map(a => a.app_id))]
    const apps: { id: string, name: string }[] = appIds.length
      ? await db().app.findMany({ where: { id: { in: appIds } }, select: { id: true, name: true } }) : []
    const named = await archiveRows(appIds)
    return {
      outpost: true,
      archives: listed.map(a => ({
        name: a.name, appId: a.app_id, bytes: a.bytes, at: a.at,
        app: apps.find(x => x.id === a.app_id) ?? null,
        backupId: named.get(a.name) ?? null,
      })),
    }
  },

  // ── discardArchive — POST /servers/:id  X-Service-Method: discardArchive ──
  /** Delete one archive file no AppBackup row names (`FJS-D2012`). A named
   *  one goes by `appBackups.discard`, which deletes its bucket copy too and
   *  refuses an app's newest good archive. */
  async discardArchive() {
    const id     = $.id as string
    const server = await getScoped('server', 'Server') as { id: string, name: string }
    const data   = ($.data ?? {}) as Record<string, unknown>
    const name   = String(data.name ?? ''), appId = String(data.appId ?? '')
    // Which file it is, and that it is this App's, is the Outpost's rule.
    if (!APP_ID.test(appId)) throw new BadRequest(`'${appId}' is not an App id`)

    if ((await archiveRows([appId])).has(name))
      throw new Conflict(`${name} is an App backup Basecamp lists — discard it from the App's Backups`)
    // An App of another workspace is not this caller's to clean up after.
    if (await db().asSystem().app.findFirst({ where: { id: appId } }) && !await db().app.findFirst({ where: { id: appId } }))
      throw new NotFound(`No archive '${name}' on '${server.name}'`)

    const done = await removeOnMachine($.app, server, appId, name)
    if ('error' in done) throw new BadGateway(done.error)
    if (!done.removed) throw new NotFound(`No archive '${name}' on '${server.name}'`)

    await recordEvent(id, 'archiveDiscarded', `Deleted the archive ${name}, which no App backup named`,
      { name, app_id: appId, bytes: done.bytes, requested_by: actor() })
    return getScoped('server', 'Server', id)
  },

  // ── events — POST /servers/:id  X-Service-Method: events ──────────
  async events() {
    const id = $.id as string
    await getScoped('server', 'Server')   // ownership check

    const { limit, offset } = getPagination({ limit: 50 })
    const kind = $.query.kind as string | undefined

    return db().serverEvent.findMany({
      where:   { serverId: id, ...(kind ? { kind } : {}) },
      orderBy: { createdAt: 'desc' },
      limit, offset,
    })
  },

  // ── feed — POST /servers  X-Service-Method: feed ──────────────────
  // The whole fleet's event stream, in one request.
  //
  // `events` above is per-server, which is right for a server's own screen
  // and wrong for everything else: any screen wanting what the FLEET has been
  // doing had to make one request per server and merge them in the browser
  // (`FJS-104`). `/activity/` therefore covered the audit trail only — a
  // record of what PEOPLE did — while the mock's feed is mostly what the
  // machines did.
  //
  // `ServerEvent` has no `workspaceId` of its own, deliberately: an event is
  // meaningless without its server, and denormalizing the workspace onto it
  // would be a second owner of the tenancy fact. So the scope is a join —
  // the server ids in this workspace, then the events on them. Two queries,
  // both indexed, instead of N+1 over the network.
  async feed() {
    $.dispatch = false   // read-shaped
    const { limit, offset } = getPagination({ limit: 50, max: 200 })
    const kind = $.query.kind as string | undefined

    const servers = await db().server.findMany({
      where:  { workspaceId: ws() },
      select: { id: true, name: true },
      limit:  500,
    })
    if (!servers.length) return { total: 0, limit, offset, data: [] }

    const byId = new Map(servers.map((s: { id: string; name: string }) => [s.id, s.name]))
    const { rows, total } = await db().serverEvent.findManyAndCount({
      where:   { serverId: { in: [...byId.keys()] }, ...(kind ? { kind } : {}) },
      orderBy: { createdAt: 'desc' },
      limit, offset,
    })

    // The server's NAME, resolved here rather than by the browser. A feed of
    // "server 4f3a-… rebooted" is a feed nobody reads, and the alternative
    // is an `include` that ships the whole server row per event.
    return {
      total, limit, offset,
      data: rows.map((e: Record<string, unknown>) => ({ ...e, serverName: byId.get(e.serverId as string) ?? null })),
    }
  },

  // ── patchRun — POST /servers/:id  X-Service-Method: patchRun ────────
  // Queue the patch run (`jobs/server-patch.job.ts`). There is no bare reboot:
  // one moved the row to `pending`, the next heartbeat moved it back, and
  // nothing rebooted (`FJS-4760`). A reboot is this run's step, after a drain.
  async patchRun() {
    const id     = $.id as string
    const server = await getScoped('server', 'Server')
    // Not by slug: any administrator may name a box `basecamp-host` (`FJS-3488`).
    if ((await hostServer($.db.asSystem()))?.id === id)
      throw new BadRequest(`'${server.name}' is the machine Basecamp runs on, and it is patched by hand: rebooting it stops the job that would finish the run (FJS-D2094). Upgrade and reboot it over SSH at a quiet hour.`)
    if (server.status !== 'online')
      throw new BadRequest(`'${server.name}' is ${server.status}. A patch run starts from online, because its first step is a drain.`)
    const open = await db().maintenanceRun.findFirst({ where: { serverId: id, kind: 'patch', status: { in: ['pending', 'running'] } } })
    if (open) throw new Conflict(`A patch run is already ${open.status} on '${server.name}'`)
    if (!await outpostFor($.app, id))
      throw new BadRequest(`No outpost is registered for '${server.name}'. An outpost registers itself on its first heartbeat.`)

    const run = await db().maintenanceRun.create({
      data: { serverId: id, kind: 'patch', requestedBy: actor(), status: 'pending' },
    })
    await $.app.jobs.dispatch(serverPatchJob, { runId: run.id, workspaceId: ws() }, { queue: 'fleet', priority: 5 })
    await recordEvent(id, 'patchQueued', 'Patch run queued: drain, upgrade, reboot if required, undrain',
      { run_id: run.id, requested_by: actor() })
    return run
  },

  // ── drain / undrain ───────────────────────────────────────────────
  // Each names a move the schema declares. What is legal from where, and who
  // may make it, is `@@transitions` on `model Server` — there is no from-list
  // and no role hook here, because two statements of one rule is how the
  // browser's copy of these lists went stale.
  drain: () => transition({
    name: 'drain',
    kind: 'drainStarted', message: 'Server drain initiated',
  }),

  undrain: () => transition({
    name: 'undrain',
    kind: 'drainCancelled', message: 'Server drain cancelled',
  }),

  // ── sync — POST /servers/:id  X-Service-Method: sync ─────────────
  async sync() {
    const id     = $.id as string
    const server = await getScoped('server', 'Server')

    await recordEvent(id, 'syncRequested', 'Status sync requested', { requested_by: actor() })

    const connector = connectorFor(server.providerKind)

    // Three ways there is nothing to ask, and they are different sentences.
    // A machine somebody else made has no vendor; a vendor with no connector
    // is a key this app cannot spend; an account that was never recorded is
    // the row half-filled. Each is recorded on the machine's own trail,
    // because *Sync* answering nothing at all is what sent an operator to the
    // logs (`FJS-743`'s shape).
    if (!connector) {
      if (server.providerKind && server.providerKind !== 'custom')
        await recordEvent(id, 'syncUnsupported',
          `Basecamp has no connector for ${server.providerKind}`, {})
    } else if (!server.providerSecretId) {
      await recordEvent(id, 'syncNoAccount',
        'This machine names no provider account, so there is no token to ask with', {})
    } else {
      await refuseForeignAccount(server)
      const targetId = targetFor(connector.kind, server.providerSecretId as string)
      const send     = sendVia($.app, targetId)

      let reportedMachine: Awaited<ReturnType<typeof connector.machine>> = null
      let failed: string | null = null

      try {
        reportedMachine = await connector.machine(send, String(server.providerServerId ?? ''))
      } catch (err) {
        failed = String(err)
      }

      if (failed) {
        $.app.logger.error('conduit: provider sync failed', { target: targetId, serverId: id, error: failed })
        await recordEvent(id, 'syncFailed', `Could not read this machine from ${connector.label}`,
          { target: targetId })
      } else {
        // A vendor that no longer has the machine is an ANSWER and is the one
        // report that arrives as an absence — `deleting` is what it means
        // here, so it goes through the same table every other word does.
        const reported = reportedMachine ? reportedMachine.status : 'deleting'
        const move     = reported === 'unknown' ? undefined : PROVIDER_MOVES[reported]

        if (reported === 'unknown')
          await recordEvent(id, 'syncUnrecognized',
            `${connector.label} reported a state this app does not recognize`, {})

        if (reported && move && PROVIDER_TARGET[move] !== server.status) {
          // Ask the machine rather than write the value. `transitions(row)`
          // returns exactly the moves legal from where this row IS, so a
          // provider reporting `running` for a machine we are DRAINING is
          // simply not in the list — where the old status map wrote it and
          // silently undid the drain. A report we cannot act on is recorded
          // rather than swallowed: an operator looking at a row that
          // disagrees with the provider needs to see why.
          // Membership in the list is the question — it holds exactly the
          // moves legal from where this row IS. `allowed` is a different
          // question and is deliberately not consulted: these moves are
          // `@system`, so it reads false for every caller, and the
          // application is about to make it AS the application.
          const legal = (await db().server.transitions(server))
            .some((t: { name: string }) => t.name === move)

          if (legal) {
            // `{ system: true }` names the column on the write, which is what
            // the `@system` on these moves requires. Not `asSystem()`: the
            // caller pressed a button, and the gate, the row policies and the
            // audit actor all still apply to them.
            await db().server.transition(id, move, { system: true })
            await recordEvent(id, 'statusSynced',
              `Status synced from provider: ${PROVIDER_TARGET[move]}`,
              { provider_status: reported })
          } else {
            await recordEvent(id, 'statusSyncIgnored',
              `Provider reports '${reported}' — a server at '${server.status}' does not move to '${PROVIDER_TARGET[move]}'`,
              { provider_status: reported, server_status: server.status })
          }
        }

        // The vendor's own answer about where the machine IS. Recorded on the
        // row because an address that moved is the commonest reason a
        // previously reachable machine stops answering, and the operator
        // reading this screen has no other way to find out.
        if (reportedMachine?.ipAddress && reportedMachine.ipAddress !== server.ipAddress)
          await db().server.update({
            where: { id },
            data:  { ipAddress: reportedMachine.ipAddress, version: server.version },
          })

        const reading = reportedMachine
          && await readBackups(id, connector, send, String(server.providerServerId), targetId, server.plan)
        if (reading && server.backupPolicy)
          await restoreBackups(id, connector, send, String(server.providerServerId), targetId,
            server.plan, server.backupPolicy, reading)
      }
    }

    return getScoped('server', 'Server')
  },

  // ── setBackups — POST /servers/:id  X-Service-Method: setBackups ─
  //
  // The vendor is told FIRST and the policy stored after it answers, so a
  // policy the vendor refused is never one `sync` keeps pushing. Off stores
  // no policy (`FJS-D1885`): holding a machine off would mean a sync
  // disabling a console re-enable, and a disable deletes the backups taken,
  // which is why Off is confirmed (`confirmOff`).
  async setBackups() {
    const id     = $.id as string
    const server = await getScoped('server', 'Server', id)
    const { choice, plan, hour, weekday, deletes, confirm } = ($.data ?? {}) as Record<string, any>

    const connector = connectorFor(server.providerKind)
    if (!connector || !server.providerSecretId || !server.providerServerId)
      throw new BadRequest('This machine has no vendor link, so it has no machine backups to set')
    await refuseForeignAccount(server)

    const policy: BackupPolicy | null = choice === 'on'
      ? { plan, hour: hour ?? null, weekday: weekday ?? null }
      : null
    if (choice === 'on' && !plan)
      throw new BadRequest('Turning backups on names a plan, daily or weekly')
    if (choice !== 'on' && (plan || hour != null || weekday))
      throw new BadRequest(`'${choice}' takes no plan, hour or day`)
    if (choice !== 'off' && (deletes != null || confirm != null))
      throw new BadRequest(`'${choice}' deletes nothing, so it takes no confirmation`)
    const why = policy && connector.unheldBackups(policy)
    if (why) throw new BadRequest(why)

    const targetId = targetFor(connector.kind, server.providerSecretId)
    const send     = sendVia($.app, targetId)

    const deleted = choice === 'off' ? await confirmOff(server, connector, send, deletes, confirm) : 0

    let held = true
    try {
      if (choice !== 'unmanaged') held = await connector.setBackups(send, String(server.providerServerId), policy)
    } catch (err) {
      throw new BadGateway(reasonOf(err))
    }
    if (!held) throw new NotFound(`${connector.label} no longer has this machine`)

    await db().server.update({ where: { id }, data: { backupPolicy: policy }, system: ['backupPolicy'] })
    // Read back rather than written from the ask: the screen shows the
    // vendor's word, and an action the vendor has not applied yet reads as
    // the old state until the next sync.
    if (choice !== 'unmanaged')
      await readBackups(id, connector, send, String(server.providerServerId), targetId, server.plan)

    await recordEvent(id, 'backupsSet',
      policy  ? `Machine backups set ${describePolicy(policy, connector.label)}`
      : choice === 'off' ? `Machine backups turned off at ${connector.label}, which deletes the ${backupCount(deleted)} it had taken; not managed`
      : 'Machine backups no longer managed; nothing sent to the vendor',
      { requested_by: actor(), choice, policy, ...(choice === 'off' && { deleted }) })

    return getScoped('server', 'Server', id)
  },

  // ── adopt — POST /servers/:id  X-Service-Method: adopt ───────────
  //
  // Link a row Basecamp did not buy (the hub host's own, an imported box) to a
  // machine at a vendor account, so its backups can be read and set
  // (`FJS-D1865`). The person picks the machine from `reconcile`'s list and
  // sends back what the screen showed; a machine that has changed since, or an
  // IP the vendor re-issued, is not the one they confirmed, so it is a 409
  // naming what the vendor says now. Nothing is written at the vendor and
  // `backupPolicy` stays as it was: null is *not managed*, so linking changes
  // nothing about the machine's backups.
  //
  // `registerMethod: 'adopted'` is what `destroy` reads: this app never deletes
  // a machine it did not buy.
  async adopt() {
    const id     = $.id as string
    const server = await getScoped('server', 'Server', id)
    const { providerSecretId, providerServerId, shown } = ($.data ?? {}) as Record<string, any>

    if (server.status === 'destroyed' || server.status === 'destroying')
      throw new Conflict(`'${server.name}' is ${server.status}, so there is no machine to link`)
    if (server.providerServerId || server.providerKind !== 'custom')
      throw new Conflict(`'${server.name}' is already linked to a machine at ${server.providerKind}`)

    const account = await db().secret.findFirst({ where: { id: String(providerSecretId) } })
    if (!account) throw new NotFound(`Provider account '${providerSecretId}' not found`)
    const connector = connectorFor(account.providerKind as ProviderKind | null)
    if (!connector)
      throw new BadRequest(`'${account.name}' is not an account at a cloud Basecamp can speak to`)
    await refuseForeignAccount({ providerSecretId: account.id, workspaceId: server.workspaceId })

    const send = sendVia($.app, targetFor(connector.kind, account.id as string))
    let machine
    try {
      machine = await connector.machine(send, String(providerServerId))
    } catch (err) {
      throw new BadGateway(reasonOf(err))
    }
    if (!machine) throw new NotFound(`${connector.label} has no machine '${providerServerId}' at ${account.name}`)

    const now  = { name: machine.name, ipAddress: machine.ipAddress, region: machine.region }
    const drift = (['name', 'ipAddress', 'region'] as const).filter(k => (shown?.[k] ?? null) !== (now[k] ?? null))
    if (drift.length)
      throw new Conflict(
        `${connector.label} now shows this machine as ${drift.map(k => `${k} '${now[k] ?? 'none'}'`).join(', ')}, `
        + 'not what the screen showed; look again and confirm the machine you mean')

    const held = await db().server.findFirst({
      where: { providerSecretId: account.id, providerServerId: machine.providerServerId, status: { not: 'destroyed' } },
    })
    if (held)
      throw new Conflict(`'${held.name}' already holds ${connector.label} machine ${machine.providerServerId}`)
    if (machine.serverId && machine.serverId !== id) {
      const claimed = await db().server.findFirst({ where: { id: machine.serverId, status: { not: 'destroyed' } } })
      if (claimed)
        throw new Conflict(`${connector.label} marks this machine as '${claimed.name}', a row in this workspace`)
    }

    await db().server.update({
      where: { id },
      data:  { providerKind: connector.kind, providerSecretId: account.id, providerServerId: machine.providerServerId, registerMethod: 'adopted' },
      system: ['providerKind', 'providerSecretId', 'providerServerId', 'registerMethod'],
    })
    await recordEvent(id, 'adopted',
      `Linked to ${connector.label} machine ${machine.name ?? machine.providerServerId} (${machine.providerServerId}). `
      + 'Basecamp did not buy it, so it will not destroy it',
      { provider_server_id: machine.providerServerId, requested_by: actor() })

    return getScoped('server', 'Server', id)
  },

  // ── provision — POST /servers  X-Service-Method: provision ───────
  //
  // Ask a cloud for a machine that does not exist yet.
  //
  // The ROW IS WRITTEN FIRST, at `provisioning`, and the vendor is called by
  // a job. That order is the whole design: a create that called the cloud
  // first and crashed before writing would leave a machine nobody here can
  // name, and the row is what the enrollment token, the tag and every later
  // step hang off.
  //
  // `@gate(5)` on the `provision` move is the authority — no role hook here,
  // for the reason `drain` and `undrain` have none: the schema says it in the
  // place `db/access.snapshot.md` prints.
  async provision() {
    const data = ($.data ?? {}) as Record<string, unknown>
    const { name, role, providerSecretId, region, size, image } = data as Record<string, string>
    const backups = (data.backups ?? null) as BackupPolicy | null

    // First, before the vendor is asked anything: a machine bought now could
    // only enroll against a key anyone can compute (`FJS-D1798`).
    refusePlaceholderKey()

    const account = await db().secret.findFirst({ where: { id: providerSecretId } })
    if (!account) throw new NotFound(`Provider account '${providerSecretId}' not found`)

    const connector = connectorFor(account.providerKind as ProviderKind | null)
    if (!connector)
      throw new BadRequest(`'${account.name}' is not an account at a cloud Basecamp can speak to`)

    // The catalog is read HERE, before anything is written, for two reasons
    // that are one call. A size the vendor does not offer is refused with a
    // sentence this app wrote, at the moment somebody asked, rather than
    // inside a job where the failure is a row stuck at `provisioning` and a
    // vendor's own wording in a log.
    //
    // And the PRICE is the vendor's. `/cloud-spend/` reports what a fleet
    // costs, so the number behind it may not be one a caller sent: a client
    // that posted `priceMinor` would be reporting its own arithmetic back to
    // the person paying the bill. One extra call per provision, on a path
    // that is already asking a cloud to build a computer.
    const catalog = await connector.catalog(sendVia($.app, targetFor(connector.kind, account.id)))
    const chosen  = catalog.sizes.find(s => s.slug === size)
    if (!chosen)
      throw new BadRequest(
        `'${size}' is not a size ${connector.label} offers this account`)
    // An app image is built amd64 on the laptop that releases it, and an Arm
    // box enrolls and then cannot run one.
    if (chosen.arch !== 'x86')
      throw new BadRequest(`'${size}' is an Arm size; the fleet runs x86 only`)
    // What it costs THERE. A size is priced per region at Hetzner and once at
    // DigitalOcean, so this is the same read for both — and a null is *not
    // sold in that region*, which is the availability answer as well as the
    // money one. They cannot disagree, because they are one field.
    const priceMinor = priceIn(chosen, String(region))
    if (priceMinor === null)
      throw new BadRequest(
        `${connector.label} does not offer '${size}' in ${region}`
        + `${sizeRegions(chosen).length ? ` — it has ${sizeRegions(chosen).join(', ')}` : ''}`)
    const unheld = backups && connector.unheldBackups(backups)
    if (unheld) throw new BadRequest(unheld)

    // Before the vendor is asked for a machine, which is billed from its first
    // minute and would never enroll.
    const unpublished = await outpostUnpublished()
    if (unpublished) throw new Conflict(unpublished)

    // The token exists for as long as it takes cloud-init to run. Its HASH is
    // what the row keeps; the token itself goes into the machine's user_data
    // and is never stored (`providers/compute/enrollment.ts`).
    const enroll = mintEnrollToken()

    // The ROW is the caller's write: their gate, their row policies, their
    // name in the audit trail. The enrollment columns are not in it — they
    // are `@guarded`, which is a system-context column on write as well as
    // read, and the Data boundary refuses a scoped client that names one.
    const server = await db().server.create({ data: {
      name,
      slug:            slugify(String(name)),
      role:            role || 'general',
      status:          'pending',
      region,
      registerMethod:  'provisioned',
      // What was ASKED for, recorded before anything is spent. A machine that
      // never came up is otherwise a row with a name and no answer to *what
      // was this going to cost*.
      //
      // `vcpu` and `ramGb` are the two `view fleetByProvider` sums, and
      // `priceMinor`/`currency` are what makes `/cloud-spend/` a number
      // rather than a skeleton. Copied at the moment of purchase and never
      // re-read: a vendor raising a price next quarter must not silently
      // restate what this machine cost when it was bought, which is the same
      // rule `example` holds for an order line.
      plan:            {
        size, image, region,
        vcpu:       chosen.vcpu,
        ramGb:      Math.round(chosen.memoryMb / 1024),
        diskGb:     chosen.diskGb,
        priceMinor,
        currency:   chosen.currency,
      },
    }, system: ['registerMethod'] })

    // The credential artifact and the account, written AS THE APPLICATION. A
    // second statement rather than a wider first one: what is being written
    // here is not the caller's data at all, and the refusal above is the
    // schema saying so. The account is the Secret read above in the caller's
    // own workspace, so `providerSecretId` (`@system`) can never name another's
    // (`FJS-3845`).
    await db().asSystem().server.update({
      where: { id: server.id },
      data:  { providerKind: account.providerKind, providerSecretId: account.id,
               enrollTokenHash: enroll.hash, enrollExpiresAt: enroll.expiresAt,
               backupPolicy: backups },
    })

    // The move, not an update naming the column: the from-list, the authority
    // and the compare-and-swap are one declaration.
    await db().server.transition(server.id, 'provision')
    await recordEvent(server.id, 'provisionRequested',
      `Provisioning a ${size} in ${region} at ${connector.label}, machine backups `
      + (backups ? describePolicy(backups, connector.label) : 'off'),
      { requested_by: actor(), size, region, image, backups })

    // The token crosses to the job in the DISPATCH rather than being re-read,
    // because the row holds only its hash and nothing can recover it.
    await $.app.jobs.dispatch('server:provision',
      { serverId: server.id, workspaceId: ws(), enrollToken: enroll.token },
      // The job's PRIMARY KEY. A second dispatch for this machine is a no-op
      // for all time — which is what makes a double-click cost one machine.
      { id: `server:provision:${server.id}` })

    return getScoped('server', 'Server', server.id as string)
  },

  // ── provisionStep — the job's own writes ─────────────────────────
  //
  // `internalOnly`: every one of these moves a machine or spends money, and
  // the job is the only caller. It is one method rather than four because
  // they share the read, the connector resolution and the event trail, and
  // four methods would be four copies of all three.
  async provisionStep() {
    const id     = $.id as string
    const step   = (($.data ?? {}) as Record<string, string>).step
    const server = await getScoped('server', 'Server', id)

    const connector = connectorFor(server.providerKind)
    if (!connector) throw new BadRequest('This machine names no cloud Basecamp can speak to')
    const send = sendVia($.app, targetFor(connector.kind, String(server.providerSecretId)))

    if (step === 'start') return server

    if (step === 'create') {
      const plan  = (server.plan ?? {}) as Record<string, string>
      const token = (($.data ?? {}) as Record<string, string>).enrollToken

      const made = await connector.create(send, {
        name:     String(server.slug),
        region:   String(plan.region ?? server.region),
        size:     String(plan.size),
        image:    String(plan.image),
        mark:     markFor(server.id as string),
        ...(server.backupPolicy && { backups: server.backupPolicy }),
        userData: cloudInit({
          serverId:    server.id as string,
          basecampUrl: env.FRONTIER_API_URL,
          token,
          outpostPort: OUTPOST_PORT,
        }),
      })

      // Recorded IMMEDIATELY. Everything between the vendor answering and
      // this write is the window an orphan is born in, so it is one statement
      // long and nothing else happens inside it.
      const updated = await db().server.update({
        where: { id },
        data:  { providerServerId: made.providerServerId },
        system: ['providerServerId'],
      })
      await recordEvent(id, 'provisionCreated',
        `${connector.label} is building the machine`, { provider_server_id: made.providerServerId })
      return updated
    }

    if (step === 'poll') {
      const seen = await connector.machine(send, String(server.providerServerId ?? ''))

      // Running AND addressable. A machine the vendor calls running with no
      // address yet cannot be reached and cannot have enrolled, so moving on
      // it would report an install that has not started.
      if (seen?.status === 'running' && seen.ipAddress) {
        const legal = (await db().server.transitions(server))
          .some((t: { name: string }) => t.name === 'reportProvisioned')
        if (legal) {
          await db().server.update({ where: { id }, data: { ipAddress: seen.ipAddress } })
          await db().server.transition(id, 'reportProvisioned', { system: true })
          await recordEvent(id, 'provisionReady',
            `The machine is up at ${seen.ipAddress} and is installing its outpost`,
            { ip_address: seen.ipAddress })
          if (server.backupPolicy)
            await startBackups(id, connector, send, String(server.providerServerId),
              targetFor(connector.kind, String(server.providerSecretId)), server.plan, server.backupPolicy)
        }
      }
      return getScoped('server', 'Server', id)
    }

    if (step === 'timeout') {
      await recordEvent(id, 'provisionTimeout',
        'The machine did not come up inside the deadline — it may still exist at the provider',
        { provider_server_id: server.providerServerId })
      return server
    }

    throw new BadRequest(`unknown provisioning step '${step}'`)
  },

  // ── destroy — POST /servers  X-Service-Method: destroy ───────────
  //
  // Unmake a machine this app made. `IDEAS/overview.md` says the reason in
  // one line: provisioning is easy and DE-provisioning is where integrated
  // platforms die, so it ships beside the create rather than after it.
  //
  // The row moves to `destroying` and the vendor's own answer is what lands
  // `destroyed` — a machine this app believes is gone is one the cloud has
  // confirmed is gone, never one a button claimed.
  //
  // **A typed confirmation** (`docs/vision.md` constraint 5): the caller
  // sends the machine's name back. Not a checkbox — the friction is the
  // feature, and the thing typed is the thing destroyed, so a stale screen
  // cannot confirm the wrong row.
  async destroy() {
    const id      = $.id as string
    const server  = await getScoped('server', 'Server', id)
    const confirm = (($.data ?? {}) as Record<string, string>).confirm

    if (confirm !== server.name)
      throw new BadRequest(
        `Type the machine's name to destroy it — '${server.name}'. `
        + 'This asks the provider to delete it and cannot be undone.')

    const connector = connectorFor(server.providerKind)
    if (!connector)
      throw new BadRequest('This machine was imported, not provisioned — remove it instead')
    // Before the transition: a refused destroy must not move the row.
    if (server.registerMethod === 'adopted')
      throw new BadRequest(
        `Basecamp did not buy this machine, so it does not destroy it: delete it in ${connector.label}'s console, `
        + 'then remove it here')
    await refuseForeignAccount(server)

    // Asking again after the job gave up. The row is already where the move
    // lands, so there is no move to carry the authority: the same question is put
    // to the machine as it stood before one, which grades the gate, the grant and
    // the row policy without a second copy of any.
    if (server.status === 'destroying') {
      const asked = (await db().server.transitions({ ...server, status: 'pending' }))
        .find((t: { name: string }) => t.name === 'destroy')
      if (!asked?.allowed) throw new Forbidden('You may not destroy machines in this workspace')
    } else {
      await db().server.transition(id, 'destroy')
    }
    await recordEvent(id, 'destroyRequested',
      `Asked ${connector.label} to destroy this machine`, { requested_by: actor() })

    // `unique` and not `id`: an id answers for all time, so asking again after
    // the job gave up would queue nothing and say it had (`FJS-5089`).
    await $.app.jobs.dispatch('server:destroy', { serverId: id, workspaceId: ws() },
      { unique: `server:destroy:${id}` })

    return getScoped('server', 'Server', id)
  },

  // ── destroyStep — the destroy job's own write ────────────────────
  async destroyStep() {
    const id     = $.id as string
    const server = await getScoped('server', 'Server', id)

    const connector = connectorFor(server.providerKind)
    if (!connector) throw new BadRequest('This machine names no cloud Basecamp can speak to')

    // Nothing to ask the vendor about. A machine that never got an id is one
    // the create never finished, and it is destroyed by saying so.
    if (!server.providerServerId) {
      await db().server.transition(id, 'reportDestroyed', { system: true })
      await retireOutpost(id)
      await recordEvent(id, 'destroyFinished',
        'No machine was ever created at the provider', {})
      return getScoped('server', 'Server', id)
    }

    await refuseForeignAccount(server)
    const send = sendVia($.app, targetFor(connector.kind, String(server.providerSecretId)))
    await connector.destroy(send, String(server.providerServerId))

    await db().server.transition(id, 'reportDestroyed', { system: true })
    await retireOutpost(id)
    await recordEvent(id, 'destroyFinished',
      `${connector.label} has destroyed this machine`,
      { provider_server_id: server.providerServerId })

    return getScoped('server', 'Server', id)
  },

  // ── reconcile — GET /servers  X-Service-Method: reconcile ────────
  //
  // What does this cloud have that this app does not?
  //
  // The one question a lookup cannot ask. An orphan — created at the vendor,
  // never recorded here, billing forever — has no id on this side to look up
  // with, which is why every machine this app makes carries
  // `basecamp:server:<id>` and why this is a LIST over that tag.
  //
  // **It reports and never deletes.** A machine it cannot account for might
  // be a create that is still in flight, a row somebody removed while the
  // vendor still had the machine, or a genuine leak — and the difference is a
  // person's to make. A reconciliation that destroyed what it did not
  // recognize would eventually destroy something real.
  // ── issueEnrollment — a credential for a machine we did not buy ──
  //
  // A provisioned machine gets its token in cloud-init, which nobody types. An
  // IMPORTED machine has no install to be handed anything at, so this is that
  // moment: it mints the same single-use token and prints the one command that
  // uses it.
  //
  // `@gate(5)` by hand rather than by a transition, because this is not a
  // move: the machine's status does not change, and what the caller is being
  // trusted with is the ability to enroll a machine as somebody's fleet member.
  // The same rung `provision` and `destroy` sit on, for the same reason.
  //
  // Running it AGAIN is allowed and replaces the token — a person who lost the
  // command needs another one, and the old token stops working the moment this
  // overwrites its hash. Which is also the revoke: there is no separate verb.
  async issueEnrollment() {
    const id     = $.id as string
    const server = await db().server.findFirst({ where: { id } })
    if (!server) throw new NotFound(`Server '${id}' not found`)

    // The token is returned ONCE and stored nowhere it can be read back, the
    // rule an invitation link follows.
    return issueEnrollmentFor(db(), id, actor())
  },

  // ── host / useHost — the box this Basecamp runs on ──
  //
  // `domain/host/host-machine.ts` owns the row; `fli deploy` reaches the same one from
  // inside the container (FJS-D1191). `useHost` answers `enrolled` for a box
  // that has checked in and mints nothing.
  async host() {
    return (await findHost(db())) ?? null
  },

  async useHost() {
    return useHost(db(), { actor: actor() })
  },

  async reconcile() {
    const providerSecretId = ($.data as Record<string, unknown> | null)?.providerSecretId ?? $.query.providerSecretId
    if (!providerSecretId) throw new BadRequest('providerSecretId is required — which provider account to sweep')

    const account = await db().secret.findFirst({ where: { id: String(providerSecretId) } })
    if (!account) throw new NotFound(`Provider account '${providerSecretId}' not found`)

    const connector = connectorFor(account.providerKind as ProviderKind | null)
    if (!connector)
      throw new BadRequest(`'${account.name}' is not an account at a cloud Basecamp can speak to`)

    const send = sendVia($.app, targetFor(connector.kind, account.id as string))

    // Every machine this app believes it has at this account, alive. A
    // destroyed row is deliberately not here: its machine SHOULD be gone, so
    // one still standing is exactly what this is looking for.
    const rows = await db().server.findMany({
      where: { providerSecretId: account.id, status: { not: 'destroyed' } },
    })
    const known = new Map(
      (rows as Record<string, unknown>[])
        .filter(r => r.providerServerId)
        .map(r => [String(r.providerServerId), r]),
    )

    // The FLEET mark, which is what makes one sweep cover every machine rather
    // than needing the id it is trying to discover.
    const found = await connector.marked(send, fleetMark())

    // An orphan carries the mark back: `serverId` is the row it says it is,
    // which separates *a machine whose row was deleted here* from *a machine
    // marked by something else entirely*. Without it an orphan is a vendor id
    // and a person has to go and look.
    const orphans = found
      .filter(m => !known.has(m.providerServerId))
      .map(m => ({ ...m, claimsServerId: m.serverId }))
    const missing = [...known.entries()]
      .filter(([pid]) => !found.some(m => m.providerServerId === pid))
      .map(([pid, row]) => ({ id: row.id, name: row.name, providerServerId: pid }))

    return {
      account:   { id: account.id, name: account.name, providerKind: account.providerKind },
      // At the vendor, tagged as ours, and unknown here. Money being spent on
      // nothing.
      orphans,
      // Known here and NOT at the vendor. Somebody destroyed it in the
      // provider's own console, and this app still shows it.
      missing,
      checked:   found.length,
    }
  },

  // ── catalog — GET /servers  X-Service-Method: catalog ─────────────
  //
  // What one ACCOUNT can be asked for: regions, sizes and images, read off the
  // vendor every time.
  //
  // Not cached and not a table in this repo. The mock wrote DigitalOcean's
  // price list out as three JSX constants and they were wrong before anybody
  // read them — a catalog is the vendor's to state, and the only copy that
  // cannot drift is the one that is not kept (`docs/provisioning.md` § D3).
  //
  // The account is named by the caller and CONFINED by the read above it:
  // `getScoped` on the secret runs at the caller's own standing, so an account
  // in another workspace answers 404 before a vendor is touched.
  async catalog() {
    const providerSecretId = ($.data as Record<string, unknown> | null)?.providerSecretId
                          ?? $.query.providerSecretId
    if (!providerSecretId) throw new BadRequest('providerSecretId is required — which provider account to ask')

    const account = await db().secret.findFirst({ where: { id: String(providerSecretId) } })
    if (!account) throw new NotFound(`Provider account '${providerSecretId}' not found`)

    const connector = connectorFor(account.providerKind as ProviderKind | null)
    if (!connector)
      throw new BadRequest(`'${account.name}' is not an account at a cloud Basecamp can speak to`)

    // `backups` is what the form's one question turns on, and the share its
    // cost line reads, so the form names no vendor's backup rules.
    const target = targetFor(connector.kind, account.id as string)
    const policy = connector.defaults.backups
    return { provider: connector.kind, ...(await connector.catalog(sendVia($.app, target))),
             backups: { policy, share: connector.backupShare[policy.plan] ?? null } }
  },

  // ── providers — GET /servers  X-Service-Method: providers ────────
  //
  // Which clouds this app can speak to, and which accounts this workspace
  // holds for them. One call, because a wizard's first step needs both and
  // asking twice makes the empty case flicker.
  async providers() {
    // Accounts at a cloud that MAKES machines. A workspace's Cloudflare
    // account is a provider key too, and listed here it would be offered as
    // somewhere to provision, which the wizard can only fail on.
    const providers = computeProviders()
    const accounts = await db().secret.findMany({
      where:   { kind: 'providerKey', providerKind: { in: providers.map(p => p.kind) } },
      orderBy: { name: 'asc' },
    })
    return {
      providers,
      // `data` is @encrypted and absent from the row, so nothing here can
      // leak a token: what a picker needs is an id, a name and a vendor.
      accounts: (accounts as Record<string, unknown>[]).map(a => ({
        id: a.id, name: a.name, providerKind: a.providerKind, verifiedAt: a.verifiedAt,
      })),
    }
  },

  // ── localSshHosts — GET /servers  X-Service-Method: localSshHosts ──
  //
  // The Host aliases in the ssh config of the machine this API runs on, each
  // resolved by `ssh -G` — what the import form prefills from. 404 rather
  // than an empty list when it is not offered, so a screen can tell *no
  // aliases* from *not here*.
  async localSshHosts() {
    const refused = localMachineRefusal()
    if (refused) throw new NotFound(`The local ssh listing is ${refused}`)
    return { hosts: await listSshHosts() }
  },

  // ── localSshProbe — GET /servers  X-Service-Method: localSshProbe ──
  //
  // One key-only `ssh <alias> true`. The alias must be one the config names;
  // anything else is answered unreachable before a process starts.
  async localSshProbe() {
    const refused = localMachineRefusal()
    if (refused) throw new NotFound(`The local ssh listing is ${refused}`)
    const alias = ($.data as Record<string, unknown> | null)?.alias ?? $.query.alias
    if (!alias) throw new BadRequest('alias is required — which Host in the ssh config to try')
    return probeSshHost(String(alias))
  },

  // ── heartbeat — POST /servers/:id  X-Service-Method: heartbeat ────
  // Called by the Basecamp outpost, which holds no session — it authenticates
  // ── metrics ───────────────────────────────────────────────────────
  //
  // This machine's readings over time — what `Server.health` cannot answer,
  // because it is one column overwritten on every check-in (`FJS-956`).
  //
  // ─── The access decision, and the tidier option was refused ──────────
  //
  // `MetricSeries` and `MetricPoint` are `@@gate(8)` and `@@tenant(none)`:
  // a reading is about a PROCESS and belongs to no workspace, which is right
  // for `process.memoryMb` and is exactly what a per-server series is not.
  //
  // The tempting fix is to open the package's read slot and let each app
  // declare a row policy over the label. **Refused**: an app that installs
  // junction and writes no policy then serves every reading it has to anyone,
  // fail-open, and nothing says so. A gate that can only fail open is not a
  // gate.
  //
  // So the CONFINEMENT is the parent read. `getScoped('server')` runs at the
  // caller's own standing — the gate, the row policies and the workspace
  // tenancy all apply to it — and a server in another workspace answers 404
  // before a series is touched. Only then is the series read through
  // `asSystem()`, which is the shape `domain/job/job-context.ts` already names: a
  // system read whose confinement is the read above it, not a hook.
  async metrics() {
    const server = await getScoped('server', 'Server')
    $.dispatch = false

    const arg  = { ...(($.query as Record<string, unknown>) ?? {}),
                   ...(($.data  as Record<string, unknown>) ?? {}) }
    const to   = num(arg.to)   ?? Date.now()
    const from = num(arg.from) ?? to - 24 * 3_600_000
    if (from >= to) throw new BadRequest('from must be before to')

    const sys = $.db.asSystem() as any
    const out: Record<string, unknown> = {}

    for (const name of SERVER_SERIES) {
      // The key is junction's, never spelled here: a second spelling is a
      // second series, and each of them then holds half the readings.
      const series = await sys.metricSeries.findFirst({
        where: { labelsKey: seriesKey(name, { serverId: server.id }) },
      })
      // `null` and not `[]`. A machine that has never reported disk and one
      // whose disk is flat draw the same empty chart, and only the first is
      // something a person should be told about.
      if (!series) { out[name] = null; continue }

      const points = await sys.metricPoint.findMany({
        where: { seriesId: series.id, at: { gte: from, lte: to } },
        orderBy: { at: 'asc' }, limit: 2_000,
      })
      out[name] = { unit: series.unit, stale: isStale(series.lastSeenAt), points }
    }

    // `readings` is the DECLARATION and `series` is what the store holds, and
    // they are answered together because a card needs the first whether or
    // not the second exists: a machine that has never reported disk still has
    // a disk bar to draw off `Server.health`. Sending it also means the card
    // holds no list of its own — it had one, and it was the third hand copy
    // of a vocabulary two of whose copies were wrong (`FJS-1027`).
    return { serverId: server.id, from, to, readings: SERVER_READINGS, series: out }
  },

  // ── heartbeat — POST /servers/:id  X-Service-Method: heartbeat ────
  // Called by the Basecamp outpost, which holds no session — it authenticates
  // by HMAC at the transport. asSystem() is therefore the correct client
  // here and NOT a shortcut: there is no user to scope to, and the request
  // legitimately writes to a server in any workspace.
  async heartbeat() {
    // Typed the same way `db()` is: the Litestone
    // accessors have no generated types yet (`litestone types` is pending),
    // so every `sys.server` read is otherwise `unknown` and each one is its
    // own diagnostic.
    const sys  = $.db.asSystem() as any
    const id   = $.id as string
    const data = $.data as unknown as HeartbeatData

    const server = await sys.server.findUnique({ where: { id } })
    if (!server) throw new NotFound(`Server '${id}' not found`)

    // The after-hook publishes to `workspace:${$.locals.workspaceId}`, and
    // sessionScope — the hook that normally sets it — deliberately skips
    // heartbeat, because an outpost carries no session and no workspace header.
    // So every check-in published to nothing: the one update in this app that
    // arrives without a person clicking was the one nobody could see.
    //
    // The server itself knows which workspace it is in, and that is the
    // correct answer regardless of who called: the event belongs to the
    // machine's workspace, not the caller's.
    $.locals.workspaceId = server.workspaceId

    const now = new Date().toISOString()

    // `checkIn` is declared `@system`: the move is the machine's, not a
    // person's. It is still written as one column of ONE update rather than
    // through `transition()`, because splitting it out would write the row
    // twice and announce it twice for a single check-in — and `asSystem()` is
    // right here for the reason it usually is not, since a heartbeat has no
    // caller at all.
    //
    // What that costs is enforcement: a system client bypasses the machine.
    // So the from-set is ASKED of the schema rather than kept beside it —
    // `transitions(row)` answers exactly the moves legal from where this row
    // is, off the row already in hand. It used to be a `Set` here with a
    // comment saying the two had to agree, which is the duplication
    // `@@transitions` exists to delete.
    const canCheckIn = (await sys.server.transitions(server))
      .some((t: { name: string }) => t.name === 'checkIn')
    const newStatus = canCheckIn ? 'online' : server.status

    // Capture the updated row: it is both this method's answer and the
    // payload the channel publishes. Answering `{ ok, server_id, status }`
    // instead — as this used to — gives a subscriber a shape with no `id`,
    // so a client merging the event into the row it is rendering cannot even
    // find the row. Same trap `setVariable` had, and the deploy job's
    // projection before it: a partial row is indistinguishable from a full
    // one until it breaks.
    // Against the stored reading, before the update overwrites it: the stored
    // row is the only memory of what the box was doing a beat ago.
    const edges = await runtimeEdgesFor(sys, id, server.runtime, data.runtime)

    const reading = {
      health:          { ...data.health, checked_at: now },
      lastHeartbeatAt: now,
      // Only overwrite when the outpost actually reported — the old SQL used
      // COALESCE(?, col) for exactly this.
      ...(data.specs  ? { actualSpecs: data.specs  } : {}),
      ...(data.docker ? { dockerState: data.docker } : {}),
      // An Outpost too old to read Litestream leaves the last reading, whose
      // `checked_at` then ages into unknown on the posture screen.
      ...(data.replication ? { replication: { ...data.replication, checked_at: now } } : {}),
      ...(data.runtime ? { runtime: { ...stampRestarts(server.runtime, data.runtime, now), checked_at: now } } : {}),
    }

    // A check-in that only refreshes the readings is a BULK write of one row: it
    // files the row's id in the trail and no images. A single-row update files
    // the whole row twice, every thirty seconds per machine, and that was 1.4 GB
    // of a 1.7 GB audit.db in six weeks (FJS-4928). One that moves the status or
    // the Outpost's version keeps its before and after.
    const isRoutine = newStatus === server.status
      && (data.outpost_version === undefined || data.outpost_version === server.outpostVersion)
    if (isRoutine) await sys.server.updateMany({ where: { id }, data: reading })
    const updated = isRoutine
      ? await sys.server.findUnique({ where: { id } })
      : await sys.server.update({ where: { id }, data: { ...reading, status: newStatus, outpostVersion: data.outpost_version } })
    if (!updated) throw new NotFound(`Server '${id}' not found`)
    for (const e of edges)
      await sys.serverEvent.create({ data: { serverId: id, kind: e.kind, message: e.message, metadata: e.metadata } })

    // KEEP THE READINGS. `Server.health` is a SNAPSHOT — one column, one row,
    // overwritten every check-in — so until now the answer to *what was this
    // machine doing on Tuesday* was gone rather than stale, and three tile
    // kinds said so on their own cards (`FJS-956`).
    //
    // Through `app.metrics.record()` and not by writing the tables: a series
    // is addressed by `labelsKey`, and a caller inventing that key mints a
    // SECOND series under the same name, after which each of them holds half
    // the readings and the graph has a step in it that nothing explains.
    //
    // Not awaited into the response's critical path? It is — a heartbeat is
    // already a write, three more rows on the same connection cost less than
    // the branch that would make them optional, and a failure here should be
    // as visible as any other part of a check-in.
    await recordHealth($.app, server.id, data.health, now)
    await recordDeployKeys(sys, id, data.deploy_keys)

    // Litestream reads the config the Outpost rendered, and an Outpost
    // upgraded in place stays online, so nothing else resends the list: the
    // box would keep the old Outpost's YAML until a person changed a replica
    // (FJS-4253). The Outpost leaves Litestream running when the file renders
    // the same.
    if (server.outpostVersion && data.outpost_version && server.outpostVersion !== data.outpost_version && newStatus === 'online')
      await syncReplicasOn($.app, [id])

    if (newStatus !== server.status) {
      await sys.serverEvent.create({
        data: { serverId: id, kind: 'cameOnline', message: 'Outpost connected',
                metadata: { outpostVersion: data.outpost_version } },
      })
      // Closes the page `server-reachability` opened. Best effort inside, so a
      // dead channel cannot fail the machine's own check-in.
      if (server.status === 'unreachable') await resolveServer($.app, server)
    }

    // The outpost as a Conduit target — the address anything outbound reaches
    // this machine at, and what `volumes.remove` refuses to act without.
    //
    // Keyed on the URL, NOT on the status transition it used to sit inside.
    // A machine that is already online when its outpost first reports a URL —
    // or that moves address without going unreachable in between — never
    // transitions, so it was never registered, and every outbound call to it
    // failed as `target_not_found` while the server screen showed it healthy.
    const conduit = $.app.conduit
    if (!conduit) throw new BadRequest('Outbound delivery is not configured on this server — no conduit plugin')
    const target = `outpost:${id}`
    const known  = await conduit.resolve(target).catch(() => null)

    // This app signs TO a machine with its own pair, whose public half the
    // machine pinned at enrollment (`FJS-D1604`). A REF, never the material:
    // the registry hands descriptors back over `GET /conduitTargets`.

    // No target without a pin, and no pin over plain http. That port takes
    // every deploy's decrypted env, and an Outpost's heartbeat names its own
    // URL, so a machine reporting `http://` is refused here rather than
    // trusted. Refusing to register is the whole refusal: the executor finds
    // no target and fails the deploy by name (`FJS-1603`).
    //
    // Nor a signed target to a machine that is not here, outside production
    // and without `ALLOW_CLOUD_SPEND`: a dev hub holding a restored database
    // and the install's key would otherwise sign deploys to a real box.
    const reachable = !data.outpost_url || mayReachOutpost(data.outpost_url)
    const pinnable  = !!data.outpost_url && /^https:\/\//i.test(data.outpost_url) && !!server.outpostCert && reachable
    if (data.outpost_url && !pinnable) {
      // A target already held is taken away too: one registered before the
      // machine lost its pin would go on carrying commands in the clear.
      if (known) await conduit.deregister(target)
      $.app.logger.warn(reachable
        ? 'conduit: outpost not registered — no https URL or no enrolled certificate'
        : 'conduit: outpost not registered — it is not on this machine, and this process has not said it may spend (ALLOW_CLOUD_SPEND=1 or NODE_ENV=production)', {
        serverId: id, url: data.outpost_url, hasCert: !!server.outpostCert })
    } else if (pinnable && (known?.address !== data.outpost_url || known?.pinned_cert !== server.outpostCert
                            || known?.auth?.type !== 'signed'
                            // The machine refuses a command that does not name it.
                            || known.auth.params?.audience !== server.id
                            || known?.resilience?.deadline_ms !== DEPLOY_TIMEOUT_MS)) {
      await conduit.register({
        id:            target,
        kind:          'outpost',
        protocol:      'http',
        address:       data.outpost_url,
        pinned_cert:   server.outpostCert,
        // Every machine pins the one hub key, so the command names the
        // machine it is for or any other would run a captured copy.
        auth:          { type: 'signed', signer: 'ed25519', ref: HUB_SIGNING_REF, params: { audience: server.id } },
        // Conduit's 45s whole-call deadline caps every send's own timeout,
        // so a deploy, a job's `timeout_s` and a cleanup sweep were all cut
        // at 45s whatever they asked for. The longest command is the bound;
        // each send still states its own.
        resilience:    { deadline_ms: DEPLOY_TIMEOUT_MS },
        registered_at: Date.now(),
        last_seen_at:  Date.now(),
      } as TargetDescriptor)
      $.app.logger.info('conduit: outpost registered', { serverId: id, url: data.outpost_url })
    } else if (known) {
      // Touch last_seen_at on every other heartbeat (non-critical).
      conduit.register({ ...known, last_seen_at: Date.now() }).catch(() => {})
    }

    // The system client's row carries every column, so the reply would hand
    // back the @guarded enrollTokenHash for junction to strip with a warning
    // (`FJS-3444`). Asked of the schema so a column protected later drops too.
    const reply = { ...updated }
    for (const field of Object.keys(sys.$protectedFields('server') ?? {})) delete reply[field]
    return reply
  },


  // ── logEvent — a line in one machine's history, written by a job ──
  //
  // `recipe:run` and `cleanup:run` used to write this straight through
  // `asSystem()` (`FJS-384`). They run as whoever asked for the work now, and
  // `ServerEvent` is create-at-USER — so the create goes through the CALLER's
  // client, which is both the standing and the confinement: an event against
  // a machine in another workspace is refused rather than written.
  //
  // `internalOnly`: the event trail is what an operator reads to find out
  // what actually happened, and a caller writing their own lines into it is
  // the one thing it must not allow.
  async logEvent() {
    // Typed as the enum, and the enum is what actually refuses a bad value:
    // this cast says what the caller is expected to send, the CHECK on the
    // column is what happens when they do not.
    const { kind, message, metadata } = ($.data ?? {}) as {
      kind: ServerEventKind; message: string; metadata?: Record<string, unknown>
    }
    await recordEvent(String($.id), kind, message, metadata ?? {})
    return { serverId: String($.id), kind }
  },

  hooks: {
    before: {
      // heartbeat is the outpost's endpoint — no session, HMAC at the
      // transport. It must be exempted HERE; a comment on the method is not
      // an exemption, and it used to 401 every check-in.
      all:       [sessionScope({ except: ['heartbeat'] })],
      create:    [deriveSlug],
      // drain / undrain carry NO role hook. Each is one named move
      // and the authority for it is `@gate(N)` on that move in the schema —
      // drain and undrain at ADMINISTRATOR(5). A hook here would be the same sentence twice, and the
      // one in the seed is the one `db/access.snapshot.md` can see.
      logEvent:  [internalOnly()],
      // Every step moves a machine or spends money, and the job is the only
      // caller. `provision` itself carries no role hook: `@gate(5)` on the
      // move is the authority, in the place the access snapshot prints it.
      provisionStep: [internalOnly()],
      destroyStep:   [internalOnly()],
      // `destroy` carries no role hook: `@gate(5)` on the move is the authority.
      // heartbeat: HMAC auth at Conduit transport level — no session hook
    },
  },
})

/** The wire carries strings. A bound that silently became `NaN` would be
 *  answered as "no points" — an empty chart rather than a bad request — so an
 *  unparseable one is undefined and takes the default. */
function num(v: unknown): number | undefined {
  if (v === undefined || v === null || v === '') return undefined
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}
