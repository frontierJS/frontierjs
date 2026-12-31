// server/plugin.ts — `siteDrafts()`, the Junction plugin an app installs to let
// people edit its sites: the drafts service, its jobs, and the path the editor
// posts to.

import type { App, Plugin } from '@frontierjs/junction'
import { draftsService } from './drafts.ts'
import { createEngine, type SiteDraftsOptions } from './engine.ts'
import { siteJobs } from './jobs.ts'
import { isPreviewOrigin } from './previews.ts'

export interface SiteDraftsPlugin extends Plugin {
  /**
   * Whether some site's draft preview is served at this origin. The editor
   * writes from there, so the app's CORS list asks it on every request.
   */
  isPreviewOrigin(origin: string): boolean
  /**
   * The site's branch and its head, for an app with a deploy of its own. The
   * clone is the engine's, and two git calls on one refuse each other.
   */
  siteBranch(siteId: string): Promise<{ branch: string, head: string }>
  /**
   * Publish a schedule whose time has come. The app keeps the clock: mark the
   * schedule due, then call this once that is committed. Calling it twice
   * publishes once, and one that is not due or missed is left alone.
   */
  publishScheduled(app: App, scheduleId: string): Promise<void>
}

/**
 * A site's owner editing it from its own pages. Configure it after `caravan()`,
 * which runs the builds. A photo arrives as one call, so the app's
 * `http.maxBodySize` has to fit one: 10 MB.
 *
 * @example
 * const drafts = siteDrafts({ sites, dir, env, publicUrl, builder })
 * const app = createApp({ config: { http: { cors: { origins: o => o === publicUrl || drafts.isPreviewOrigin(o) } } } })
 * app.configure(caravan())
 * app.configure(drafts)
 */
export function siteDrafts(options: SiteDraftsOptions): SiteDraftsPlugin {
  const engine = createEngine(options)
  const jobs   = siteJobs(engine)
  return {
    name: 'site-drafts',
    requires: ['caravan'],
    isPreviewOrigin: (origin) => isPreviewOrigin(engine.dir, origin),
    async siteBranch(siteId) {
      const site = await engine.sites.system(siteId)
      if (!site) throw new Error('this site is no longer here')
      return engine.core.siteBranch(site)
    },
    async publishScheduled(app, scheduleId) {
      if (!engine.schedules) throw new Error('[site-kit] publishScheduled needs siteDrafts({ schedules })')
      await jobs.dispatchScheduled(app, scheduleId)
    },

    register(app: App) {
      engine.log = app.logger.child('site-drafts')
    },

    // In boot() so the app's own services all exist and a collision is seen.
    boot(app: App) {
      if (app.services.has('drafts')) throw new Error("[site-kit] this app already has a service named 'drafts', which the site editor calls by that name. Rename the app's.")
      app.services.register(draftsService(engine, jobs))
      for (const job of jobs.definitions) app.jobs.handle(job)
      answerEditorPath(app)
    },
  }
}

/**
 * The editor posts to `<origin>/drafts` with no `apiPrefix`, which moves every
 * route a service registers. So that path is answered here too, by the route
 * the service has under the prefix.
 */
function answerEditorPath(app: App) {
  const { router } = app.http
  const prefixed = `/${String(app.config.apiPrefix ?? '')}/drafts`.replace(/\/{2,}/g, '/')
  // With no prefix the service's own route is the editor's path.
  if (prefixed === '/drafts') return
  for (const method of ['GET', 'POST'] as const) {
    // `get`/`post` and not `add`: CORS wraps those two, and a preview is another origin.
    router[method === 'GET' ? 'get' : 'post']('/drafts', (ctx) => {
      const hit = router.lookup(method, prefixed)
      if (!hit) throw new Error(`no ${method} ${prefixed} to answer /drafts with`)
      // The service route reads its name off the path it matched.
      ctx.route = { ...ctx.route, ...hit.params }
      return hit.route.handler(ctx)
    })
  }
}
