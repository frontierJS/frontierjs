// server/publish.ts — a site's live release: an owner's Publish of a draft, or
// a site's first.
//
// A publish refuses by name on the release's own record, the step it stopped at
// and that step's words:
//   - no release recorded: what is live is unknown (`FJS-D1339`);
//   - the site's branch has commits the last release did not ship, each named
//     with its author (`FJS-D1229`);
//   - the draft and the branch changed the same lines;
//   - the build or the upload failed, in the builder's words.
//
// The branch moves last. The merge commit is pushed to the draft and built from
// there, and only a deploy that succeeded moves the site's branch to it, so a
// failed build leaves the branch where the last release left it and the next
// publish is not refused over the owner's own merge.
//
// A first release is the site's branch as it stands, built and deployed: it is
// how a site comes to have the recorded release a publish measures from.
//
// A publish whose process died is settled by the job's next attempt, which asks
// the live address what happened and never builds again.

import { ADDRESS_WAIT_SECONDS, waitForAddress } from './await-address.ts'
import { StaleDraft, type Author } from './checkout.ts'
import { buildCommit, logTail, observe, type Engine } from './engine.ts'
import { isOpen, LANDING_MS, LANDING_TRIES, type Schedule } from './schedules.ts'
import type { Release, ReleaseEnd, Releases, SystemSite } from './sites.ts'

/** The commit the last successful release shipped, or null when none recorded one. */
export const releasedCommit = async (releases: Releases): Promise<string | null> =>
  (await releases.list({ limit: 1, outcome: 'succeeded' }))[0]?.commit ?? null

/** A release still queued or running, which a second one waits for. */
export const releaseInFlight = async (releases: Releases): Promise<Release | null> =>
  (await releases.list({ limit: 1, outcome: 'queued' }))[0] ?? (await releases.list({ limit: 1, outcome: 'running' }))[0] ?? null

// The steps from which something may have reached the live site.
const DEPLOY  = 'Build and deploy'
const ADVANCE = 'Advance branch'

type Shipped = Pick<ReleaseEnd, 'output' | 'commit' | 'url' | 'filesUploaded'>
type Step = <T>(name: string, fn: () => Promise<T>) => Promise<T>

/**
 * Run the queued release step by step. Every ending is on its record, and a
 * run that finds the release already started settles it instead.
 */
export function runPublish(engine: Engine, siteId: string, releaseId: string, publisher: Author, scheduleId?: string): Promise<{ outcome: string }> {
  // An attempt past its timeout goes on running here, and it writes its own end.
  const running = engine.publishing.get(releaseId)
  if (running) return running
  const run = publishOnce(engine, siteId, releaseId, publisher, scheduleId).finally(() => engine.publishing.delete(releaseId))
  engine.publishing.set(releaseId, run)
  return run
}

async function publishOnce(engine: Engine, siteId: string, releaseId: string, publisher: Author, scheduleId?: string): Promise<{ outcome: string }> {
  const releases = engine.sites.releases(siteId)
  const started  = await releases.start(releaseId)
  const release  = started ?? await releases.get(releaseId)
  if (!release || release.outcome === 'queued') return { outcome: 'missing' }
  let current: string | null = started ? null : release.step
  let site: SystemSite | null = null
  const step: Step = async (name, fn) => {
    current = name
    await releases.step(release.id, name)
    return fn()
  }
  const ended = async (outcome: 'succeeded' | 'failed', words: string | null) => {
    const schedule = await endSchedule(engine, scheduleId, outcome, words)
    await observe(engine, 'published', {
      site: { id: siteId, name: site?.name ?? 'your website' }, release, outcome, step: outcome === 'failed' ? current : null,
      ...(schedule ? { schedule } : {}),
    })
    return { outcome }
  }
  if (!started && release.outcome !== 'running') {
    // It ended, and the process died before saying so. The schedule is written
    // first and the notice after, so an open one means nobody was told.
    const schedule = scheduleId ? await engine.schedules?.get(scheduleId) : null
    if (!schedule || !isOpen(schedule)) return { outcome: 'already ended' }
    site = await engine.sites.system(siteId)
    return ended(release.outcome as 'succeeded' | 'failed', release.output)
  }
  try {
    site = await engine.sites.system(siteId)
    if (!site) throw new Error('this site is no longer here')
    const shipped = !started
      ? await settle(engine, site, release, releases, step)
      : release.draft
        ? await publishDraft(engine, site, release.draft, publisher, releases, step, scheduleId)
        : await firstRelease(engine, site, releases, step)
    await releases.finish(release.id, { outcome: 'succeeded', step: current, ...shipped })
    return ended('succeeded', null)
  } catch (err) {
    const output = (err as Error).message ?? 'unknown error'
    await releases.finish(release.id, { outcome: 'failed', step: current, output })
    return ended('failed', output)
  }
}

