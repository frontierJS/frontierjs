// src/domain/release/release-record.ts — the writes that move a Deployment through its
// run: started, each step, finished. One owner for two callers.
//
// `deployments.startRun`/`stepStatus`/`finishRun` call these at the CALLER's
// standing, after `deployInScope` has confined the row to their workspace. A
// site publish (`domain/site/sites.ts`) calls them as the app: its publisher
// holds a grant on one site and need be a member of nothing (`FJS-D1230`),
// so there is no standing to read the row at, and the grant read by
// `drafts.publish` is what confined it. Either way the writes are system:
// `DeploymentStep` is update-at-SYSTEM, the schema saying a step's outcome is
// what the machine reported.

import type { App } from '@frontierjs/junction'
import { announce } from '../../core/channels.ts'
import { adoptContainerPort } from './runtime.ts'
import type { DeploySwap, DeployPivot } from '#db/schema.d.ts'
import { mintRelease, configurationHash, crossesPivot, ConfigurationError } from '@frontierjs/outpost/release'
import { secretRefsOf, type ReleaseVariables } from './variables.ts'

/**
 * The step that replaces what is serving. A release that stopped at or before
 * it left the previous one answering, so the App's status stays what it was; a
 * release that fails after it has broken what is live (`FJS-1691`). A list
 * without one has no such moment, and any failure is the App's.
 */
export const SWAP_STEPS = new Set(['Start container', 'Activate', 'Build and deploy'])

/**
 * An API App's `site/`, published after its release (`IDEAS/site-hosting.md`
 * step 9). The one step whose failure leaves the release a success: the API
 * it follows is live, and the last site is still serving.
 */
export const SITE_STEP = 'Publish site'

/**
 * An API App's web/, built from the commit its image was and written onto
 * each static App in front of it BEFORE the swap, so a failed build fails
 * the release with the old API still serving; released as each static App's
 * own Deployment after the health check (`FJS-D1979`, `FJS-D1980`). A failure
 * of the second leaves the release a success, as `SITE_STEP`'s does.
 */
export const WEB_BUILD_STEP   = 'Build web'
export const WEB_RELEASE_STEP = 'Release web'

type Row = Record<string, any>

const sys = (app: App): any => (app.db as any).asSystem()

/** The whole row, announced. A client assigning an event payload over the
 *  record it renders loses every field a projection omits. */
export async function pushRow(app: App, id: string): Promise<Row | null> {
  const row = await sys(app).deployment.findUnique({ where: { id } })
  if (row) await announce(app, row.workspaceId, 'Deployment', 'deployments patched', row)
  return row
}

export const INTERRUPTED = 'interrupted — Basecamp restarted mid-release'

/** The release of those named that began replacing what serves, if one did. */
async function swapBegun(app: App, ids: string[]): Promise<string | null> {
  if (!ids.length) return null
  const steps = await sys(app).deploymentStep.findMany({
    where: { deploymentId: { in: ids }, name: { in: [...SWAP_STEPS] } } }) as Row[]
  return steps.find(s => s.startedAt != null)?.deploymentId ?? null
}

// `/deploy` runs to its end with its caller gone, so the screen must not read
// as though a release stopped here left the last one serving.
async function unanswered(app: App, id: string, error: string): Promise<string> {
  return await swapBegun(app, [id]) ? `${error}. The machine may have finished it, so this release may be what is serving` : error
}

/**
 * A release since `live` that began replacing what serves and did not succeed,
 * or did and was withdrawn: its replacement may have stopped before its own swap.
 * It may be what is serving, so starting `live` again may put older bytes over
 * it (`FJS-4129`). A failure the machine answered reads the same here: the row
 * cannot tell them apart, and a wrong guess restarts the app on the wrong bytes.
 */
export async function swapBegunSince(app: App, live: Row): Promise<string | null> {
  const since = await sys(app).deployment.findMany({
    where:  { appId: live.appId, status: { in: ['failed', 'cancelled', 'rolledBack'] }, finishedAt: { gt: live.finishedAt } },
    select: { id: true } }) as { id: string }[]
  return swapBegun(app, since.map(d => d.id))
}

/** The last release of an App that worked, as the row records it. */
export async function lastSuccess(app: App, appId: string): Promise<Row | null> {
  return sys(app).deployment.findFirst({ where: { appId, status: 'success' }, orderBy: { finishedAt: 'desc' } })
}

