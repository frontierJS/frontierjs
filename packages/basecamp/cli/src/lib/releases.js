// cli/src/lib/releases.js — a release as one line, and waiting for one to finish.

import { Stop, lines } from './command.js'

const RUNNING  = new Set(['pending', 'building'])
const EVERY_MS = 2_000
// Past Outpost's own bounds of 15 minutes for a pull and 30 for a build.
const GIVE_UP_MS = 50 * 60_000

export const isRunning = release => RUNNING.has(release.status)

/** What a release shipped, in the shortest words that identify it. */
export function shipped(release) {
  const commit = release.commitSha ? release.commitSha.slice(0, 7) : null
  const title  = release.commitMessage?.split('\n')[0].slice(0, 60)
  if (commit) return [commit, title].filter(Boolean).join(' ')
  return release.toImage ?? release.builtImage?.slice(0, 19) ?? 'no commit or image recorded'
}

/** The release now serving an App: its last success to finish, or null. */
export async function liveRelease(call, appId) {
  const found = await call('deployments_find', {
    query: { appId, status: 'success' }, directives: { orderBy: { finishedAt: 'desc' }, limit: 1 },
  })
  return found.data[0] ?? null
}

/**
 * What `apps rollback` withdraws and what that puts back. The newest release when
 * it failed after one began replacing the live one, which puts the live one back;
 * otherwise the live one, which puts back what it replaced.
 */
export async function rollbackOf(call, app) {
  const found  = await call('deployments_find', { query: { appId: app.id }, directives: { orderBy: { queuedAt: 'desc' }, limit: 1 } })
  const newest = found.data[0] ? await call('deployments_get', { id: found.data[0].id }) : null
  const live   = await liveRelease(call, app.id)
  if (!live) throw new Stop(`${app.name} has no release that worked, so there is nothing to roll back to`)
  if (newest?.hasUnsettledSwap) return { withdraws: newest, target: live }

  if (!live.previousDeploymentId) throw new Stop(`the live release of ${app.name} was its first, so there is nothing to roll back to`)
  return { withdraws: live, target: await call('deployments_get', { id: live.previousDeploymentId }) }
}

/** Refused before a plan is shown: the app would refuse the release anyway. */
export async function refuseInFlight(call, app) {
  const found = await call('deployments_find', {
    query: { appId: app.id, status: { in: [...RUNNING] } }, directives: { limit: 1 },
  })
  const busy = found.data[0]
  if (busy) throw new Stop(`release ${busy.id} of ${app.name} is already ${busy.status} — wait for it, or cancel it with: deployments remove ${busy.id}`)
}

/**
 * Hold until a release has finished, saying each step on stderr as it changes.
 * Giving up or losing the hub leaves the release running, so both say its id:
 * a second deploy sent by somebody who thinks the first one died is refused.
 */
export async function follow({ call, err }, id) {
  const said    = new Map()
  const giveUp  = Date.now() + GIVE_UP_MS
  while (Date.now() < giveUp) {
    let release
    try { release = await call('deployments_get', { id }) }
    catch (cause) { throw new Stop(`lost sight of release ${id}, which may still be running (${cause.message}) — see: deployments get ${id}`, { releaseId: id }) }

    for (const step of release.steps ?? []) {
      if (step.status === 'pending' || said.get(step.id) === step.status) continue
      said.set(step.id, step.status)
      err(`· ${step.name}: ${step.status}`)
    }
    if (!isRunning(release)) return release
    await new Promise(done => setTimeout(done, EVERY_MS))
  }
  throw new Stop(`release ${id} is still running after ${GIVE_UP_MS / 60_000} minutes — see: deployments get ${id}`, { releaseId: id })
}

/** A finished release as a command's answer: what it did, and the failing step's own words. */
export function finished(release, app) {
  const failed = release.status !== 'success'
  const broken = (release.steps ?? []).find(s => s.status === 'failed')
  return {
    failed,
    data: {
      applied: true, releaseId: release.id, status: release.status, appId: app.id,
      commitSha: release.commitSha ?? null, durationMs: release.durationMs ?? null,
      failedStep: broken ? { name: broken.name, output: broken.output } : null,
    },
    text: lines(
      `${app.name}: ${release.status}, release ${release.id}`,
      broken && [`${broken.name} failed:`, broken.output ?? '(no output)'],
    ),
  }
}