/** The schedule a release came from, ended as it did, or null where it came from none. */
async function endSchedule(engine: Engine, id: string | undefined, outcome: 'succeeded' | 'failed', words: string | null): Promise<Schedule | null> {
  if (!id || !engine.schedules) return null
  // The first line is ours; a build's log follows it, and the release keeps that.
  const end = outcome === 'succeeded'
    ? { state: 'published' as const, reason: null }
    : { state: 'failed' as const, reason: (words ?? 'it did not go live').split('\n')[0].replace(/:$/, '') }
  try {
    const schedule = await engine.schedules.get(id)
    await engine.schedules.end(id, end)
    return schedule && { ...schedule, ...end }
  } catch (err) {
    engine.log.warn('a release ended and its schedule could not be', { schedule: id, error: (err as Error).message })
    return null
  }
}

/**
 * A release whose process died, ended by what is true of the live site. It
 * never builds: a second deploy could put this version over a newer one.
 *
 * Nothing is uploaded before `Build and deploy`. From there on only the live
 * address knows, so it is asked for the commit; one that serves it has shipped,
 * and what is left of the publish is done.
 */
async function settle(engine: Engine, site: SystemSite, release: Release, releases: Releases, step: Step): Promise<Shipped> {
  if (release.step !== DEPLOY && release.step !== ADVANCE)
    throw new Error('interrupted — the app stopped before this publish finished. Your live site is unchanged; publish again')

  const { core } = engine
  const [last] = await releases.list({ limit: 1, outcome: 'succeeded' })
  // A first release has none before it to have named the address.
  const url    = last?.url ?? release.url ?? (site.isDomainAttached && site.domain ? `https://${site.domain}` : null)
  const merged = release.draft && last?.commit ? await core.mergeOf(site, release.draft, last.commit) : null
  const commit = release.draft ? merged?.commit : (await core.siteBranch(site)).head
  const wait   = (engine.addressWaitSeconds ?? ADDRESS_WAIT_SECONDS) * 1000
  if (!url || !commit || !(await waitForAddress(url, commit, { timeoutMs: wait })).served)
    throw new Error('interrupted — the app stopped while this was going live, and your live site does not show it. Publish again')

  if (merged) await step(ADVANCE, () => core.advanceBase(site, merged))
  return { output: `${commit.slice(0, 7)} is live. The app stopped part-way through, and the live address was asked for the rest`, commit, url }
}

async function firstRelease(engine: Engine, site: SystemSite, releases: Releases, step: Step): Promise<Shipped> {
  const released = await releasedCommit(releases)
  if (released) throw new Error(`this site already has a release (${released.slice(0, 7)}) — publish a draft instead`)
  const { branch, head } = await engine.core.siteBranch(site)
  const live = await step(DEPLOY, () => buildCommit(engine, site, { commit: head, branch }))
  if (live.outcome !== 'succeeded') throw new Error(`the build failed:\n${logTail(live.log)}`)
  return {
    output: `${branch} at ${head.slice(0, 7)} is live, the site's first recorded release`,
    commit: head, url: live.url, filesUploaded: live.filesUploaded,
  }
}

async function publishDraft(engine: Engine, site: SystemSite, draft: string, publisher: Author, releases: Releases, step: Step, scheduleId?: string): Promise<Shipped> {
  const { core } = engine
  const checked = await step('Validate', async () => {
    const released = await releasedCommit(releases)
    if (!released) throw new Error('no release of this site is recorded, so what is live is unknown — an administrator makes its first release first')
    const { base, head, commits } = await core.unreleased(site, released)
    if (commits.length) throw new Error(
      `${base} has ${commits.length} commit${commits.length === 1 ? '' : 's'} the live site does not: `
      + commits.map((c) => `${c.id.slice(0, 7)} by ${c.author} (${c.subject})`).join('; ')
      + ` — ${[...new Set(commits.map((c) => c.author))].join(' and ')} deploys ${commits.length === 1 ? 'it' : 'them'} first`)
    return head
  })
  const merged = await step('Merge', async () => {
    if (!scheduleId) return core.mergeDraft(site, draft, publisher, `Publish ${draft}`, checked)
    for (let tries = 1; ; tries++) {
      // Read now, and not when it was queued: a publisher's save since then is approved too.
      const schedule = await engine.schedules?.get(scheduleId)
      if (!schedule) throw new Error('its schedule is no longer there, so which version was approved is unknown')
      try {
        return await core.mergeDraft(site, draft, publisher, `Publish ${draft}`, checked, schedule.head)
      } catch (err) {
        if (!(err instanceof StaleDraft) || tries === LANDING_TRIES) throw err
        await Bun.sleep(LANDING_MS)
      }
    }
  })
  const { branch } = merged.draft
  const live = await step(DEPLOY, () => buildCommit(engine, site, { commit: merged.commit, branch }))
  if (live.outcome !== 'succeeded') throw new Error(`the build failed, so ${merged.base} stays where it was:\n${logTail(live.log)}`)
  const { draftKept } = await step(ADVANCE, () => core.advanceBase(site, merged))
  return {
    output: `${branch} into ${merged.base} as ${merged.commit.slice(0, 7)} (${merged.paths.join(', ')}); `
      + (draftKept ? `${branch} is kept, since a save landed on it during the publish` : `${branch} is removed`),
    commit: merged.commit, url: live.url, filesUploaded: live.filesUploaded,
  }
}