/**
 * Whether a release that did not succeed can be withdrawn to put back the last
 * one that did (`FJS-D2049`): something since that success began replacing it.
 * Read off everything since and not off this row alone, or a release that failed
 * in its build after one that failed in its swap would hide the way back.
 */
export async function hasUnsettledSwap(app: App, row: Row | null | undefined): Promise<boolean> {
  if (row?.status !== 'failed' && row?.status !== 'cancelled') return false
  const live = await lastSuccess(app, row.appId)
  if (!live?.finishedAt || !row.finishedAt || live.finishedAt >= row.finishedAt) return false
  return !!await swapBegunSince(app, live)
}

/**
 * Whether a release got through its steps. A withdrawn release reads `rolledBack`
 * whether it had worked or not, and its steps are what still tell them apart. The
 * two that publish a site after the release may fail inside a success.
 */
export async function ranThrough(app: App, id: string): Promise<boolean> {
  const steps = await sys(app).deploymentStep.findMany({ where: { deploymentId: id } }) as Row[]
  return steps.every(s => s.status === 'success' || s.name === SITE_STEP || s.name === WEB_RELEASE_STEP)
}

/** The release moved to `building`, with its steps and its App — or why it is not runnable. */
export async function startRelease(app: App, deploy: Row) {
  // A row already `building` is a run a stop() cut off: caravan gives that
  // attempt back and replays the job, and a second run of half a release on the
  // machine is not a retry (`FJS-3850`). It is failed rather than resumed. A run
  // whose process died is not replayed; `sweepStuckReleases` fails it.
  if (deploy.status === 'building') {
    await finishRelease(app, deploy, { status: 'failed', error: await unanswered(app, deploy.id, INTERRUPTED), stepId: await runningStep(app, deploy.id) })
    return { runnable: false as const, status: 'failed', interrupted: true }
  }
  // Not runnable is not an error: a release already terminal has been
  // retried, cancelled or finished by another attempt.
  if (deploy.status !== 'pending')
    return { runnable: false as const, status: deploy.status as string }

  // A compare-and-swap from `pending`, the model's `build` move: two runs of
  // one release that both read `pending` start it once, and a cancel that
  // landed since the read wins.
  const startedAt = new Date().toISOString()
  const moved = await sys(app).deployment.update({ where: { id: deploy.id, status: 'pending' }, data: { status: 'building', startedAt } })
    .catch(() => null)
  if (!moved) {
    const now = await sys(app).deployment.findFirst({ where: { id: deploy.id }, select: { status: true } })
    return { runnable: false as const, status: (now?.status ?? 'gone') as string }
  }
  const steps  = await sys(app).deploymentStep.findMany({ where: { deploymentId: deploy.id }, orderBy: { position: 'asc' } })
  const target = await sys(app).app.findUnique({ where: { id: deploy.appId } })
  await pushRow(app, deploy.id)
  return { runnable: true as const, deploy, steps, app: target, startedAt }
}

async function runningStep(app: App, deploymentId: string): Promise<string | undefined> {
  const step = await sys(app).deploymentStep.findFirst({ where: { deploymentId, status: 'running' }, select: { id: true } })
  return step?.id
}

/** The release's status as it stands, read past the caller's own copy of the row. */
export async function releaseStatus(app: App, id: string): Promise<string | null> {
  const row = await sys(app).deployment.findFirst({ where: { id }, select: { status: true } })
  return row?.status ?? null
}

/** The App's release that is queued or building, if it has one. */
export async function inFlightRelease(app: App, appId: string): Promise<{ id: string, status: string } | null> {
  return await sys(app).deployment.findFirst({
    where: { appId, status: { in: ['pending', 'building'] } }, select: { id: true, status: true } })
}

/**
 * The longest a release can legitimately run: each long Outpost command's own
 * bound end to end, and a margin for the short steps between them. A release
 * `pending` or `building` past it with no live job behind it has nothing that
 * will ever finish it.
 */
export const RELEASE_BOUND_MS = 15 * 60_000 + 30_000 + 30 * 60_000 + 30_000 + 32 * 60_000 + 15 * 60_000

