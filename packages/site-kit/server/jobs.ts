// server/jobs.ts — the three runs a call queues: a draft's preview, a release,
// and an ask.
//
// Each is the app's own work, dispatched `actor: null`: the method that queued
// it asked `Sites.open` for the caller, and the run reads the site's
// credentials as the app. One attempt each. A build that failed fails the same
// way again, a publish half done has already merged, and an ask would spend
// again.

import { defineJob, type DispatchOptions, type JobDefinition } from '@frontierjs/caravan'
import type { App } from '@frontierjs/junction'
import { ASK_TIMEOUT_MS, askDraft } from './ask.ts'
import type { Author } from './checkout.ts'
import type { Engine } from './engine.ts'
import { buildDraftPreview, markPreview, previewStatuses } from './previews.ts'
import { runPublish } from './publish.ts'

/** A build's own bound. */
const BUILD_TIMEOUT_MS = 30 * 60_000

type OnDraft = { site: string, draft: string, by: string }

export type SiteJobs = ReturnType<typeof siteJobs>

export function siteJobs(engine: Engine) {
  const preview = defineJob<OnDraft>({
    name: 'site:preview',
    maxAttempts: 1,
    // Up to three rounds of a build, while saves keep moving the head.
    timeout: 3 * BUILD_TIMEOUT_MS,
    handler: async (ctx) => {
      const { site, draft, by } = ctx.data
      const status = await buildDraftPreview(engine, site, draft, by)
      ctx.app.logger.child('site-preview').info(status?.state ?? 'nothing to build', { site, draft, commit: status?.commit ?? null, error: status?.error ?? null })
    },
  })

  const publish = defineJob<{ site: string, release: string, publisher: Author }>({
    name: 'site:publish',
    maxAttempts: 1,
    timeout: BUILD_TIMEOUT_MS + 300_000,
    handler: async (ctx) => {
      const { site, release, publisher } = ctx.data
      const { outcome } = await runPublish(engine, site, release, publisher)
      ctx.app.logger.child('site-publish').info(outcome, { site, release })
    },
  })

  const ask = defineJob<OnDraft & { author: Author }>({
    name: 'site:ask',
    maxAttempts: 1,
    // The run stops itself at ASK_TIMEOUT_MS; the git around it is the rest.
    timeout: ASK_TIMEOUT_MS + 120_000,
    handler: async (ctx) => {
      const { site, draft, by, author } = ctx.data
      const status = await askDraft(engine, site, draft, author)
      if (status?.state === 'kept') await queuePreview(ctx.app as unknown as App, { site, draft, by }, status.kept!)
      ctx.app.logger.child('site-ask').info(status?.state ?? 'nothing queued', { site, draft, files: status?.files.length ?? 0, cost: status?.cost ?? null, error: status?.error ?? null })
    },
  })

  const dispatch = <T>(app: App, job: JobDefinition<T>, data: T, opts: DispatchOptions) =>
    app.jobs.dispatch(job, data, { ...opts, actor: null, tenant: null })

  /** Queue the draft's preview, and say so unless a build is already on it: that build picks up the newest head itself. */
  async function queuePreview(app: App, data: OnDraft, head: string): Promise<void> {
    await dispatch(app, preview, data, { unique: `site:preview:${data.site}:${data.draft}` })
    if (previewStatuses(engine.dir, data.site)[data.draft]?.state !== 'building') markPreview(engine.dir, data.site, data.draft, { state: 'queued', commit: head })
  }

  return {
    definitions: [preview, publish, ask] as JobDefinition<any>[],
    queuePreview,
    dispatchAsk: (app: App, data: OnDraft & { author: Author }) =>
      dispatch(app, ask, data, { unique: `site:ask:${data.site}:${data.draft}` }),
    // Named by the release: a second publish of one site is refused by the service, on the release rows.
    dispatchPublish: (app: App, data: { site: string, release: string, publisher: Author }) =>
      dispatch(app, publish, data, { id: `site:publish:${data.release}` }),
  }
}
