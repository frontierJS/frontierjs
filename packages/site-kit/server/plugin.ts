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

    register(app: App) {
      engine.log = app.logger.child('site-drafts')
      answerEditorPath(app)
    },

    // In boot() so the app's own services all exist and a collision is seen.
    boot(app: App) {
      if (app.services.has('drafts')) throw new Error("[site-kit] this app already has a service named 'drafts', which the site editor calls by that name. Rename the app's.")
      app.services.register(draftsService(engine, jobs))
      for (const job of jobs.definitions) app.jobs.handle(job)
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
  // Read at the request: the prefix is settled once the app has booted.
  const prefixed = () => `${String(app.config.apiPrefix ?? '').replace(/\/+$/, '')}/drafts`
  for (const method of ['GET', 'POST'] as const) {
    router.add(method, '/drafts', (ctx) => {
      const hit = prefixed() === '/drafts' ? null : router.lookup(method, prefixed())
      if (!hit) throw new Error(`no ${method} ${prefixed()} to answer /drafts with`)
      // The service route reads its name off the path it matched.
      ctx.route = { ...ctx.route, ...hit.params }
      return hit.route.handler(ctx)
    })
  }
}