/**
 * Fail every release stuck `pending` or `building` that caravan holds no live
 * job for (`FJS-3861`): a job given up on, a dispatch that never landed, a
 * queue file lost with a restore. Without this the row reads as in flight
 * forever, and `create` refuses every release of the App behind it.
 *
 * A dead job is the queue saying so, and needs no wait: caravan marks one whose
 * process died on its last attempt dead rather than replaying it, so nothing
 * else tells a release its run was cut off. With no job at all, only the bound
 * separates a stuck release from one whose dispatch is on its way.
 */
export async function sweepStuckReleases(app: App, now = Date.now()): Promise<string[]> {
  const cutoff = new Date(now - RELEASE_BOUND_MS).toISOString()
  const stuck = await sys(app).deployment.findMany({
    where: { status: { in: ['pending', 'building'] } } }) as Row[]
  if (!stuck.length) return []

  const live = new Set([...releasesWithJobs(app, 'pending'), ...releasesWithJobs(app, 'running')])
  const dead = releasesWithJobs(app, 'dead')

  const failed: string[] = []
  for (const row of stuck) {
    const cutOff = dead.has(row.id)
    if (live.has(row.id) || (!cutOff && !(row.queuedAt < cutoff))) continue
    await finishRelease(app, row, {
      status: 'failed', stepId: await runningStep(app, row.id),
      error: await unanswered(app, row.id, cutOff ? INTERRUPTED : 'No job was left running this release, so it was failed — start another'),
    })
    failed.push(row.id)
  }
  return failed
}

/** The releases caravan holds a job of this status for: `deployment:run`'s, and the site editor's `site:publish` on its own queue. */
function releasesWithJobs(app: App, status: string): Set<string> {
  const ids = new Set<string>()
  const jobs = ['deployments', 'site'].flatMap(queue => (app as any).jobs.list({ queue, status, limit: 10_000 })) as { data: string }[]
  for (const job of jobs) {
    try {
      const data = JSON.parse(job.data)
      const id   = data.deployment_id ?? data.release
      if (id) ids.add(id)
    } catch { /* not a release's job */ }
  }
  return ids
}

/**
 * The Release a row is, by the rule `fli deploy` mints with. The App's id is
 * the app term: `fli deploy`'s own `deploy.app_id` is free text in
 * frontier.config.js and names no Basecamp row. Null when the digest is not
 * known yet, or a configuration the rule refuses by name.
 */
export async function releaseIdOf(app: App, deploy: Row): Promise<string | null> {
  if (!deploy.builtImage) return null
  const target = await sys(app).app.findUnique({ where: { id: deploy.appId }, select: { environmentId: true } })
  const env    = target ? await sys(app).environment.findUnique({ where: { id: target.environmentId }, select: { slug: true } }) : null
  const snapshot = (deploy.configSnapshot ?? {}) as Partial<ReleaseVariables>
  try {
    return mintRelease({
      app: deploy.appId, environment: env?.slug ?? null, digest: deploy.builtImage,
      configurationHash: configurationHash(snapshot.env ?? {}, secretRefsOf(snapshot)).hash,
      schemaHash: deploy.schemaHash ?? null,
    }).id
  } catch (err) {
    if (err instanceof ConfigurationError) return null
    throw err
  }
}

/**
 * Whether going back past this release would cross a schema contract. The
 * stored verdict is graded by the one rule `fli deploy:revert` uses; a null is
 * a release nobody asked (a first deploy, a rollback, a row from before the
 * column), and it passes no predecessor, which that rule reads as nothing to
 * cross. Every other row has a verdict, so it passes one.
 */
export function crossedPivot(row: Row): boolean {
  return crossesPivot({ pivot: row.pivot ?? null, fromReleaseId: row.pivot == null ? null : (row.previousDeploymentId ?? row.id) })
}

/** One step's status. `digest`, `commit`, `swap`, `schemaHash` and `pivot` are
 *  what the machine reported; `pivot` is stated by the step that asked, `null`
 *  meaning it answered none. `containerPort` is what its Dockerfile said, for
 *  an App that stores none. */
