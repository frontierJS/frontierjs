// src/services/apps/apps.service.ts
// Apps — the deployable unit. Lives in an Environment, runs on one or more
// Servers.
//
// Mounted at /apps. `model: 'App'` derives validation from db/schema.lite.
//
// Custom methods, addressed the way DECISIONS.md settled — `POST /apps/:id`
// with `X-Service-Method`, never a path segment:
//   place · unplace — which machines the app runs on
//   attachChannel · detachChannel — which notification channels hear it crash (FJS-D2273)
//   logs           — what the container is saying, read through the executor
//   analytics      — what traffic its route took, counted off the machine's access log
//   liveCheck      — why it is not live: release, placement, then each hostname's zone, DNS and HTTPS
//   retryLive      — Caddy reloaded on every machine serving it, so a certificate in backoff is asked for now
//   restoreVolume  — an archive on the machine or a backup in a bucket, extracted into the app's data directory
//   restoreReplica — the app's databases out of its Litestream replica, at an instant
//   fromBlueprint  — an app made out of a catalog entry and its parameters
//   export         — the app as a `<slug>.blueprint.yml`, secrets blank (FJS-D2124)
//   publish        — a static build handed in, sent to the machine and released
//   mintDeployKey · importDockerfile — the machine's deploy key, and its clone's Dockerfile (FJS-D1555)
//   enablePushOn — deploy on push turned on, the one mint `enablePush` and `projects.fromRepo` share (FJS-D1558)
//   connectableAccounts · connectRepository — the key and the hook written at the forge (FJS-D1571)
//   connect        — an existing App's key and push minted and written at GitHub, through `connectToForge` (FJS-D2051)
//   readForgeDockerfile — the repository's Dockerfile now, public or through an account
//   readRepoDockerfile · dockerfileTemplate — the two seeds the create form offers
//   preview        — a Workbench branch's preview opened, frozen, thawed or retired, called by a peer (collection-level)
//   seedOwner      — the App's own @frontierjs/auth seed-login run in its live container, for a first owner (FJS-D2002, FJS-D2005)
//
// The table is `app`, not `service`. The old header here said "table name in
// DB: service (legacy — kept for migration continuity)"; that name was the
// exact overload vision.md §Vocabulary forbids and it is gone — Service is the
// API realm's noun. See db/README.md §Two renames.
//
// The hand-rolled WITH_ENV JOIN is replaced by `include: { environment: true }`.
// The relation is declared in the schema, so the join is derived rather than
// spelled out — and it returns a nested object instead of flattened
// `environment_name` / `environment_tier` columns.

import { randomBytes, randomUUID } from 'node:crypto'
import { Resolver } from 'node:dns/promises'
import { createService, NotFound, BadRequest, BadGateway, Conflict, parseWhere, $ } from '@frontierjs/junction'
import { normalizeOrderBy, type SortParam } from '@frontierjs/toolbelt/query'
import { LEVELS, AccessDeniedError } from '@frontierjs/litestone'
import { sessionScope, workspaceChannel, getPagination, WORKSPACE_QUERY } from '../../core/hooks.ts'
import { publishStatic, type PublishFile } from '../../domain/release/static-publish.ts'
import { frontsOf } from '../../domain/release/fronting.ts'
import { db, getScoped, removeScoped, restoreScoped, deriveSlug, narrowPatch, changesNothing, ws, actor,
         slugify, }
  from '../../core/resource.ts'
import { env }      from '../../core/env.ts'
import { notHub, refuseHubRemoval } from '../../domain/host/host-machine.ts'
import { mintPush } from '../../plugins/git-push.ts'
import { exportBlueprint } from '../../domain/blueprint/blueprint-export.ts'
import { interpolate, serviceHosts, DEFERRED_BUILTINS, hasDeferred, type Interpolation } from '../../domain/blueprint/interpolate.ts'
import type { BlueprintService } from '../../domain/blueprint/blueprint-reader.ts'
// The ONE definition of a certificate's condition, imported rather than
// recomputed: an include returns raw Domain rows, so without this the app
// detail screen received hostnames with no cert_status at all and every one of
// them rendered as "no certificate" — including the expired ones.
import { certStatusOf, toZone } from '../domains/domains.service.ts'
import { resolveExecutor, executorOn, isExecutor } from '../../providers/executor.ts'
import { sourceConnectorFor, RepoUnseen } from '../../providers/source/index.ts'
import type { SourceRepo } from '../../providers/source/index.ts'
import { sendVia }   from '../../providers/compute/accounts.ts'
import { targetFor } from '../../providers/compute/index.ts'
import type { ProviderKind } from '#db/schema.d.ts'
// The one reader of `App.source`. A service that parsed the blob itself would
// be the second, and the two would disagree the first time a kind was added.
import { parseAppSource, sourceKindOf, summarizeSource, describeSource, isGit, byteLength, DOCKERFILE_BYTES }
  from '../../domain/release/app-source.ts'
import { fjsDockerfileTemplate, readRepoDockerfile, forgeRepo, DOCKERFILE_PATHS } from '../../domain/release/dockerfile-template.ts'
import { runtimeColumnsOf, volumesProblem, CONTAINER_KINDS, servingAddresses, ingressStateOf } from '../../domain/release/runtime.ts'
import { containerName } from '@frontierjs/outpost/docker'
import { runLiveCheck } from '../../domain/release/live-check.ts'
import type { DnsAnswer, HttpsAnswer } from '../../domain/release/live-check.ts'
import { ingressRefusal } from '../edge/edge.service.ts'
import ingressDns from '../../jobs/ingress-dns.job.ts'
import { portHolders, serversOf, assertPortFree, allocatePort, withPortLock } from '../../domain/release/host-port.ts'
import { restoreSourceOf, volumesWire, VOLUME_RESTORE_TIMEOUT_MS } from '../../jobs/app-backup-run.job.ts'
import { cronProblem, syncAppBackupSchedule, syncAppDrillSchedule, syncAppCopySchedule } from '../../domain/job/job-schedule.ts'
import { unserveCopy } from '../../jobs/app-copy-refresh.job.ts'
import { syncReplicasOn, syncReplicasOf, replicaHolder, replicaOf, replicaDatabases } from '../../jobs/replicate-sync.job.ts'
import { openStudio as openStudioSession, closeStudio as closeStudioSessions } from '../../domain/studio/studio-sessions.ts'
import type { App }            from '@frontierjs/junction'
import { hasUnsettledSwap }     from '../../domain/release/release-record.ts'
import { keyScope } from '../../domain/api-key/scopes.ts'
import { previewSettings, previewLabelRefusal, openPreview, freezePreview, thawPreview, retirePreview }
  from '../../domain/workbench/workbench-preview.ts'
import type { PreviewSettings, Opened } from '../../domain/workbench/workbench-preview.ts'
import { replicaLag } from '../../domain/host/posture.ts'
import { ntfyAuthRefusal } from '../../push.ts'
import { syncManagedMonitor } from '../../domain/monitor/managed.ts'
import { outpostRouteId, trafficOf, unavailable, unavailableOf } from '../../domain/host/traffic.ts'

const _WITH_ENV = { environment: true }


/** A build is up to 24 MB written file by file; conduit's 10s default fails it mid-write. */

const ALPHANUMERIC       = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
const LOWER_ALPHANUMERIC = 'abcdefghijklmnopqrstuvwxyz0123456789'
const MEASURED_KINDS = new Set(['randomHex', 'randomAlphanumeric', 'randomBase64'])

/** A value for a parameter that says how to mint one: `length` CHARACTERS of
 *  the kind (`FJS-D2122`), where the retired `randomHex32` counted bytes and
 *  minted 64. `uuid` is its own length, so one given a length is refused
 *  rather than ignored. */
function mint(kind: string, length?: number | null): string {
  if (kind === 'uuid' || kind === 'ntfyToken') {
    if (length != null) throw new BadRequest(`The '${kind}' generator takes no length, and was given ${length}`)
    return kind === 'uuid' ? randomUUID() : `tk_${drawFrom(LOWER_ALPHANUMERIC, 29)}`
  }
  if (!MEASURED_KINDS.has(kind)) throw new BadRequest(`No generator named '${kind}'`)
  if (!Number.isInteger(length) || (length as number) < 1 || (length as number) > 256)
    throw new BadRequest(`The '${kind}' generator needs a length between 1 and 256 characters`)
  const n = length as number
  if (kind === 'randomHex')    return randomBytes(Math.ceil(n / 2)).toString('hex').slice(0, n)
  if (kind === 'randomBase64') return randomBytes(Math.ceil(n * 3 / 4)).toString('base64').slice(0, n)
  return drawFrom(ALPHANUMERIC, n)
}

/** `n` characters of `alphabet`. A byte at or above the largest multiple of
 *  the alphabet's size is redrawn: taking the remainder of every byte would
 *  make the first characters likelier. */
function drawFrom(alphabet: string, n: number): string {
  const ceiling = 256 - 256 % alphabet.length
  let out = ''
  while (out.length < n)
    for (const b of randomBytes(n - out.length + 8)) if (b < ceiling && out.length < n) out += alphabet[b % alphabet.length]
  return out
}

// The detail read. `domains` comes with the app because `App.domain` — one
// nullable string — is gone: a hostname is a row now, and an app with an apex
// and a www is the ordinary case rather than the case the column could not
// describe. Litestone batches an include into one `IN` per relation level, so
// this is a second query for the whole page, not one per app.
const WITH_DETAIL = { environment: true, domains: true }

export type MachineAnswer = { ok: true } | { ok: false, why: string }

/**
 * A server in the caller's workspace that can hold work. A destroyed server
 * still has a row, and placing on one produces a deployment that can never
 * resolve an executor. Asked before anything is written, so a caller making
 * several rows refuses the server before the first of them.
 */
export async function placeableServer(serverId: string) {
  const server = await db().server.findFirst({ where: { id: serverId, workspaceId: ws() } })
  if (!server) throw new NotFound(`Server '${serverId}' not found in this workspace`)
  if (['destroyed', 'stopped'].includes(server.status))
    throw new BadRequest(`Cannot place an app on a ${server.status} server`)
  return server
}

/**
 * One replica of an App on a server — `apps.place` and `projects.fromRepo`.
 * `AppServer` is `@@gate(2.8)`, a system context's to write, so the caller has
 * already proved it may see the App and the server; the replica stated wins,
 * otherwise the next free index, so placing twice adds a replica rather than
 * failing on the @@unique.
 *
 * The host port is picked here (`FJS-D1557`): a container App landing on its
 * first machine with none takes the lowest the machine publishes nothing on.
 * The number is plumbing between Caddy and the container that a person has no
 * way to know, and a typed one was graded by `docker run`, after the old
 * container was gone. A port the App already holds is checked, never moved.
 */
