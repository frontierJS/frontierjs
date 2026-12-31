// server/jobs.ts — the runs a call queues: a draft's preview, a release and an
// ask, and the one the app's clock does, a schedule come due.
//
// Each is the app's own work, dispatched `actor: null`: the method that queued
// it asked `Sites.open` for the caller, and the run reads the site's
// credentials as the app. A preview and an ask take one attempt: a build that
// failed fails the same way again, and an ask would spend again. A publish takes
// more, and a later one never builds: it settles what a dead process left
// (`publish.ts`).

import { defineJob, type DispatchOptions, type JobDefinition } from '@frontierjs/caravan'
import type { App } from '@frontierjs/junction'
import { ASK_TIMEOUT_MS, askDraft } from './ask.ts'
import type { Author } from './checkout.ts'
import type { Engine } from './engine.ts'
import { buildDraftPreview, markPreview, previewStatuses, type CutOff } from './previews.ts'
import { runPublish } from './publish.ts'
import { failSchedule, followSchedule, runScheduled, type PublishJob } from './schedules.ts'

/** A build's own bound. */
const BUILD_TIMEOUT_MS = 30 * 60_000

/** Their own queue: a build holds its slot for up to ninety minutes, and on `default` it starves the app's other jobs. An app sets how many run at once with `caravan({ queues })`. */
export const QUEUE = 'site'

/** How long a schedule waits before it asks again whether the release in its way has ended. */
const AGAIN_MS = 30_000

const SCHEDULED_ATTEMPTS = 3

type OnDraft = { site: string, draft: string, by: string }

export type SiteJobs = ReturnType<typeof siteJobs>

export function siteJobs(engine: Engine) {
  const preview = defineJob<OnDraft>({
    name: 'site:preview',
    queue: QUEUE,
    maxAttempts: 1,
    // Up to three rounds of a build, while saves keep moving the head.
    timeout: 3 * BUILD_TIMEOUT_MS,
    handler: async (ctx) => {
      const { site, draft, by } = ctx.data
      const status = await buildDraftPreview(engine, site, draft, by)
      ctx.app.logger.child('site-preview').info(status?.state ?? 'nothing to build', { site, draft, commit: status?.commit ?? null, error: status?.error ?? null })
    },
  })

  const publish = defineJob<PublishJob>({
    name: 'site:publish',
    queue: QUEUE,
    // `runPublish` writes a failure down rather than throwing it, so what spends
    // one is a dead process or the timeout.
    maxAttempts: 3,
    timeout: BUILD_TIMEOUT_MS + 300_000,
    handler: async (ctx) => {
      const { site, release, publisher, schedule } = ctx.data
      const { outcome } = await runPublish(engine, site, release, publisher, schedule)
      ctx.app.logger.child('site-publish').info(outcome, { site, release })
    },
  })

  const scheduled: JobDefinition<{ schedule: string, turn: number }> = defineJob<{ schedule: string, turn: number }>({
    name: 'site:scheduled',
    queue: QUEUE,
    // A repository that cannot be reached for a moment is not a failed schedule.
    maxAttempts: SCHEDULED_ATTEMPTS,
    retryDelay: [5_000, 30_000],
    timeout: 300_000,
    handler: async (ctx) => {
      const { schedule: id, turn } = ctx.data
      const app = ctx.app as unknown as App
      const log = ctx.app.logger.child('site-scheduled')
      try {
        const { outcome } = await runScheduled(engine, id, {
          dispatchPublish: (data) => dispatchPublish(app, data),
          isDispatched: (release) => app.jobs.find(publishId(release)) !== null,
          later: () => dispatchScheduled(app, id, turn + 1, AGAIN_MS),
        })
        log.info(outcome, { schedule: id })
      } catch (err) {
        if (ctx.attempts < SCHEDULED_ATTEMPTS) throw err
        log.warn('gave up', { schedule: id, error: (err as Error).message })
        const left = await engine.schedules?.get(id)
        // One that has its release is ended by that release.
        if (left && !left.release) await failSchedule(engine, left, 'something went wrong before it could be published. Publish it yourself, or schedule it again')
        else throw err
      }
    },
  })

  const ask = defineJob<OnDraft & { author: Author }>({
    name: 'site:ask',
    queue: QUEUE,
    maxAttempts: 1,
    // The run stops itself at ASK_TIMEOUT_MS; the git around it is the rest.
    timeout: ASK_TIMEOUT_MS + 120_000,
    handler: async (ctx) => {
      const { site, draft, by, author } = ctx.data
      const status = await askDraft(engine, site, draft, author)
      if (status?.state === 'kept') await draftMoved(ctx.app as unknown as App, { site, draft, by }, status.kept!)
      ctx.app.logger.child('site-ask').info(status?.state ?? 'nothing queued', { site, draft, files: status?.files.length ?? 0, cost: status?.cost ?? null, error: status?.error ?? null })
    },
  })

  const dispatch = <T>(app: App, job: JobDefinition<T>, data: T, opts: DispatchOptions) =>
    app.jobs.dispatch(job, data, { ...opts, actor: null, tenant: null })

  /** The site's preview builds whose process died. */
  function cutOffPreviews(app: App, site: string): CutOff[] {
    const dead = app.jobs.list({ queue: QUEUE, status: 'dead', limit: 10_000 })
    return dead.filter((job) => job.name === preview.name).flatMap((job) => {
      const data = JSON.parse(job.data) as OnDraft
      return data.site === site ? [{ draft: data.draft, at: job.finished_at ?? 0 }] : []
    })
  }

  /** Queue the draft's preview, and say so unless a build is already on it: that build picks up the newest head itself. */
  async function queuePreview(app: App, data: OnDraft, head: string): Promise<void> {
    await dispatch(app, preview, data, { unique: `site:preview:${data.site}:${data.draft}` })
    if (previewStatuses(engine.dir, data.site)[data.draft]?.state !== 'building') markPreview(engine.dir, data.site, data.draft, { state: 'queued', commit: head })
  }

  /**
   * A draft has a new version, made by `data.by`: its schedule follows and its
   * preview is queued. Never for a version that was there already, or building
   * an editor's save again would approve it.
   */
  async function draftMoved(app: App, data: OnDraft, head: string): Promise<void> {
    await followSchedule(engine, data.site, data.draft, head, data.by)
    await queuePreview(app, data, head)
  }

  // Named by the release: a second publish of one site is refused by the service, on the release rows.
  const publishId = (release: string) => `site:publish:${release}`
  const dispatchPublish = (app: App, data: PublishJob) => dispatch(app, publish, data, { id: publishId(data.release) })

  // `unique` holds for as long as the run does, so a run asking for the next one names another turn.
  const dispatchScheduled = (app: App, id: string, turn = 0, delay = 0) =>
    dispatch(app, scheduled, { schedule: id, turn }, { unique: `site:scheduled:${id}${turn ? `:${turn}` : ''}`, delay })

  return {
    definitions: [preview, publish, ask, scheduled] as JobDefinition<any>[],
    queuePreview,
    draftMoved,
    cutOffPreviews,
    dispatchAsk: (app: App, data: OnDraft & { author: Author }) =>
      dispatch(app, ask, data, { unique: `site:ask:${data.site}:${data.draft}` }),
    dispatchPublish,
    dispatchScheduled,
  }
}