export async function recordStep(app: App, deploy: Row, { stepId, status, output, digest, commit, containerPort, swap, swapReason, schemaHash, pivot }:
  { stepId: string, status: string, output?: string, digest?: string, commit?: string, containerPort?: number,
    swap?: DeploySwap, swapReason?: string | null, schemaHash?: string | null, pivot?: DeployPivot | null }) {
  // Addressed by the deployment as well as the step, so a step id from
  // another release cannot be moved through here.
  await sys(app).deploymentStep.updateMany({
    where: { id: stepId, deploymentId: deploy.id },
    data:  {
      status,
      ...(output !== undefined ? { output } : {}),
      ...(status === 'running'
        ? { startedAt: new Date().toISOString(), finishedAt: null }
        : { finishedAt: new Date().toISOString() }),
    },
  })

  // A later step's digest wins: /deploy names the bytes that were started
  // where /pull names the bytes that were fetched, and a release records
  // what RAN. A site release's bytes are named by the commit it built.
  const ran: Row = {}
  if (digest && digest !== deploy.builtImage) ran.builtImage = digest
  if (commit && commit !== deploy.commitSha)  ran.commitSha  = commit
  if (swap) Object.assign(ran, { swap, swapReason: swapReason ?? null })
  // A step with no checkout answers no hash, and must not erase the build's.
  if (schemaHash && schemaHash !== deploy.schemaHash) ran.schemaHash = schemaHash
  // A release with something to replace and no verdict has not shown N-1 keeps
  // working, so the silence is recorded as `unknown` and not as nothing asked.
  if (pivot !== undefined)
    ran.pivot = pivot ?? (deploy.previousDeploymentId && deploy.trigger !== 'rollback' ? 'unknown' : null)
  if (ran.builtImage || ran.schemaHash || !deploy.releaseId) {
    const releaseId = await releaseIdOf(app, { ...deploy, ...ran })
    if (releaseId && releaseId !== deploy.releaseId) ran.releaseId = releaseId
  }
  if (Object.keys(ran).length) await sys(app).deployment.update({ where: { id: deploy.id }, data: ran })
  // On the App, never the snapshot, which is @immutable: a rollback to this
  // release reads the App's for a snapshot that holds none (`runtimeFor`).
  if (containerPort != null) await adoptContainerPort(app.db, deploy.appId, containerPort)

  await pushRow(app, deploy.id)
  return { stepId, status }
}

/** The release finished: its row, the steps it left behind, the App's status and the event. */
export async function finishRelease(app: App, deploy: Row, { status, error, startedAt, stepId }:
  { status: 'success' | 'failed', error?: string, startedAt?: string, stepId?: string }) {
  // A release cancelled while its build was in flight stays cancelled: no
  // move leaves `cancelled`, for the system client either (`FJS-D502`), and
  // a late answer from the runner must not put the app back to running.
  const now = await sys(app).deployment.findFirst({ where: { id: deploy.id }, select: { status: true } })
  if (now?.status === 'cancelled') {
    await pushRow(app, deploy.id)
    return { id: deploy.id, status: 'cancelled' }
  }

  const finishedAt = Date.now()
  const startedMs  = startedAt ? Date.parse(startedAt)
                   : deploy.startedAt ? Date.parse(String(deploy.startedAt))
                   : finishedAt

  await sys(app).deployment.update({
    where: { id: deploy.id },
    data:  { status, finishedAt: new Date(finishedAt).toISOString(), durationMs: finishedAt - startedMs },
  })

  // The reason goes on the step the release stopped at — the release row
  // has no column for it, and the step's output is what the screen shows.
  if (status === 'failed' && stepId && error)
    await sys(app).deploymentStep.updateMany({
      where: { id: stepId, deploymentId: deploy.id },
      data:  { status: 'failed', output: error, finishedAt: new Date(finishedAt).toISOString() },
    })

  // A step still running died with the release. One still pending never ran,
  // and marking it `failed` read as though the health check had failed
  // when the release stopped two steps earlier (`FJS-1683`).
  if (status === 'failed') {
    await sys(app).deploymentStep.updateMany({ where: { deploymentId: deploy.id, status: 'running' }, data: { status: 'failed' } })
    await sys(app).deploymentStep.updateMany({ where: { deploymentId: deploy.id, status: 'pending' }, data: { status: 'skipped' } })
  }

  // Read after the step writes above, so a swap step the release died on
  // reads `failed` rather than `running`.
  const swap = status === 'failed'
    ? (await sys(app).deploymentStep.findMany({ where: { deploymentId: deploy.id } }))
        .find((s: { name: string }) => SWAP_STEPS.has(s.name))
    : undefined
  const replaced = !swap || swap.status === 'success'

  if (deploy.appId && replaced)
    await sys(app).app.update({ where: { id: deploy.appId }, data: { status: status === 'success' ? 'running' : 'error' } })

  await pushRow(app, deploy.id)
  return { id: deploy.id, status }
}