export async function placeApp(
  app: App,
  target: { id: string, kind: string, port?: number | null, replicaDestinationId?: string | null, groupId?: string | null, slug?: string | null },
  server: { id: string, name: string },
  stated?: number,
): Promise<void> {
  // Siblings reach each other over one machine's group network (FJS-D2531):
  // a sibling elsewhere would start healthy and resolve none of them.
  if (target.groupId) {
    const siblings = await db().app.findMany({ where: { groupId: target.groupId, id: { not: target.id } }, select: { id: true, slug: true } })
    const elsewhere = siblings.length ? await db().appServer.findFirst({
      where:   { appId: { in: siblings.map((a: any) => a.id) }, serverId: { not: server.id } },
      include: { server: true },
    }) : null
    if (elsewhere) {
      const holder = siblings.find((a: any) => a.id === elsewhere.appId)?.slug
      throw new BadRequest(`${target.slug ?? 'This app'} is in a group with ${holder}, which is placed on '${elsewhere.server?.name}', and siblings share one machine — place it on '${elsewhere.server?.name}'`)
    }
  }
  const existing = await db().appServer.findMany({ where: { appId: target.id, serverId: server.id } })
  const replicaIndex = stated ?? existing.reduce((n: number, p: any) => Math.max(n, p.replicaIndex + 1), 0)
  if (existing.some((p: any) => p.replicaIndex === replicaIndex))
    throw new BadRequest(`Replica ${replicaIndex} of this app is already on '${server.name}'`)

  // Pick, write and place under one lock: the port is only taken once the
  // App's own row says so, and the next allocation reads that row (`FJS-3884`).
  await withPortLock(server.id, async () => {
    if (target.port == null && CONTAINER_KINDS.has(target.kind))
      await db().app.update({ where: { id: target.id }, data: { port: await allocatePort(server.id, target.id) } })

    await $.db.asSystem().appServer.create({
      data: { appId: target.id, serverId: server.id, replicaIndex, status: 'unknown' },
    })
  })
  if (target.replicaDestinationId) await syncReplicasOn(app, [server.id])
}

/** A sibling's `depends_on` is the one place a group says what breaks
 *  without this App (`FJS-D2533`). Deleting it is still the caller's call, so
 *  the refusal asks for the App's slug typed back as `?confirm=`, the
 *  friction a machine's destroy asks for. */
async function refuseBreakingSibling(target: Record<string, any>): Promise<void> {
  if (!target.groupId || !target.composeService) return
  const group = await db().app.findMany({ where: { groupId: target.groupId }, select: { id: true, slug: true, dependsOn: true } })
  const dependents = group.filter((a: any) => a.id !== target.id && (a.dependsOn ?? []).includes(target.composeService))
  if (!dependents.length || ($.reserved as Record<string, unknown>)?.confirm === target.slug) return
  throw new Conflict(`${dependents.map((a: any) => a.slug).join(', ')} ${dependents.length === 1 ? 'depends' : 'depend'} on ${target.slug} (service '${target.composeService}') and would lose it — `
    + `send confirm=${target.slug} to delete it anyway`)
}

/** An SSH public key as a machine reports one. Never trusted further than
 *  that: a value carrying a private block is refused rather than shown. */
export function asPublicKey(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const key = raw.trim()
  if (key.length > 4096 || /PRIVATE/i.test(key)) return null
  return /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)) [A-Za-z0-9+/=]+( [^\n]*)?$/.test(key) ? key : null
}

/**
 * Turn deploy-on-push on for an App and mint both credentials (FJS-D884):
 * what `enablePush` does and what `projects.fromRepo` does for an App born
 * with a server (FJS-D1558). The one mint, so a second door never reaches a
 * row the first one cannot rotate. The caller has already read the App as
 * the actor, so the row is written as the system here.
 */
export async function enablePushOn(appId: string): Promise<{ url: string, tokenUrl: string, secret: string, token: string }> {
  const { secret, token, tokenHash } = mintPush()
  await $.db.asSystem().app.update({
    where: { id: appId },
    data:  { isDeployedOnPush: true, pushSecret: secret, pushTokenHash: tokenHash, pushActorId: actor() },
    system: ['isDeployedOnPush', 'pushSecret', 'pushTokenHash', 'pushActorId'],
  })
  const base = `${env.FRONTIER_API_URL.replace(/\/$/, '')}/hooks/git/${appId}`
  return { url: base, tokenUrl: `${base}/${token}`, secret, token }
}

type SourceAccount = { id: string, name: string }

/** The workspace's accounts at a forge, in name order, read as the CALLER:
 *  `Secret` is `@@gate(5)`, so a member below administrator finds none rather
 *  than using a token they cannot see. */
async function workspaceAccounts(kind: ProviderKind): Promise<SourceAccount[]> {
  try {
    return await db().secret.findMany({
      where:   { kind: 'providerKey', providerKind: kind },
      select:  { id: true, name: true },
      orderBy: { name: 'asc' },
    })
  } catch (err) {
    if (!(err instanceof AccessDeniedError)) throw err
    return []
  }
}

/**
 * The workspace's accounts at a forge that still answer it. None refuses: a
 * revoked token is found before a row is written, not after the App exists.
 */
