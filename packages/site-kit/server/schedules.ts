// server/schedules.ts — a draft that goes live at a time somebody chose.
//
// The app keeps the rows and owns the clock: at `publishAt` it marks the
// schedule due and calls the plugin's `publishScheduled`. What runs then is
// here. It is the publish a person would press, asked again from the start:
// may whoever scheduled it still publish, is the draft still the version they
// approved, is another release on its way. Only the approved version ships. A
// save by somebody who may publish approves what it saves; anybody else's ends
// the schedule failed, in words, unless `schedule` again approves it first.
//
// The run may be cut off anywhere and started again. The release is written on
// the schedule before its job is dispatched, and that job is named by the
// release, so one schedule never makes two.

import type { Author } from './checkout.ts'
import { inTurn, observe, type Engine } from './engine.ts'
import { releaseInFlight } from './publish.ts'
import type { Release } from './sites.ts'

export type ScheduleState = 'waiting' | 'due' | 'published' | 'failed' | 'missed' | 'cancelled'

export interface Schedule {
  id: string
  site: string
  draft: string
  /** The version that was approved, last by `approve`, and the only one that may ship. */
  head: string
  /** An ISO instant. */
  publishAt: string
  /** The IANA zone the person chose the time in. */
  timeZone: string
  /** The user who scheduled it, whose standing is asked again when it runs. */
  by: string
  /** `due` from its time until it ends. `missed` is the app's word for one that has not gone live long after its time, and it may still. */
  state: ScheduleState
  /** The release it became. */
  release: string | null
  /** Why it failed, in words. */
  reason: string | null
}

/** The schedules, in the app's own record of them. Every call is the engine's own work: the service has asked for the role. */
export interface Schedules {
  /** The site's waiting, due and missed ones, and each failed one not yet replaced, soonest first. */
  list(site: string): Promise<Schedule[]>
  get(id: string): Promise<Schedule | null>
  /** A new waiting schedule, in place of the draft's open or failed one. */
  set(schedule: Pick<Schedule, 'site' | 'draft' | 'head' | 'publishAt' | 'timeZone' | 'by'>): Promise<Schedule>
  /**
   * Moves the approved `head` on, for a save by somebody who may publish. Asked
   * of a waiting, due or missed one, with a `release` too: until that release
   * merges, their save is still what goes live. `by` stays who scheduled it.
   */
  approve(id: string, head: string): Promise<void>
  /** Asked of a waiting, due or missed one. */
  cancel(id: string): Promise<void>
  /** The release it became. The state stays as it is. */
  started(id: string, release: string): Promise<void>
  /** Asked of a due or missed one: a slow build may land after it was called missed. */
  end(id: string, end: { state: 'published' | 'failed', reason: string | null }): Promise<void>
}

/** Whether it may still publish something. */
export const isOpen = ({ state }: Schedule): boolean => state === 'waiting' || state === 'due' || state === 'missed'

const isRunnable = ({ state }: Schedule): boolean => state === 'due' || state === 'missed'

/** The draft's open schedule, or null. */
export const openSchedule = async (schedules: Schedules, site: string, draft: string): Promise<Schedule | null> =>
  (await schedules.list(site)).find((s) => s.draft === draft && isOpen(s)) ?? null

/** What a publish is dispatched with. The approved version is read off the schedule when it merges, since a save may move it until then. */
export interface PublishJob { site: string, release: string, publisher: Author, schedule?: string }

export interface ScheduledRun {
  dispatchPublish(data: PublishJob): Promise<unknown>
  /** Whether the release's job was ever dispatched. */
  isDispatched(release: string): boolean
  /** Run this schedule again a little later. */
  later(): Promise<unknown>
}

/**
 * A save is pushed a moment before it is approved, so a version that is not the
 * approved one is looked at again before it is refused.
 */
export const LANDING_TRIES = 3
export const LANDING_MS    = 1_000

const NOT_YOURS = 'whoever scheduled it may no longer publish this website'
const GONE      = 'the draft is no longer there'
const EDITED    = 'the draft was edited after it was scheduled, so it did not go live. Schedule it again to approve the new version'

