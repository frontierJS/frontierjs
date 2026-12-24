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

import type { Author } from './checkout.ts'
import { buildCommit, logTail, observe, type Engine } from './engine.ts'
import type { Release, ReleaseEnd, Releases, SystemSite } from './sites.ts'

/** The commit the last successful release shipped, or null when none recorded one. */
export const releasedCommit = async (releases: Releases): Promise<string | null> =>
  (await releases.list({ limit: 1, outcome: 'succeeded' }))[0]?.commit ?? null

/** A release still queued or running, which a second one waits for. */
export const releaseInFlight = async (releases: Releases): Promise<Release | null> =>
  (await releases.list({ limit: 1, outcome: 'queued' }))[0] ?? (await releases.list({ limit: 1, outcome: 'running' }))[0] ?? null

type Shipped = Pick<ReleaseEnd, 'output' | 'commit' | 'url' | 'filesUploaded'>
type Step = <T>(name: string, fn: () => Promise<T>) => Promise<T>

/** Run the queued release step by step. Every ending is on its record; none throws. */
export async function runPublish(engine: Engine, siteId: string, releaseId: string, publisher: Author): Promise<{ outcome: string }> {
  const releases = engine.sites.releases(siteId)
  const release  = await releases.start(releaseId)
  if (!release) return { outcome: 'missing' }
  let current: string | null = null
  let site: SystemSite | null = null
  const step: Step = async (name, fn) => {
    current = name
    await releases.step(release.id, name)
    return fn()
  }
  const ended = async (outcome: 'succeeded' | 'failed') => {
    await observe(engine, 'published', {
      site: { id: siteId, name: site?.name ?? 'your website' }, release, outcome, step: outcome === 'failed' ? current : null,
    })
    return { outcome }
  }
  try {
    site = await engine.sites.system(siteId)
    if (!site) throw new Error('this site is no longer here')
    const shipped = release.draft
      ? await publishDraft(engine, site, release.draft, publisher, releases, step)
      : await firstRelease(engine, site, releases, step)
    await releases.finish(release.id, { outcome: 'succeeded', step: current, ...shipped })
    return ended('succeeded')
  } catch (err) {
    await releases.finish(release.id, { outcome: 'failed', step: current, output: (err as Error).message ?? 'unknown error' })
    return ended('failed')
  }
}

async function firstRelease(engine: Engine, site: SystemSite, releases: Releases, step: Step): Promise<Shipped> {
  const released = await releasedCommit(releases)
  if (released) throw new Error(`this site already has a release (${released.slice(0, 7)}) — publish a draft instead`)
  const { branch, head } = await engine.core.siteBranch(site)
  const live = await step('Build and deploy', () => buildCommit(engine, site, { commit: head, branch }))
  if (live.outcome !== 'succeeded') throw new Error(`the build failed:\n${logTail(live.log)}`)
  return {
    output: `${branch} at ${head.slice(0, 7)} is live, the site's first recorded release`,
    commit: head, url: live.url, filesUploaded: live.filesUploaded,
  }
}

async function publishDraft(engine: Engine, site: SystemSite, draft: string, publisher: Author, releases: Releases, step: Step): Promise<Shipped> {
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
  const merged = await step('Merge', () => core.mergeDraft(site, draft, publisher, `Publish ${draft}`, checked))
  const { branch } = merged.draft
  const live = await step('Build and deploy', () => buildCommit(engine, site, { commit: merged.commit, branch }))
  if (live.outcome !== 'succeeded') throw new Error(`the build failed, so ${merged.base} stays where it was:\n${logTail(live.log)}`)
  const { draftKept } = await step('Advance branch', () => core.advanceBase(site, merged))
  return {
    output: `${branch} into ${merged.base} as ${merged.commit.slice(0, 7)} (${merged.paths.join(', ')}); `
      + (draftKept ? `${branch} is kept, since a save landed on it during the publish` : `${branch} is removed`),
    commit: merged.commit, url: live.url, filesUploaded: live.filesUploaded,
  }
}