export async function connectableAccounts(app: App, kind: ProviderKind): Promise<SourceAccount[]> {
  const connector = sourceConnectorFor(kind)!
  const rows = await workspaceAccounts(kind)
  if (!rows.length)
    throw new BadRequest(`No ${connector.label} account to connect with — an administrator adds a token under Secrets`)

  const live: SourceAccount[] = []
  for (const a of rows) {
    try {
      if (await connector.verify(sendVia(app, targetFor(kind, a.id)))) live.push(a)
    } catch (err) {
      throw new BadGateway(`${connector.label} could not be asked: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  if (!live.length)
    throw new BadRequest(`${connector.label} refused ${rows.map(a => `'${a.name}'`).join(', ')} — revoked or expired; paste a new token on the account`)
  return live
}

/**
 * Write the deploy key and the push hook at the forge, with the first account
 * the repository is visible to (a fine-grained token sees only the
 * repositories it was given). Never throws: the App already exists, so a
 * refusal is the answer's note and the panel falls back to the values a person
 * adds by hand.
 */
export async function connectRepository(
  app: App, kind: ProviderKind, accounts: SourceAccount[], repo: SourceRepo,
  want: { key?: { title: string, key: string } | null, hook?: { url: string, secret: string } | null },
): Promise<{ account: string | null, key: boolean, hook: boolean, note?: string }> {
  const connector = sourceConnectorFor(kind)!
  let unseen = ''
  for (const a of accounts) {
    const send = sendVia(app, targetFor(kind, a.id))
    const done = { account: a.name, key: false, hook: false }
    try {
      if (want.key)  { await connector.setDeployKey(send, repo, want.key); done.key = true }
      if (want.hook) { await connector.setPushHook(send, repo, want.hook); done.hook = true }
      return done
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (err instanceof RepoUnseen && !done.key) { unseen = message; continue }
      return { ...done, note: message }
    }
  }
  return { account: null, key: false, hook: false, note: accounts.length > 1 ? `${unseen} (asked ${accounts.length} accounts)` : unseen }
}

/**
 * An App on a machine given its deploy key and its push, both written at the
 * forge when an account was found: `projects.fromRepo` for the App it just
 * placed and `apps.connect` for one that already exists (FJS-D2051), so a
 * second environment of one repository is connected the way its first was.
 * Push already on keeps its hook (FJS-D2052): the secret and token do not read
 * back, and minting new ones breaks every other sender of the old hook.
 */
export async function connectToForge(
  app: App, target: { id: string, slug: string, isDeployedOnPush?: boolean | null },
  how: { serverId?: string, at: SourceRepo | null, accounts: SourceAccount[], push: boolean },
): Promise<{
  deployPublicKey: string | null, push: Awaited<ReturnType<typeof enablePushOn>> | null,
  connected: Awaited<ReturnType<typeof connectRepository>> | null, notes: string[],
}> {
  const notes: string[] = []
  const minted = await mintDeployKey(app, target.id, how.serverId)
  if (minted.note) notes.push(minted.note)
  const push = how.push && !target.isDeployedOnPush ? await enablePushOn(target.id) : null
  if (how.push && target.isDeployedOnPush)
    notes.push('Deploy on push was already on, so its webhook was left as it is — Rotate keys makes a new secret to add by hand')

  let connected: Awaited<ReturnType<typeof connectRepository>> | null = null
  if (how.at && how.accounts.length && (minted.deployPublicKey || push)) {
    connected = await connectRepository(app, 'github', how.accounts, how.at, {
      key:  minted.deployPublicKey ? { title: `Basecamp ${target.slug}`, key: minted.deployPublicKey } : null,
      hook: push ? { url: push.url, secret: push.secret } : null,
    })
    if (connected.note) notes.push(connected.note)
  }
  return { deployPublicKey: minted.deployPublicKey, push, connected, notes }
}

/**
 * The repository's Dockerfile at its branch as the forge holds it now: the
 * public raw read, then each account in name order until one sees the
 * repository (`connectRepository`'s rule). `fromRepo`'s seed and
 * `importDockerfile` both ask here, so the create form and the editor read one
 * repository one way. Never throws: a token refused or a forge unreachable is
 * the note, and the caller falls back to blank or to the machine's clone.
 */
export async function readForgeDockerfile(
  app: App, { repo, branch }: { repo: string, branch?: string | null },
): Promise<{ path: string, content: string } | { note: string | null }> {
  const open = await readRepoDockerfile({ repo, branch })
  if (open) return open
  const at = forgeRepo(repo)
  const connector = sourceConnectorFor(at?.forge as ProviderKind)
  if (!at || !connector) return { note: null }

  const accounts = await workspaceAccounts(connector.kind)
  let note: string | null = null
  for (const a of accounts) {
    try {
      const found = await connector.readFile(sendVia(app, targetFor(connector.kind, a.id)), at, { paths: DOCKERFILE_PATHS, ref: branch })
      if (!found) return { note: `${connector.label} holds no ${DOCKERFILE_PATHS.join(' or ')} in ${at.owner}/${at.name}${branch ? ` at ${branch}` : ''}` }
      if (!found.content.trim()) return { note: `${found.path} in ${at.owner}/${at.name} is empty` }
      if (byteLength(found.content) > DOCKERFILE_BYTES) return { note: `${found.path} is over the ${DOCKERFILE_BYTES}-byte limit` }
      return found
    } catch (err) {
      // A token refused here is passed over as an unseen repository is: a
      // workspace's other account may hold the grant this one lacks.
      note = err instanceof Error ? err.message : String(err)
    }
  }
  return { note: note && accounts.length > 1 ? `${note} (asked ${accounts.length} accounts)` : note }
}

/**
 * Ask the machine holding this App for its deploy key and write the public
 * half (FJS-D1555). The machine makes the key on first ask and answers the
 * same one after. A machine that is offline, a stub, or an Outpost too old to
 * know the route leaves the column as it was and says why: the key is shown
 * for a person to add at the forge, and an App with none yet is still an App.
 */
export async function mintDeployKey(app: App, appId: string, serverId?: string): Promise<{ deployPublicKey: string | null, note?: string }> {
  const executor = serverId ? await executorOn(app, serverId) : await resolveExecutor(app, appId)
  if (!isExecutor(executor)) return { deployPublicKey: null, note: executor.reason }
  if (executor.kind === 'stub') return { deployPublicKey: null, note: 'stub executor — no machine made a deploy key' }

  const reply = await executor.call('/deploy-key', { app_id: appId })
  if (reply.error) return { deployPublicKey: null, note: `The machine made no deploy key: ${reply.error.message}` }
  const key = asPublicKey(reply.data?.public_key)
  if (!key || reply.data?.app_id !== appId) return { deployPublicKey: null, note: 'The machine answered without a public key for this app' }

  await $.db.asSystem().app.update({
    where: { id: appId }, data: { deployPublicKey: key }, system: ['deployPublicKey'],
  })
  return { deployPublicKey: key }
}

/**
 * An App off its machine — the one owner of *deleting an app retires it*.
 * Neither kind stops on its own. Files go on serving their last release at
 * their own address, and a container is started `unless-stopped` with a Caddy
 * route in front of it — a row removed from a console and an app still on the
 * internet. A machine that cannot be reached does not block the delete: the
 * row is the operator's decision and the retire is best effort, said in the
 * log rather than swallowed, and in the answer for a caller that has to act
 * on it. Marked stopped as well: a deleted app that still reads "running"
 * keeps showing up as live in any status rollup, and a restored one is not
 * on the machine until it is released again.
 */
export async function retireFromMachine(app: App, target: { id: string, slug: string, source: unknown }): Promise<MachineAnswer> {
  await db().app.update({ where: { id: target.id }, data: { status: 'stopped' }, system: ['status'] })
  const executor = await resolveExecutor(app, target.id)
  if (!isExecutor(executor)) {
    app.logger.warn(`app ${target.id} deleted with no machine to retire it from: ${executor.reason}`)
    return { ok: false, why: executor.reason }
  }
  const reply = sourceKindOf(target.source) === 'inline'
    ? await executor.call('/static/retire', { app_id: target.id, slug: target.slug })
    : await executor.call('/stop', { app_id: target.id })
  if (!reply.error) return { ok: true }
  app.logger.warn(`app ${target.id} deleted, but the machine still serves it: ${reply.error.message}`)
  return { ok: false, why: reply.error.message }
}

/**
 * Every live App in these Environments, retired before a parent's delete
 * cascades to them. `@@softDelete(cascade)` stamps the rows and sends nothing
 * (`FJS-2536`); the cascade, not `apps.remove`, stays the delete, so restoring
 * the parent brings its Apps back with it.
 */
export async function retireAppsIn(app: App, environmentIds: string[]): Promise<{ id: string, machine: MachineAnswer }[]> {
  if (!environmentIds.length) return []
  const live = await db().app.findMany({ where: { environmentId: { in: environmentIds } }, select: { id: true, slug: true, source: true } })
  const out: { id: string, machine: MachineAnswer }[] = []
  for (const target of live) out.push({ id: target.id, machine: await retireFromMachine(app, target) })
  return out
}

/**
 * Tell the zone these Apps are gone, after the delete that stamped them. Each
 * Domain of theirs -- the ones the cascade just stamped and the ones deleted
 * earlier -- goes through the `domain:dns` job, whose `unpush` removes the
 * Domain's own CNAME and, the App being deleted, the App's ingress record.
 * `@@softDelete(cascade)` stamps rows and dispatches nothing, and a job
 * dispatched before the stamp would read a live Domain and push it again.
 */
export async function unpublishAppsIn(appIds: string[]): Promise<void> {
  if (!appIds.length) return
  const domains = await db().domain.findMany({
    where: { appId: { in: appIds } }, withDeleted: true, select: { id: true, appId: true, version: true },
  }) as { id: string, appId: string, version: number }[]
  for (const d of domains) await toZone(d.id, `${d.version}:app-removed`)
  // An App with no Domain has no `domain:dns` to carry its delete: `ingress:dns`
  // removes its record (`FJS-4061`).
  const held = new Set(domains.map(d => d.appId))
  for (const id of appIds.filter(id => !held.has(id)))
    await $.app.jobs.dispatch(ingressDns, { appId: id }, { id: `ingress:${id}:removed` })
}

/**
 * `source` and `kind` are one decision, so they are checked together.
 *
 * An inline app has no image and no container — its release is files behind
 * a web server — and `AppKind` already has the word for that. Letting the two
 * disagree would produce an app whose deploy pipeline is the container one
 * and whose bytes are an HTML file, which fails four steps in with a docker
 * error about an image nobody named.
 *
 * The parse REWRITES `data.source`: what gets stored is the normalized shape,
 * never the payload, so an unknown key cannot ride into the column and be
 * read back later as though something had meant it.
 */
function checkSource(data: Record<string, unknown>, current?: Record<string, unknown>) {
  const source = 'source' in data ? parseAppSource(data.source) : null
  if ('source' in data) data.source = source ?? {}

  const kind = 'source' in data ? source?.kind : sourceKindOf(current?.source)
  const appKind = (data.kind ?? current?.kind ?? 'container') as string
  if (kind === 'inline' && appKind !== 'static')
    throw new BadRequest(
      `An inline source is served as files, so this app's kind must be 'static' — it is '${appKind}'`)
}

/** A stored source re-read. A row saved before the repo check (`FJS-3842`)
 *  refuses here, and nobody is re-saving it, so the refusal names the App and
 *  where the fix is rather than echoing a bare 'source.repo must be…'
 *  (`FJS-D1804`). */
function storedSource(app: { name?: unknown, source?: unknown }): ReturnType<typeof parseAppSource> {
  try {
    return parseAppSource(app.source)
  } catch (err) {
    if (!(err instanceof BadRequest)) throw err
    throw new BadRequest(
      `App '${app.name}' has a stored repo that is not a git URL (${err.message}) — set the repo to a git URL in the App's source settings`)
  }
}

/** A health path is asked of the port the release publishes, so one with
 *  no port could only fail — after the old container is already gone. */
function checkRuntime(data: Record<string, unknown>, current?: Record<string, unknown>) {
  const path = 'healthCheck' in data ? data.healthCheck : current?.healthCheck
  const port = 'port' in data ? data.port : current?.port
  if (path != null && port == null)
    throw new BadRequest(`A health check is asked of the published port, so '${path}' needs a port`)
  if ('volumePath' in data || 'extraVolumes' in data) {
    const problem = volumesProblem(
      'volumePath' in data ? data.volumePath : current?.volumePath,
      'extraVolumes' in data ? data.extraVolumes : current?.extraVolumes)
    if (problem) throw new BadRequest(problem)
  }
}

/**
 * The app's schedules (`IDEAS/backups.md` 1.6, 3.3). An expression the clock cannot
 * hold is refused BEFORE the write, as `hubConfig.save` does, so a stored
 * schedule always registers; the bucket is read in the caller's scope, so
 * another workspace's row is refused by name and never pointed at. A replica
 * destination is one replica's (`FJS-D1505`), so one already held is refused
 * naming who holds it.
 */
async function checkBackup(data: Record<string, unknown>, selfId?: string): Promise<void> {
  for (const key of ['backupCron', 'drillCron']) {
    const problem = typeof data[key] === 'string' && cronProblem(data[key] as string)
    if (problem) throw new BadRequest(`${key}: ${problem}`)
  }
  for (const key of ['backupDestinationId', 'replicaDestinationId']) {
    const id = data[key]
    if (typeof id === 'string' && !await db().backupDestination.exists({ where: { id } }))
      throw new BadRequest(`No backup destination '${id}'`)
  }
  if (typeof data.replicaDestinationId === 'string') {
    const holder = await replicaHolder($.app, data.replicaDestinationId)
    if (holder && 'hub' in holder)
      throw new Conflict('That destination replicates Basecamp\'s own database; give this app a destination of its own')
    if (holder && holder.app.id !== selfId)
      throw new Conflict(`That destination replicates '${holder.app.slug}'; give this app a destination of its own`)
  }
}

/**
 * What a machine fetches one of the app's backups by: a GET minted for its
 * object key, and the digest recorded when it was taken. A backup whose upload
 * failed is a path on the machine it was taken on, under the backup directory
 * rather than the restore one, so it is refused here naming where it is.
 */
async function backupSource(appId: string, backupId: string): Promise<{ url: string; sha256: string; per_file?: true }> {
  return restoreSourceOf($.app, appId, backupId)
}

/** The post-restore offer (`domain/backup/found-replicas.ts`) is answered. */
async function clearFound(id: string) {
  await $.db.asSystem().app.update({
    where: { id }, data: { replicaFoundAt: null, replicaSyncedAt: null },
    system: ['replicaFoundAt', 'replicaSyncedAt'],
  })
}

async function assertEnvironmentInWorkspace(environmentId: string) {
  const env = await db().environment.findFirst({ where: { id: environmentId, workspaceId: ws() } })
  if (!env) throw new NotFound(`Environment '${environmentId}' not found in this workspace`)
}

// The detail read, shared by `get` and by every custom method that changes
// the app's topology. A method that answered a bare row instead would hand
// the screen a record with no `placement` key, and a client assigning that
// over what it is rendering loses the section it just edited.
async function detail(id: string) {
  const row = await db().app.findFirst({
    where:   { id, workspaceId: ws() },
    // The project too, for the screen's breadcrumb — an app's address is
    // project, then environment, and the list read has no use for it.
    include: { ...WITH_DETAIL, environment: { include: { project: true } } },
  })
  if (!row) throw new NotFound(`App '${id}' not found`)

  // What the detail screen needs and a list does not: where the replicas
  // landed, what has been released, what runs on a schedule and where a
  // crash pages. The
  // reads here rather than a round trip each from the browser — the screen
  // is one question ("what is this app doing"), so it is one request.
  const [placement, deployments, jobs, crashLinks] = await Promise.all([
    db().appServer.findMany({ where: { appId: row.id }, include: { server: true } }),
    // Columns, not the row. `configSnapshot` holds an inline app's whole
    // source, so ten releases of a pasted page is ten copies of it on a
    // request that draws a ten-line table.
    db().deployment.findMany({
      where:   { appId: row.id },
      select:  { id: true, status: true, trigger: true, queuedAt: true, finishedAt: true,
                 durationMs: true, commitSha: true, commitMessage: true, branch: true,
                 commitAuthor: true, builtImage: true, toImage: true, previousDeploymentId: true },
      orderBy: { queuedAt: 'desc' },
      limit:   10,
    }),
    db().job.findMany({ where: { appId: row.id }, orderBy: { createdAt: 'desc' }, limit: 10 }),
    db().appChannel.findMany({ where: { appId: row.id }, include: { channel: true }, orderBy: { createdAt: 'asc' } }),
  ])
  const unsettled = await hasUnsettledSwap($.app, deployments[0] && { ...deployments[0], appId: row.id })
  const drills = await lastDrills(row.id)
  // What `fli basecamp:deploy`'s preflight picks this App's host port around.
  const holders = await portHolders([...new Set<string>(placement.map((p: any) => p.serverId))], row.id)

  return {
    ...row,
    domains: (row.domains ?? []).map((d: Record<string, unknown>) => ({ ...d, ...certStatusOf(d as never) })),
    sourceLabel: describeSource(row.source),
    // Each machine's Litestream reading for THIS app; the rest of that
    // reading names other apps on the machine and stays off this answer.
    placement: placement.map(({ server, ...p }: any) => {
      const { replication, ...rest } = server ?? {}
      return { ...p, server: server ? rest : server,
        replication: row.replicaDestinationId ? replicaLag(replication, row.id, Date.now()) : null,
        drill: drills.get(p.serverId) ?? null }
    }),
    // The newest alone: it is the one row a rollback is offered on.
    recent_deployments: deployments.map((d: any, i: number) => i ? d : { ...d, hasUnsettledSwap: unsettled }),
    jobs,
    // Named columns: this answer is announced to the workspace on an attach,
    // and a channel's config is the Channels screen's to show.
    crashChannels: crashLinks.filter((l: any) => l.channel).map(({ channel: c, channelId }: any) =>
      ({ channelId, name: c.name, kind: c.kind, isActive: c.isActive })),
    portsTaken: [...new Set(holders.map(h => h.port))].sort((a, b) => a - b),
    ingress: await ingressStateOf(db(), row.id),
    // What `fli deploy` releases beside this App (`FJS-D1981`).
    fronts: sourceKindOf(row.source) === 'inline' ? [] : await frontsOf(db(), row),
  }
}

// The newest finished drill on each machine (`FJS-D1525`). `AppDrill` reads at
// viewer (`FJS-D2070`); a caller below that gets no badge rather than a failed read.
async function lastDrills(appId: string): Promise<Map<string, unknown>> {
  const latest = new Map<string, unknown>()
  try {
    const rows = await db().appDrill.findMany({
      where:   { appId, status: { in: ['success', 'failed'] } },
      select:  { id: true, serverId: true, status: true, error: true, finishedAt: true },
      orderBy: { createdAt: 'desc' },
      limit:   20,
    })
    for (const r of rows as { serverId: string }[]) if (!latest.has(r.serverId)) latest.set(r.serverId, r)
  } catch (err) {
    if (!(err instanceof AccessDeniedError)) throw err
  }
  return latest
}

/**
 * The value each of a blueprint's parameters takes. A blank field falls back
 * to the blueprint's default, then to a minted value for a param that says how
 * to mint one; a required param with none of the three is refused by label.
 * A param is an input to `environment` and `image`, never a Variable itself
 * (`FJS-D2157`).
 */
function paramValues(params: any[], values: Record<string, unknown>) {
  const known   = new Set(params.map(p => p.key))
  const unknown = Object.keys(values).filter(k => !known.has(k))
  if (unknown.length)
    throw new BadRequest(`This blueprint takes no parameter named ${unknown.map(k => `'${k}'`).join(', ')}`)

  const out: Array<{ key: string; value: string; isSecret: boolean }> = []
  const missing: string[] = []
  for (const p of params) {
    const given = values[p.key]
    if (given != null && typeof given !== 'string')
      throw new BadRequest(`'${p.key}' must be text`)
    const value = (given as string | undefined)?.trim()
      || p.defaultValue
      || (p.generate ? mint(p.generate, p.generateLength) : '')
    if (!value) { if (p.isRequired) missing.push(p.label); continue }
    if (p.validRegex && !patternOf(p).test(value))
      throw new BadRequest(`'${p.key}' must match the pattern ${p.validRegex}`)
    out.push({ key: p.key, value, isSecret: Boolean(p.isSecret) })
  }
  if (missing.length) throw new BadRequest(`Required: ${missing.join(', ')}`)
  return out
}

/** A param's `validRegex`, compiled — a row the catalog stored badly is
 *  refused by name rather than as a 500. */
function patternOf(p: { key: string, validRegex: string }): RegExp {
  try { return new RegExp(p.validRegex) }
  catch { throw new BadRequest(`'${p.key}' has a validRegex that is not a regular expression: ${p.validRegex}`) }
}

/**
 * The blueprint's `environment` (`FJS-D2140`), interpolated: one variable per
 * key, written as a secret when a secret param's value went into it, and none
 * for a key whose value comes out empty — an optional param left blank is
 * absent from the container, not set to ''. These are the app's only
 * variables (`FJS-D2157`).
 */
const GROUP_COLUMNS = ['blueprintId', 'groupId', 'composeService', 'dependsOn']

/** A sibling App's slug: the service's name under the slug the group was given,
 *  so CapRover's `plausible-postgres` beside `plausible`, deployed as `stats`, is `stats-postgres`. */
function siblingSlug(slug: string, mainService: string, service: string): string {
  const rest = service.startsWith(`${mainService}-`) ? service.slice(mainService.length + 1) : service
  return slugify(`${slug}-${rest}`).slice(0, 64)
}

async function writeVariables(tx: any, environmentId: string, appId: string, variables: { key: string, value: string, isSecret: boolean }[]) {
  for (const p of variables)
    await tx.variable.create({
      data: { environmentId, appId, key: p.key, isSecret: p.isSecret,
              ...(p.isSecret ? { secretValue: p.value } : { value: p.value }) },
    })
}

function environmentValues(environment: unknown, scope: Interpolation) {
  if (environment == null) return []
  if (typeof environment !== 'object' || Array.isArray(environment))
    throw new BadRequest('The blueprint\'s `environment` must be an object of key → value')
  return Object.entries(environment as Record<string, unknown>).map(([key, raw]) => {
    if (raw != null && typeof raw !== 'string' && typeof raw !== 'number' && typeof raw !== 'boolean')
      throw new BadRequest(`The blueprint's environment value for '${key}' must be text`)
    const out = { key, ...interpolate(raw == null ? '' : String(raw), `The environment value for '${key}'`, scope) }
    // A release fills these from plain values only (`snapshotVariables`).
    if (out.isSecret && hasDeferred(out.value))
      throw new BadRequest(`The environment value for '${key}' puts a secret beside BLUEPRINT_HOST or BLUEPRINT_URL, and a release cannot fill those inside a secret`)
    return out
  }).filter(v => v.value !== '')
}

// ─── liveCheck's two lookups ─────────────────────────────────────────────
// What the public internet says about a hostname, asked from Basecamp's own
// network through resolvers it does not run: the machine's resolver would
// answer from its own cache or its own hosts file, which is the one place a
// record that the world cannot see still resolves.
const PUBLIC_RESOLVERS = ['1.1.1.1', '8.8.8.8']

async function publicLookup(hostname: string): Promise<DnsAnswer> {
  const resolver = new Resolver({ timeout: 5000, tries: 1 })
  resolver.setServers(PUBLIC_RESOLVERS)
  try {
    return { addresses: await resolver.resolve4(hostname) }
  } catch (err: any) {
    // NODATA is a name with no A record: as much "nothing points here" as a
    // name that does not exist.
    if (err?.code === 'ENOTFOUND' || err?.code === 'ENODATA') return { nxdomain: true }
    return { error: String(err?.code ?? err?.message ?? err) }
  }
}

async function httpsRoot(hostname: string): Promise<HttpsAnswer> {
  try {
    const res = await fetch(`https://${hostname}/`, { redirect: 'manual', signal: AbortSignal.timeout(8000) })
    await res.body?.cancel()
    return { status: res.status }
  } catch (err: any) {
    const code = err?.code ?? err?.cause?.code
    return { error: `${err?.message ?? err}${code ? ` (${code})` : ''}` }
  }
}

/** The chain `liveCheck` answers and `retryLive` reruns. */
async function liveCheckOf(target: { id: string }) {
  const [release, addresses, ingress, domains] = await Promise.all([
    db().deployment.findFirst({ where: { appId: target.id }, select: { status: true }, orderBy: { queuedAt: 'desc' } }),
    servingAddresses($.app.db!, target.id),
    ingressRefusal(),
    db().domain.findMany({
      where:   { appId: target.id },
      select:  { hostname: true, redirectTo: true, isProxied: true, isPrimary: true },
      orderBy: { hostname: 'asc' },
    }),
  ])

  return runLiveCheck({
    release,
    addresses,
    ingress,
    hosts: (domains as Array<{ hostname: string; redirectTo: string | null; isProxied: boolean }>).map(d => ({
      hostname:   d.hostname,
      redirectTo: d.redirectTo,
      isProxied:    d.isProxied,
      dns:        () => publicLookup(d.hostname),
      https:      () => httpsRoot(d.hostname),
    })),
  })
}

// A reload's certificate lands a few seconds after it; up to twenty seconds is
// waited before the check is answered as it stands.
const RETRY_LIVE_POLLS  = 4
const RETRY_LIVE_GAP_MS = 5000

const httpsFailing = (check: { hosts: { steps: { key: string; status: string }[] }[] }) =>
  check.hosts.some(h => h.steps.some(s => s.key === 'https' && s.status === 'fail'))

// ─── preview ─────────────────────────────────────────────────────────────
// The Basecamp half of a Workbench preview, over the wire (`FJS-D1188`). The
// body is `{ action, settings, branch?, opened? }`; each action is the
// function of that name in domain/workbench/workbench-preview.ts.

const PREVIEW_ACTIONS = ['open', 'freeze', 'thaw', 'retire'] as const
type PreviewAction = typeof PREVIEW_ACTIONS[number]

const text = (v: unknown, what: string): string => {
  if (typeof v !== 'string' || !v.trim()) throw new BadRequest(`${what} is required`)
  return v.trim()
}

function openBranch(raw: unknown): { slug: string, branch: string, port: number } {
  const b = (raw ?? {}) as Record<string, unknown>
  const slug = text(b.slug, 'branch.slug')
  const refused = previewLabelRefusal(slug)
  if (refused) throw new BadRequest(refused)
  const port = Number(b.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new BadRequest('branch.port is the dev server\'s port, 1–65535')
  return { slug, branch: text(b.branch, 'branch.branch'), port }
}

function frozenBranch(raw: unknown): { path: string, branch: string, appId: string } {
  const b = (raw ?? {}) as Record<string, unknown>
  return { path: text(b.path, 'branch.path'), branch: text(b.branch, 'branch.branch'), appId: text(b.appId, 'branch.appId') }
}

function openedOf(raw: unknown): Opened {
  const o = (raw ?? {}) as Record<string, unknown>
  return { ...o, environmentId: text(o.environmentId, 'opened.environmentId'), appId: text(o.appId, 'opened.appId') } as Opened
}

/** The parser shapes the settings; whether they name this workspace's rows is
 *  read here, through the caller's client, so another tenant's project is
 *  one this caller cannot find. */
async function assertPreviewTargets(settings: PreviewSettings): Promise<void> {
  if (!(await db().project.findFirst({ where: { id: settings.projectId }, select: { id: true } })))
    throw new BadRequest(`settings.projectId '${settings.projectId}' is not a project in this workspace`)
  if (settings.serverId && !(await db().server.findFirst({ where: { id: settings.serverId }, select: { id: true } })))
    throw new BadRequest(`settings.serverId '${settings.serverId}' is not a machine in this workspace`)
}

async function preview(body: Record<string, unknown>): Promise<unknown> {
  const action = body.action as PreviewAction
  if (!PREVIEW_ACTIONS.includes(action)) throw new BadRequest(`action must be one of ${PREVIEW_ACTIONS.join(', ')}`)
  // Freeze builds the worktree, so its checkout is a path on this machine and
  // its web/ is checked; the other three never read the checkout.
  const branch   = action === 'freeze' ? frozenBranch(body.branch) : null
  const settings = previewSettings(body.settings, branch ? branch.path : null)
  if ('refused' in settings) throw new BadRequest(settings.refused)
  await assertPreviewTargets(settings)

  if (action === 'open')   return openPreview($.app, settings, openBranch(body.branch))
  if (action === 'freeze') return freezePreview($.app, settings, branch!)
  if (action === 'thaw')   return thawPreview($.app, settings, openedOf(body.opened))
  return retirePreview($.app, openedOf(body.opened))
}

// ─── seedOwner ───────────────────────────────────────────────────────────
// Outpost's `/exec` runs a host shell as root, so the caller names only an
// email and a password and every word of the command is fixed here.

/** The login upsert every App's image carries in its own `@frontierjs/auth`
 *  (`FJS-D2005`): vendored by `fli make:deploy`'s image, linked by the template's. */
export const SEED_LOGIN_ENTRY = 'node_modules/@frontierjs/auth/seed-login.ts'
const SEED_OWNER_TIMEOUT_S = 120
// The two answers the command gives before the entry runs, told apart from its own exits.
const NO_RUNNING_CONTAINER = 3
const NO_SEED_ENTRY = 4
const EMAIL = /^[^\s@'"\\-][^\s@'"\\]{0,252}@[^\s@'"\\]+\.[^\s@'"\\]+$/

const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

// A refusal could echo its input, and a machine's error is read on a screen.
const scrub = (text: string, password: string) => text.split(password).join('[redacted]')

function seedOwnerInput(raw: unknown): { email: string, password: string } {
  const data = (raw ?? {}) as Record<string, unknown>
  const email = typeof data.email === 'string' ? data.email.trim() : ''
  if (!EMAIL.test(email)) throw new BadRequest('email is an address, with no quote, backslash or leading dash')
  const password = data.password
  // A control character is a password no login form can type back.
  if (typeof password !== 'string' || password.length < 12 || password.length > 256 || [...password].some(c => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f))
    throw new BadRequest('password is 12 to 256 printable characters')
  return { email, password }
}

/** The host command `/exec` runs: the live container checked, its seed entry
 *  checked, then the entry with the login as JSON on its stdin. `printf` is a
 *  shell builtin, so the password is in no process's argv on the machine or in
 *  the container -- only in the `sh -c` string Outpost runs, which it keeps out
 *  of its journal (`FJS-4083`). */
export function seedOwnerCommand(container: string, email: string, password: string): string {
  const c = shQuote(container)
  const input = shQuote(JSON.stringify({ email, password, role: 'admin' }))
  return [
    `docker inspect --type container --format '{{.State.Running}}' ${c} 2>/dev/null | grep -qx true || exit ${NO_RUNNING_CONTAINER}`,
    `docker exec ${c} test -f /app/${SEED_LOGIN_ENTRY} || exit ${NO_SEED_ENTRY}`,
    `printf '%s' ${input} | docker exec -i -w /app ${c} bun ${SEED_LOGIN_ENTRY}`,
  ].join('; ')
}

/** The slugs Outpost spells an App's container from, read the way the release
 *  sent them (`deployment-run.job.ts` `containerSlugs`). */
async function containerSlugsOf(target: { name: string, environmentId?: string | null, slug: string }) {
  const env     = target.environmentId ? await db().environment.findFirst({ where: { id: target.environmentId } }) : null
  const project = env?.projectId ? await db().project.findFirst({ where: { id: env.projectId } }) : null
  if (!env?.slug || !project?.slug) throw new BadRequest(`App '${target.name}' has no Environment and Project to name its container by`)
  return { project: project.slug as string, environment: env.slug as string, appSlug: target.slug }
}

export default createService({
  name:  'apps',
  scope: keyScope('apps'),
  model: 'App',
  paginate: { default: 20, max: 200 },
  // The whole surface. `place` and `unplace` write AppServer as the app, which
  // is `@@gate(2.8)`, so the level is stated here rather than read off it.
  methods: [
    'find', 'get', 'aggregate', 'create', 'update', 'patch', 'remove', 'restore',
    // Writes nothing, so a key that may only read Apps may read what one prints.
    { method: 'logs', read: true },
    // A read that names a window; a keyed retry asks the machine again.
    { method: 'analytics', read: true },
    // Asks the public internet about the App's hostnames; writes nothing.
    { method: 'liveCheck', read: true },
    // Reloads Caddy on a machine, every App's front door there: an act, so a
    // write scope, though it writes no row.
    { method: 'retryLive', gate: LEVELS.USER },
    { method: 'fromBlueprint', input: 'AppFromBlueprint' },
    // Whoever may read the App may read its file: it carries no secret value.
    { method: 'export', read: true },
    { method: 'place',   gate: LEVELS.USER, input: 'AppPlace' },
    { method: 'unplace', gate: LEVELS.USER, input: 'AppUnplace' },
    // `AppChannel`'s own write level (`FJS-D2352`), which its gate holds to.
    { method: 'attachChannel', gate: LEVELS.USER, input: 'AppChannelRef' },
    { method: 'detachChannel', gate: LEVELS.USER, input: 'AppChannelRef' },
    // Replaces what a database holds, so the level that may prune a volume.
    { method: 'restoreVolume', gate: LEVELS.ADMINISTRATOR, input: 'AppVolumeRestore' },
    { method: 'restoreReplica', gate: LEVELS.ADMINISTRATOR, input: 'AppReplicaRestore' },
    // Writes @system columns as the app; the level that may restore is the one that may decline.
    { method: 'dismissFound', gate: LEVELS.ADMINISTRATOR },
    // A Deployment's create level, asked before the bytes reach the machine.
    { method: 'publish', gate: LEVELS.USER, input: 'AppPublish' },
    // Both write @system columns as the app; the level is stated for that.
    // `enablePush` hands a standing to the push receiver, so it is a release's.
    { method: 'enablePush',  gate: LEVELS.ADMINISTRATOR },
    { method: 'disablePush', gate: LEVELS.ADMINISTRATOR },
    // Turns push on and writes at the forge with a workspace token: enablePush's level.
    { method: 'connect',     gate: LEVELS.ADMINISTRATOR },
    // Writes an @system column as the app, at the level that may place it.
    { method: 'mintDeployKey',    gate: LEVELS.USER },
    { method: 'importDockerfile', gate: LEVELS.USER, read: true },
    // The create form's two seeds. Neither names an App, so they are reads
    // of the collection, at the level that may create one.
    { method: 'readRepoDockerfile', gate: LEVELS.USER, read: true, input: 'AppRepoDockerfile' },
    { method: 'dockerfileTemplate', gate: LEVELS.USER, read: true },
    // Each action writes Environments, Apps, Variables and Domains through
    // their own services, which grade each row; the level is the least of
    // theirs. A scope of its own, so a peer's key reaches this and nothing else.
    { method: 'preview', gate: LEVELS.USER, scope: 'apps:preview' },
    // Writes a top-standing login into the App's own database, the way
    // `restoreVolume` replaces what it holds. A scope of its own: a key holding
    // `apps:write` must not gain a shell in every App's container (`FJS-D2002`).
    { method: 'seedOwner', gate: LEVELS.ADMINISTRATOR, scope: 'apps:seedOwner' },
    // Shows a copy of the App's production rows, masked; the level that may
    // restore them (`IDEAS/basecamp-studio.md` 3.1, 3.3).
    // A key needs a scope of its own: `apps:write` is a key's everyday grant,
    // and a Studio link shows every production row (`FJS-D2518`).
    { method: 'openStudio',  gate: LEVELS.ADMINISTRATOR, input: 'AppStudioOpen', scope: 'apps:openStudio' },
    { method: 'closeStudio', gate: LEVELS.ADMINISTRATOR, scope: 'apps:openStudio' },
  ],
  // Announced by the service DEFINITION, not by an after hook: `callService`
  // is junction's one announcement point and it excludes `find`/`get` by name,
  // where an `after: { all: [...] }` hook broadcast every read to every browser
  // in the workspace (FJS-031). Declaring both is refused at construction.
  channel: workspaceChannel,
  // `?serverId=` is not a column of App — a placement is an AppServer row —
  // so it is reserved rather than graded as a filter, and read below.
  reservedQuery: [...WORKSPACE_QUERY, 'serverId', 'confirm'],

  async find() {
    const { limit, offset } = getPagination()
    const serverId  = $.reserved.serverId as string | undefined
    // The caller's `$orderBy` wins over newest-first; autoSort has validated
    // the key but left the value raw, and junction refuses a directive the
    // body never read (the jobs form sorts its app picker by name).
    const sort = $.directives?.orderBy
    // The App picker's label reads `environment.name`, so it sends `$populate`;
    // a find that never read it would be refused, and the picker would be empty.
    const asked = [$.directives?.populate ?? []].flat().flatMap(s => String(s).split(',')).map(s => s.trim()).filter(Boolean)
    // Every filter the caller sent, not a chosen few. autoFilter has already
    // refused a key that is not a column, so a key it admitted and this body
    // skipped answered every row as a match: `?name=` or `?status=` came back
    // as the whole workspace.
    const { rows, total } = await db().app.findManyAndCount({
      where: {
        ...parseWhere($.query),
        workspaceId: ws(),
        ...(serverId ? { appServers: { some: { serverId } } } : {}),
        ...await notHub(db().asSystem(), 'app'),
      },
      // `environment` last: a picker's `$populate=environment` would otherwise
      // drop the project the Apps list draws.
      include: { ...WITH_DETAIL, ...Object.fromEntries(asked.map(r => [r, true])), environment: { include: { project: true } } },
      orderBy: sort ? normalizeOrderBy(sort as SortParam) : { createdAt: 'desc' },
      limit, offset,
    })
    // See `summarizeSource`: a list says what each app's source is, the
    // detail read says what it holds.
    return { total, limit, offset, data: rows.map((r: any) => ({ ...r, source: summarizeSource(r.source), sourceLabel: describeSource(r.source) })) }
  },

  async get() {
    return detail($.id as string)
  },

  async create() {
    const data = $.data as Record<string, unknown>
    checkSource(data)
    checkRuntime(data)
    await checkBackup(data)
    await assertEnvironmentInWorkspace(data.environmentId as string)
    const created = await db().app.create({ data })
    syncAppBackupSchedule($.app, created)
    syncAppDrillSchedule($.app, created)
    // Placed nowhere yet, so no machine has a list to change; `place` sends it.
    return db().app.findFirst({ where: { id: created.id }, include: WITH_DETAIL })
  },

  async patch() {
    const current = await getScoped('app', 'App')
    // environmentId and slug are @immutable and status is @system — the
    // schema refuses all three by name, so nothing here restates them.
    const patch = narrowPatch($.data as Record<string, unknown>)
    checkSource(patch, current as Record<string, unknown>)
    checkRuntime(patch, current as Record<string, unknown>)
    if ('port' in patch) await assertPortFree(patch.port as number | null, await serversOf(current.id as string), current.id as string)
    await checkBackup(patch, current.id as string)
    if (!changesNothing(patch)) {
      const updated = await db().app.update({ where: { id: $.id as string }, data: patch })
      syncAppBackupSchedule($.app, updated)
      syncAppDrillSchedule($.app, updated)
      if ('isIngressNamePublished' in patch && patch.isIngressNamePublished !== current.isIngressNamePublished)
        await $.app.jobs.dispatch(ingressDns, { appId: updated.id }, { id: `ingress:${updated.id}:${updated.updatedAt}` })
    }
    if ('replicaDestinationId' in patch) await syncReplicasOf($.app, [current.id])

    return db().app.findFirst({ where: { id: $.id as string }, include: WITH_DETAIL })
  },

  async remove() {
    const target  = await getScoped('app', 'App')
    await refuseHubRemoval(db().asSystem(), target.id as string)
    await refuseBreakingSibling(target)
    const machine = await retireFromMachine($.app, target)
    const removed = await removeScoped('app', 'App')
    await unpublishAppsIn([target.id as string])
    // A deleted app's volume is not a thing to archive at 02:00.
    syncAppBackupSchedule($.app, { id: target.id, backupCron: null, deletedAt: null })
    syncAppDrillSchedule($.app, { id: target.id, drillCron: null, deletedAt: null })
    syncAppCopySchedule($.app, target.id as string, null)
    // The row stays for `restore`, whose next cron serves it again.
    const copy = await $.db.asSystem().appCopy.findFirst({ where: { appId: target.id }, include: { server: true } })
    const copyMachine = copy ? await unserveCopy($.app, target.id as string, copy.serverId, copy.server?.name) : undefined
    if (target.replicaDestinationId) await syncReplicasOf($.app, [target.id])
    // The Monitor carries no relation to cascade through.
    await syncManagedMonitor($.app, $.db.asSystem(), target.id as string)
    return { ...removed, machine, ...(copyMachine ? { copyMachine } : {}) }
  },

  async restore() {
    const row = await restoreScoped('app', 'App')
    syncAppBackupSchedule($.app, row)
    syncAppDrillSchedule($.app, row)
    syncAppCopySchedule($.app, row.id, await $.db.asSystem().appCopy.findFirst({ where: { appId: row.id } }))
    if (row.replicaDestinationId) await syncReplicasOf($.app, [row.id])
    await syncManagedMonitor($.app, $.db.asSystem(), row.id as string)
    return detail(row.id)
  },


  // ── place / unplace — POST /apps/:id  X-Service-Method: place ─────
  //
  // Which machines an app runs on. Three jobs read `AppServer` and until
  // now nothing wrote one, so every app was placed nowhere and a deploy had
  // no machine to talk to — which is the state the deploy stub was hiding
  // (FJS-257).
  //
  // `AppServer` is `@@gate(2.8)`: readable by a member, writable only by a
  // system context. That is right — a placement is the app's topology, not a
  // row a caller edits — so the authority check is done here, against the
  // WORKSPACE, and the write goes through asSystem(). The second of the two
  // asSystem() calls in this file's realm; the other is the outpost heartbeat.

  // ─── logs ─────────────────────────────────────────────────────────────
  // What the container is saying, from a console rather than over ssh.
  //
  // The screen this feeds carried a comment saying its logs tab was absent
  // because *nothing stores or streams a log line* — true of the whole
  // fleet, not of that screen. `fli deploy:logs` answers the same question
  // for one app an operator is already sitting next to; this answers it for
  // a fleet somebody is looking after.
  //
  // A READ that leaves the process, so it goes through the executor like
  // every other machine call rather than reaching for a Conduit target by
  // hand — which is what keeps *who carries this out* a question with one
  // answer (`providers/executor.ts`).
  //
  // Scoped read first: `getScoped` proves the caller may see this app before
  // anything is asked of a machine on their behalf. Nothing is written, so
  // there is no audit event — the trail records writes, and a log read that
  // filed one would file one per poll.
  async logs() {
    const target = await getScoped('app', 'App')
    const data   = ($.data ?? {}) as Record<string, unknown>

    const executor = await resolveExecutor($.app, target.id)
    // Not a 500: an app that is placed nowhere has no logs to give and that
    // is a state the operator can act on, which is what `reason` says.
    if (!isExecutor(executor))
      return { running: false, reason: executor.reason, stdout: '', stderr: '', serverId: null }

    const reply = await executor.call('/logs', {
      app_id: target.id,
      tail:   data.tail,
      since:  data.since,
    }, { timeoutMs: 20_000 })

    // The machine's own words. A generic failure here is how an operator ends
    // up ssh'ing to the box the console exists to replace.
    if (reply.error) throw new BadRequest(`Could not read logs: ${reply.error.message}`)

    const out = (reply.data ?? {}) as Record<string, unknown>
    return {
      running:  out.running ?? false,
      serverId: executor.serverId,
      tail:     out.tail  ?? null,
      since:    out.since ?? null,
      stdout:   out.stdout ?? '',
      stderr:   out.stderr ?? '',
      ...(out.error ? { reason: out.error } : {}),
    }
  },

  // ─── analytics ────────────────────────────────────────────────────────
  // What traffic the app's route took in a window, counted by the Outpost off
  // the machine's Caddy access log (`IDEAS/traffic-analysis.md`). `logs()`'s
  // shape: scoped read, the executor, no audit event. Each way the answer can
  // be empty comes back as `unavailable` with a reason, never as a report
  // with no hosts in it.
  async analytics() {
    const target  = await getScoped('app', 'App')
    const data    = ($.data ?? {}) as Record<string, unknown>
    const routeId = outpostRouteId(target.id)

    const executor = await resolveExecutor($.app, target.id)
    if (!isExecutor(executor)) return unavailable(null, routeId, 'unplaced', executor.reason)

    const reply = await executor.call('/analytics', {
      route_id: routeId,
      from:     data.from,
      to:       data.to,
    }, { timeoutMs: 30_000 })

    if (reply.error) {
      const why = unavailableOf(reply.error.message)
      if (why) return unavailable(executor.serverId, routeId, why)
      throw new BadRequest(`Could not read traffic: ${reply.error.message}`)
    }
    return trafficOf(executor.serverId, routeId, (reply.data ?? {}) as Record<string, unknown>)
  },

  // ── liveCheck — POST /apps/:id  X-Service-Method: liveCheck ──────────
  //
  // Why this App is not live, as a chain that stops at the first failure
  // (`domain/release/live-check.ts` decides; this gathers). A scoped read first,
  // so the lookups run only for an App the caller may see. Nothing is written,
  // so there is no audit event and no announcement.
  async liveCheck() {
    return liveCheckOf(await getScoped('app', 'App'))
  },

  // ── retryLive — POST /apps/:id  X-Service-Method: retryLive ──────────
  //
  // "Try again now" for a hostname whose DNS was just fixed (`FJS-D1715`).
  // Caddy waits out its own ACME backoff, up to twenty minutes between tries,
  // and pushing the same route again changes nothing it would reload for.
  // A forced reload on each serving machine starts the attempt at once; the
  // check is then rerun until HTTPS answers or the wait is spent, since the
  // certificate lands seconds after the reload rather than during it.
  async retryLive() {
    const target  = await getScoped('app', 'App')
    const placed  = await db().appServer.findMany({ where: { appId: target.id, status: 'running' }, include: { server: true } }) as any[]
    const servers = new Map<string, string>()
    for (const p of placed) if (p.server?.status === 'online') servers.set(p.serverId, p.server.name ?? p.serverId)
    if (!servers.size) throw new BadRequest(`App '${target.name}' runs on no online machine, so no Caddy holds its hostnames`)

    const reloaded: string[] = []
    const failed: { server: string; error: string }[] = []
    for (const [serverId, name] of servers) {
      const executor = await executorOn($.app, serverId, name)
      if (!isExecutor(executor)) { failed.push({ server: name, error: executor.reason }); continue }
      const reply = await executor.call('/ingress/reload', {})
      if (reply.error) failed.push({ server: name, error: reply.error.message })
      else reloaded.push(name)
    }
    if (!reloaded.length)
      throw new BadRequest(`Caddy was not reloaded: ${failed.map(f => `${f.server}: ${f.error}`).join('; ')}`)

    let check = await liveCheckOf(target)
    for (let i = 0; i < RETRY_LIVE_POLLS && httpsFailing(check); i++) {
      await Bun.sleep(RETRY_LIVE_GAP_MS)
      check = await liveCheckOf(target)
    }
    return { ...target, reloaded, failed, check }
  },

  // ── fromBlueprint — POST /apps  X-Service-Method: fromBlueprint ───
  //
  // The catalog entry is COPIED, column for column, into the app it becomes
  // — the names on `Blueprint` are `App`'s own where they overlap, which is
  // what makes this a copy rather than a translation — and `blueprintId`
  // records where it came from. Nothing is placed and nothing is released:
  // those are `place` and `deployments.create`, the same two steps an app
  // described by hand takes, so a blueprint app is not a second kind of app.
  async fromBlueprint() {
    const data = ($.data ?? {}) as Record<string, unknown>
    const { blueprintId, environmentId } = data as Record<string, string>
    const name = typeof data.name === 'string' ? data.name.trim() : ''

    const bp = await db().blueprint.findFirst({
      where:   { id: blueprintId },
      include: { params: { orderBy: [{ position: 'asc' }, { key: 'asc' }] } },
    })
    if (!bp) throw new NotFound(`Blueprint '${blueprintId}' not found`)
    if (bp.deprecatedAt) throw new BadRequest(`${bp.name} has been withdrawn from the catalog`)

    await assertEnvironmentInWorkspace(environmentId)
    const appName = name || bp.name
    const slug    = typeof data.slug === 'string' && data.slug ? data.slug : slugify(appName)
    checkRuntime(runtimeColumnsOf(bp))

    const values = (data.values ?? {}) as Record<string, unknown>
    if (typeof values !== 'object' || Array.isArray(values))
      throw new BadRequest('`values` must be an object of parameter → text')
    const params = paramValues(bp.params, values)

    const scope: Interpolation = {
      declared: new Set(bp.params.map((p: any) => p.key)),
      values:   new Map(params.map(p => [p.key, p])),
      builtins: { BLUEPRINT_SLUG: slug },
    }
    // A group's members reach each other by compose service name (`FJS-D2531`),
    // so `<SERVICE>_HOST` is that name and never an App's slug or address.
    const siblings = (bp.siblings ?? []) as BlueprintService[]
    const mainService = bp.composeService ?? bp.slug
    Object.assign(scope.builtins, serviceHosts([mainService, ...siblings.map(s => s.composeService)]))
    const image = interpolate(bp.image, 'The image', scope).value
    const variables = environmentValues(bp.environment, { ...scope, deferred: DEFERRED_BUILTINS })
    const members = siblings.map(s => {
      const columns = runtimeColumnsOf(s as unknown as Record<string, unknown>)
      checkRuntime(columns)
      return {
        service: s, columns,
        slug:      siblingSlug(slug, mainService, s.composeService),
        image:     interpolate(s.image, `Service '${s.composeService}': The image`, scope).value,
        variables: environmentValues(s.environment, { ...scope, deferred: DEFERRED_BUILTINS }),
      }
    })
    const groupId = members.length ? crypto.randomUUID() : null
    // Graded on what the container is handed: NTFY_AUTH_TOKENS is composed
    // from params, so no single param holds it.
    if (bp.slug === 'ntfy') {
      const envValue = (key: string) => variables.find(v => v.key === key)?.value
      const refusal = ntfyAuthRefusal(envValue('NTFY_AUTH_USERS'), envValue('NTFY_AUTH_TOKENS'))
      if (refusal) throw new BadRequest(refusal)
    }

    // One transaction: an app whose variables did not land is an app whose
    // first release starts a container without its password.
    const created = await db().$transaction(async (tx: any) => {
      const row = await tx.app.create({
        data: {
          environmentId, name: appName, slug,
          kind:   bp.appKind,
          source: parseAppSource({ kind: 'image', image }),
          ...runtimeColumnsOf(bp),
          blueprintId: bp.id,
          // The main App's id is the group's, which is how a group knows its main.
          ...(groupId ? { id: groupId, groupId, composeService: mainService, dependsOn: bp.dependsOn ?? [] } : {}),
        },
        system: ['id', ...GROUP_COLUMNS],
      })
      await writeVariables(tx, environmentId, row.id, variables)
      for (const m of members) {
        const sibling = await tx.app.create({
          data: {
            environmentId, name: `${appName} ${m.service.composeService}`.slice(0, 80), slug: m.slug,
            source: parseAppSource({ kind: 'image', image: m.image }),
            ...m.columns,
            blueprintId: bp.id, groupId, composeService: m.service.composeService, dependsOn: m.service.dependsOn ?? [],
          },
          system: GROUP_COLUMNS,
        })
        await writeVariables(tx, environmentId, sibling.id, m.variables)
      }
      return row
    })

    return detail(created.id)
  },

  // ── export — POST /apps/:id  X-Service-Method: export ─────────────
  //
  // Variables are read through the caller's client, which answers a secret's
  // key and never its value; the file is made from nothing else.
  async export() {
    const target = await getScoped('app', 'App')
    const [variables, from] = await Promise.all([
      db().variable.findMany({ where: { appId: target.id }, select: { key: true, isSecret: true, value: true } }),
      target.blueprintId
        ? db().blueprint.findFirst({ where: { id: target.blueprintId }, include: { params: { orderBy: [{ position: 'asc' }, { key: 'asc' }] } } })
        : null,
    ])
    if (!target.groupId)
      return { filename: `${target.slug}.blueprint.yml`, text: exportBlueprint(target as never, variables, from) }

    // An App in a group exports the whole group, as one blueprint made it.
    const group = await db().app.findMany({ where: { groupId: target.groupId }, orderBy: [{ composeService: 'asc' }] })
    const main = group.find((a: any) => a.id === target.groupId)
    if (!main) throw new BadRequest(`${target.name}'s group has lost its main App, so no member says which one a Domain goes on`)
    const varsOf = (appId: string) => db().variable.findMany({ where: { appId }, select: { key: true, isSecret: true, value: true } })
    const siblings = await Promise.all(group.filter((a: any) => a.id !== main.id).map(async (a: any) => ({ app: a, variables: await varsOf(a.id) })))
    const mainVars = main.id === target.id ? variables : await varsOf(main.id)
    return { filename: `${main.slug}.blueprint.yml`, text: exportBlueprint(main as never, mainVars, from, siblings) }
  },

  async place() {
    const data     = $.data as Record<string, unknown>
    const serverId = data.serverId as string

    const target = await getScoped('app', 'App')
    const server = await placeableServer(serverId)
    await assertPortFree(target.port as number | null, [server.id], target.id as string)
    await placeApp($.app, target, server, data.replicaIndex as number | undefined)
    return detail(target.id)
  },

  async unplace() {
    const data     = $.data as Record<string, unknown>
    const serverId = data.serverId as string

    const target = await getScoped('app', 'App')

    // Scoped read first, system write second: the caller proves they may see
    // this app before anything is removed on their behalf.
    const rows = await db().appServer.findMany({
      where: {
        appId: target.id, serverId,
        ...(data.replicaIndex !== undefined ? { replicaIndex: data.replicaIndex as number } : {}),
      },
    })
    if (!rows.length) throw new NotFound('This app is not placed on that server')

    const sys = $.db.asSystem()
    for (const row of rows) await sys.appServer.delete({ where: { id: row.id } })
    if (target.replicaDestinationId) await syncReplicasOn($.app, [serverId], { clear: true })

    return detail(target.id)
  },

  // ── attachChannel / detachChannel ─────────────────────────────────
  //
  // Which channels a crash of this App pages, beyond the people told anyway
  // (`jobs/app-crashed.job.ts`).
  async attachChannel() {
    const target = await getScoped('app', 'App')
    const { channelId } = $.data as { channelId: string }

    // Scoped to the workspace: a channel id is a uuid, and one from another
    // workspace would page that workspace's people.
    const channel = await db().notificationChannel.findFirst({ where: { id: channelId, workspaceId: ws() } })
    if (!channel) throw new NotFound(`Channel '${channelId}' not found in this workspace`)

    if (await db().appChannel.exists({ where: { appId: target.id, channelId } }))
      throw new Conflict('That channel is already attached to this app')

    await db().appChannel.create({ data: { appId: target.id, channelId } })
    return detail(target.id)
  },

  async detachChannel() {
    const target = await getScoped('app', 'App')
    const { channelId } = $.data as { channelId: string }

    const link = await db().appChannel.findFirst({ where: { appId: target.id, channelId } })
    if (!link) throw new NotFound('That channel is not attached to this app')

    await db().appChannel.remove({ where: { id: link.id } })
    return detail(target.id)
  },

  // ── restoreVolume — POST /apps/:id  X-Service-Method: restoreVolume ──
  //
  // Adopting a running app: its SQLite files, tarred, copied onto the machine
  // by scp, extracted into `apps/<app id>/data` on the machine before the first
  // release mounts it (`FJS-D943`, `FJS-D1544`). Or one of the app's backups in a bucket:
  // the machine fetches it by a pre-signed GET minted here, and refuses an
  // object whose sha256 is not the one recorded when it was taken
  // (`FJS-D1521`). The SERVER is named because the data is per machine, and
  // a replica elsewhere is handed nothing. Outpost refuses a path off its
  // restore directory, a data directory a container holds, and one with files
  // in it unless `isOverwriting` is stated, each in its own words.
  async restoreVolume() {
    const data   = $.data as Record<string, unknown>
    const target = await getScoped('app', 'App')
    if ((data.path == null) === (data.backupId == null)) throw new BadRequest('Name a path on the server or a backupId, one of the two')
    const placed = await db().appServer.findFirst({ where: { appId: target.id, serverId: data.serverId as string }, include: { server: true } })
    if (!placed) throw new NotFound('This app is not placed on that server — place it there first')

    const from = data.path != null ? { path: data.path } : await backupSource(target.id, data.backupId as string)
    const executor = await executorOn($.app, placed.serverId, placed.server?.name)
    if (!isExecutor(executor)) throw new BadRequest(executor.reason)
    // Every volume comes back, or the machine refuses before touching one
    // (`FJS-D2529`); a wrapped `.db` replaces a database in `data` and nothing else.
    const volumes = 'per_file' in from ? {} : volumesWire(target)
    const reply = await executor.call('/volume/restore', {
      app_id: target.id, ...from, ...volumes, overwrite: data.isOverwriting === true,
    }, { timeoutMs: VOLUME_RESTORE_TIMEOUT_MS })
    if (reply.error) throw new BadRequest(`The data was not restored: ${reply.error.message}`)
    return { serverId: placed.serverId, ...(reply.data ?? {}) }
  },

  // ── restoreReplica — POST /apps/:id  X-Service-Method: restoreReplica ──
  //
  // A stopped app brought back to an instant out of its own replica: every
  // database the bucket lists under the app's path, restored on the named
  // machine into `apps/<app id>/data`. The key goes in the body the way
  // `/replicate` already sends it to that machine. Only the `.db` files are
  // replaced — a replica carries nothing else — and Outpost refuses a held
  // directory, and a database already there unless `isOverwriting`.
  async restoreReplica() {
    const data   = $.data as Record<string, unknown>
    const target = await getScoped('app', 'App')
    const placed = await db().appServer.findFirst({ where: { appId: target.id, serverId: data.serverId as string }, include: { server: true } })
    if (!placed) throw new NotFound('This app is not placed on that server — place it there first')

    const replica = await replicaOf($.app, target).catch((err: Error) => { throw new BadRequest(err.message) })
    if (!replica) throw new BadRequest(`App '${target.name}' names no replica destination, so there is nothing to restore from`)
    const databases = await replicaDatabases($.app, replica.dest, replica.entry.path)
      .catch((err: Error) => { throw new BadRequest(`The replica could not be listed: ${err.message}`) })
    if (!databases.length) throw new BadRequest(`The replica at ${replica.dest.bucket}/${replica.entry.path} holds no database yet`)

    const executor = await executorOn($.app, placed.serverId, placed.server?.name)
    if (!isExecutor(executor)) throw new BadRequest(executor.reason)
    const { app_id, ...entry } = replica.entry
    const reply = await executor.call('/replica/restore', {
      app_id, replica: entry, databases,
      ...(data.at != null ? { at: new Date(data.at as string).toISOString() } : {}),
      overwrite: data.isOverwriting === true,
    }, { timeoutMs: VOLUME_RESTORE_TIMEOUT_MS })
    if (reply.error) throw new BadRequest(`The replica was not restored: ${reply.error.message}`)
    if (target.replicaFoundAt) await clearFound(target.id)
    return { serverId: placed.serverId, ...(reply.data ?? {}) }
  },

  // ── openStudio — POST /apps/:id  X-Service-Method: openStudio ──────
  //
  // Studio over a copy of the App's replica on a machine it is placed on,
  // run by its newest successful release (`domain/studio/studio-sessions.ts`).
  // The answer's `url` is the session's only credential.
  async openStudio() {
    const data   = $.data as Record<string, unknown>
    const target = await getScoped('app', 'App')
    const placed = await db().appServer.findFirst({ where: { appId: target.id, serverId: data.serverId as string }, include: { server: true } })
    if (!placed) throw new NotFound('This app is not placed on that server — place it there first')
    const executor = await executorOn($.app, placed.serverId, placed.server?.name)
    if (!isExecutor(executor)) throw new BadRequest(executor.reason)
    const release = await db().deployment.findFirst({
      where: { appId: target.id, status: 'success' }, orderBy: { finishedAt: 'desc' },
      select: { toImage: true, builtImage: true },
    })
    const opened = await openStudioSession($.app, { target, release, executor })
    // The answer is the session's credential, so the workspace's other tabs
    // are told of the App row instead.
    $.dispatch = await db().app.findFirst({ where: { id: target.id, workspaceId: ws() } })
    return opened
  },

  // ── closeStudio — POST /apps/:id  X-Service-Method: closeStudio ────
  async closeStudio() {
    const target = await getScoped('app', 'App')
    const closed = await closeStudioSessions(target.id)
    // A count, not a row: the announcement states the App, as openStudio's does.
    $.dispatch = await db().app.findFirst({ where: { id: target.id, workspaceId: ws() } })
    return closed
  },

  // ── dismissFound — POST /apps/:id  X-Service-Method: dismissFound ──
  //
  // The app screen's *replica found* card declined: the app came back some
  // other way, or the replica is not wanted.
  async dismissFound() {
    const target = await getScoped('app', 'App')
    await clearFound(target.id)
    return detail(target.id)
  },

  // ── publish — POST /apps/:id  X-Service-Method: publish ──────────
  //
  // A static build made somewhere else — a preview's Freeze, `fli
  // basecamp:deploy` on a laptop — sent to the App's machine, then released
  // by the digest it answers. The caller never holds the Outpost secret, and
  // the files never enter a row: a build runs to hundreds of files and
  // megabytes, and every row here is in the audit trail.
  async publish() {
    const data   = $.data as Record<string, unknown>
    const target = await getScoped('app', 'App')
    if (sourceKindOf(target.source) !== 'inline')
      throw new BadRequest(`App '${target.name}' is not inline — only an App served as files takes a build`)
    if (!Array.isArray(data.files) || !data.files.length)
      throw new BadRequest('files is the build: a list of { path, content } or { path, content_base64 }')

    const out = await publishStatic($.app, target.id, data.files as PublishFile[])
    if ('refused' in out) throw new BadRequest(out.refused)
    if ('stubbed' in out) throw new Error('The machine wrote the build and reported no digest')
    const digest = out.digest

    return $.app.service('deployments').create({
      appId: target.id, builtImage: digest,
      ...Object.fromEntries(['trigger', 'commitSha', 'branch'].filter(k => data[k] != null).map(k => [k, data[k]])),
    })
  },

  // ── enablePush · disablePush — deploy on push (FJS-D884) ─────────
  //
  // Enabling mints BOTH credentials again, so it is also the rotation: the old
  // secret and token stop verifying the moment this returns. They are in this
  // answer and nowhere else — the row keeps the secret encrypted and the token
  // as a hash, and neither reads back.
  async enablePush() {
    const target = await getScoped('app', 'App')
    if (!isGit(target.source))
      throw new BadRequest(`App '${target.name}' is not built from a git repository — only a git source has a push to release`)
    const on = await enablePushOn(target.id)
    // The answer holds the credentials, so the announcement states the row
    // instead and the workspace's other tabs never see them.
    $.dispatch = await db().app.findFirst({ where: { id: target.id, workspaceId: ws() } })
    return on
  },

  async disablePush() {
    const target = await getScoped('app', 'App')
    await $.db.asSystem().app.update({
      where: { id: target.id },
      data:  { isDeployedOnPush: false, pushSecret: null, pushTokenHash: null, pushActorId: null },
      system: ['isDeployedOnPush', 'pushSecret', 'pushTokenHash', 'pushActorId'],
    })
    return detail(target.id)
  },

  // ── connect — the key and the hook written at GitHub (FJS-D2051) ─
  //
  // `fromRepo`'s connect for an App that already exists: a second environment
  // of one repository, or an App whose connect failed at creation. Every
  // refusal is asked before anything is minted. Like `enablePush`, the
  // credentials are in this answer and the announcement states the row.
  async connect() {
    const target = await getScoped('app', 'App')
    const source = storedSource(target)
    const at = source?.kind === 'git' ? forgeRepo(source.repo) : null
    if (at?.forge !== 'github')
      throw new BadRequest(`App '${target.name}' is not built from a GitHub repository — connect writes to GitHub`)
    if (!await db().appServer.exists({ where: { appId: target.id } }))
      throw new BadRequest(`App '${target.name}' is on no server — the deploy key is the machine's, so place it first`)
    const accounts = await connectableAccounts($.app, 'github')

    const done = await connectToForge($.app, target, { at, accounts, push: true })
    $.dispatch = await db().app.findFirst({ where: { id: target.id, workspaceId: ws() } })
    return {
      deployPublicKey: done.deployPublicKey, push: done.push, connected: done.connected,
      ...(done.notes.length ? { note: done.notes.join('; ') } : {}),
    }
  },

  // ── mintDeployKey · importDockerfile — FJS-D1555 ─────────────────
  async mintDeployKey() {
    const target = await getScoped('app', 'App')
    if (!isGit(target.source))
      throw new BadRequest(`App '${target.name}' is not built from a git repository, so it clones nothing`)
    const minted = await mintDeployKey($.app, target.id)
    return { deployPublicKey: minted.deployPublicKey ?? target.deployPublicKey ?? null, ...(minted.note ? { note: minted.note } : {}) }
  },

  // The forge first — the branch's file now, before any build — and the App's
  // machine's clone after, which reaches a repository no account here sees
  // and a forge with no connector. The two are different commits, so `from`
  // says which answered. Writes nothing; saving is `patch` with
  // `source.dockerfile`.
  async importDockerfile() {
    const target = await getScoped('app', 'App')
    const source = storedSource(target)
    if (source?.kind !== 'git')
      throw new BadRequest(`App '${target.name}' is not built from a git repository`)
    const forge = await readForgeDockerfile($.app, source)
    if ('content' in forge) return { ...forge, from: 'forge' }
    const said = (reason: string) => ({ path: null, content: null, note: [forge.note, reason].filter(Boolean).join('; ') })

    const executor = await resolveExecutor($.app, target.id)
    if (!isExecutor(executor)) return said(executor.reason)
    // A machine that has never built this app holds no clone and refuses the
    // route by name; that reason is the note, not a 500.
    for (const path of DOCKERFILE_PATHS) {
      const reply = await executor.call('/source/file', { app_id: target.id, path })
      const content = reply.data?.content
      if (!reply.error && typeof content === 'string' && content.trim()) return { path, content, from: 'machine' }
    }
    return said('The machine has no Dockerfile in its clone of this app, or cannot read one yet')
  },

  async readRepoDockerfile() {
    const data = $.data as { repo: string, branch?: string }
    return (await readRepoDockerfile({ repo: data.repo, branch: data.branch })) ?? { path: null, content: null }
  },

  async dockerfileTemplate() {
    return { content: fjsDockerfileTemplate() }
  },

  // ── preview ───────────────────────────────────────────────────────
  // Collection-level: `open` makes the App it would be addressed by.
  async preview() {
    return preview(($.data ?? {}) as Record<string, unknown>)
  },

  // ── seedOwner — POST /apps/:id  X-Service-Method: seedOwner ───────
  // The App's own `@frontierjs/auth` seed entry, run in its live container
  // through the Outpost (`FJS-D2002`, `FJS-D2005`). The answer names the login and never the password:
  // an Idempotency-Key keeps the answer for a day.
  async seedOwner() {
    const target = await getScoped('app', 'App')
    const { email, password } = seedOwnerInput($.data)
    if (!CONTAINER_KINDS.has(target.kind))
      throw new BadRequest(`App '${target.name}' is a ${target.kind} App and runs no container to seed an owner in`)

    const executor = await resolveExecutor($.app, target.id)
    if (!isExecutor(executor)) throw new BadRequest(`No owner was seeded: ${executor.reason}`)
    // The stub answers every path and runs nothing, so a seed through it would
    // report an owner the App does not have.
    if (executor.kind !== 'outpost') throw new BadRequest(`No owner was seeded: no Outpost reaches the machine holding App '${target.name}'`)

    const container = containerName({ appId: target.id, ...(await containerSlugsOf(target)) })
    const reply = await executor.call('/exec', {
      command:   seedOwnerCommand(container, email, password),
      timeout_s: SEED_OWNER_TIMEOUT_S,
    }, { timeoutMs: (SEED_OWNER_TIMEOUT_S + 10) * 1_000 })
    if (reply.error) throw new BadGateway(`No owner was seeded: ${scrub(reply.error.message, password)}`)

    const out = (reply.data ?? {}) as { exit_code?: number, stderr?: string }
    if (out.exit_code === NO_RUNNING_CONTAINER)
      throw new BadRequest(`No owner was seeded: container ${container} is not running on the machine`)
    if (out.exit_code === NO_SEED_ENTRY)
      throw new BadRequest(`No owner was seeded: the App's image has no @frontierjs/auth seed entry (/app/${SEED_LOGIN_ENTRY} is missing in ${container}) -- the App needs @frontierjs/auth at a release that ships seed-login`)
    if (out.exit_code !== 0)
      throw new BadRequest(`seed-login failed in ${container} (exit ${out.exit_code ?? 'unknown'}): ${scrub(String(out.stderr ?? '').trim(), password) || 'no output'}`)
    return { ...target, seeded: { email, serverId: executor.serverId, container } }
  },

  hooks: {
    before: {
      all:    [sessionScope()],
      create: [deriveSlug],
      // `fromBlueprint` is create's authority and writes `App` through the
      // caller's client. Topology, not content: the same authority that may patch the app.
    },
  },
})