/** Turn a due schedule into a release. Safe to run twice. */
export async function runScheduled(engine: Engine, id: string, run: ScheduledRun): Promise<{ outcome: string }> {
  for (let tries = 1; ; tries++) {
    const ran = await runOnce(engine, id, run, tries === LANDING_TRIES)
    if (ran) return ran
    await Bun.sleep(LANDING_MS)
  }
}

/** Null where the draft is not the approved version and it is not the `last` try. */
async function runOnce(engine: Engine, id: string, run: ScheduledRun, last: boolean): Promise<{ outcome: string } | null> {
  const { schedules, sites, core } = engine
  const named = await schedules?.get(id)
  if (!schedules || !named) return { outcome: 'missing' }

  return inTurn(engine, named.site, async () => {
    // Read again in turn: it may have been cancelled, or run, while this waited.
    const schedule = await schedules.get(id)
    if (!schedule || !isRunnable(schedule)) return { outcome: 'not due' }
    const { site: siteId, draft, by } = schedule

    const publish = async (release: string) => {
      const [p] = await sites.people([by])
      const publisher = { name: p?.name || p?.email || 'Unknown', email: p?.email ?? '' }
      await run.dispatchPublish({ site: siteId, release, publisher, schedule: id })
      return { outcome: 'publishing' }
    }
    if (schedule.release) return publish(schedule.release)

    const opened = await sites.open(siteId, { id: by })
    const site   = opened?.role === 'publish' ? await sites.system(siteId) : null
    if (!site) return failSchedule(engine, schedule, NOT_YOURS)
    const found = (await core.listDrafts(site)).find((d) => d.name === draft)
    if (!found) return failSchedule(engine, schedule, GONE)
    if (found.head !== schedule.head) return last ? failSchedule(engine, schedule, EDITED) : null

    const releases = sites.releases(siteId)
    const flight   = await releaseInFlight(releases)
    if (flight && !isLeftBehind(flight, run, schedule)) {
      await run.later()
      return { outcome: 'waiting for another release' }
    }
    const release = flight ?? await releases.queue({ draft, by, as: { id: by } })
    await schedules.started(id, release.id)
    return publish(release.id)
  })
}

// Queued by a run of this schedule that died before writing it down: nothing
// else queues without dispatching in the same turn, and it would be waited for
// forever.
const isLeftBehind = (release: Release, run: ScheduledRun, { draft, by }: Schedule): boolean =>
  release.outcome === 'queued' && release.draft === draft && release.by === by && !run.isDispatched(release.id)

/** End a schedule that never became a release, and say so. */
export async function failSchedule(engine: Engine, schedule: Schedule, reason: string): Promise<{ outcome: string }> {
  await engine.schedules!.end(schedule.id, { state: 'failed', reason })
  const site = await engine.sites.system(schedule.site).catch(() => null)
  await observe(engine, 'scheduleFailed', {
    site: { id: schedule.site, name: site?.name ?? 'your website' }, schedule: { ...schedule, state: 'failed', reason }, reason,
  })
  return { outcome: 'failed' }
}

/**
 * A scheduled draft has a new version, saved by `by`. One who may publish the
 * site approves it by saving it. Anybody else's holds the schedule, and so does
 * a publisher's save on top of theirs: approving that would put live the words
 * nobody has approved.
 */
export function followSchedule(engine: Engine, siteId: string, draft: string, head: string, by: string): Promise<void> {
  const { schedules, sites, core } = engine
  if (!schedules) return Promise.resolve()
  // In turn, so two saves in a row are followed in the order they landed.
  return inTurn(engine, siteId, async () => {
    try {
      const schedule = await openSchedule(schedules, siteId, draft)
      if (!schedule || schedule.head === head) return
      const site = await sites.system(siteId)
      if (!site) return
      if ((await core.parentOf(site, head)) === schedule.head && (await sites.open(siteId, { id: by }))?.role === 'publish')
        return await schedules.approve(schedule.id, head)
      // With a release on its way, `published` tells how it ended.
      if (!schedule.release) await observe(engine, 'scheduleHeld', { site: { id: siteId, name: site.name }, schedule, head })
    } catch (err) {
      // The save has landed; it is not refused over its schedule.
      engine.log.warn('could not check the draft for a schedule', { site: siteId, draft, error: (err as Error).message })
    }
  })
}
