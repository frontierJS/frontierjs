// src/domain/site/site-release.ts — a static site built and deployed live.
//
// **`releaseSite` is the one way a site goes live.** A developer's Deploy of a
// static `git` App (`deployment-run`'s Build and deploy) and an owner's Publish
// (`outpostBuilder`) both send `/site/publish` to the App's placement, where
// Outpost builds and deploys in throwaway containers (`FJS-D1251`).

import type { App } from '@frontierjs/junction'
import type { Builder } from '@frontierjs/site-kit/server'
import { resolveExecutor, isExecutor, BUILD_TIMEOUT_MS } from '../../providers/executor.ts'

export interface SiteSource { repo: string, branch?: string, path?: string }
export interface UploadAccount { token: string, accountId: string }

/** Send one site command to the App's machine. Throws in the words that refused it. */
async function toMachine(app: App, appId: string, path: '/site/publish' | '/site/preview', body: Record<string, unknown>, { token, accountId }: UploadAccount) {
  const executor = await resolveExecutor(app, appId)
  if (!isExecutor(executor)) throw new Error(executor.reason)
  const reply = await executor.call(path, { app_id: appId, ...body, cloudflare: { token, account_id: accountId } }, { timeoutMs: BUILD_TIMEOUT_MS })
  if (reply.error) throw new Error(reply.error.message)
  return reply.data
}

/**
 * `branch` at `commit` built and deployed as the live site. Answers a note
 * instead of a URL from the stub executor, which issues nothing.
 */
export async function releaseSite(app: App, appId: string, account: UploadAccount, source: SiteSource, branch: string, commit: string):
  Promise<{ commit: string, url: string | null, note?: string }> {
  const live = await toMachine(app, appId, '/site/publish', { source: { kind: 'git', ...source }, branch, commit }, account)
  if (live?.stubbed) return { commit, url: null, note: String(live.note ?? 'stub executor — nothing was deployed') }
  return { commit: String(live?.commit_sha ?? commit), url: live?.url ? String(live.url) : null }
}

/**
 * The site editor's builds, on the machine the App is placed on. It clones the
 * branch itself, so nothing is exported to it.
 */
export function outpostBuilder(app: () => App): Builder {
  return async ({ site, commit, branch, preview }) => {
    const started = performance.now()
    const ended = (outcome: 'succeeded' | 'failed', log: string, url?: string) =>
      ({ outcome, log, seconds: (performance.now() - started) / 1000, ...(url ? { url } : {}) })
    try {
      if (preview) {
        const built = await toMachine(app(), site.id, '/site/preview',
          { source: { kind: 'git', ...site.source }, branch, alias: preview.alias, editor: preview.editor }, site.cloudflare)
        if (built?.stubbed) return ended('failed', String(built.note ?? 'stub executor — nothing was built'))
        return ended('succeeded', '', String(built?.url))
      }
      const live = await releaseSite(app(), site.id, site.cloudflare, site.source, branch, commit)
      // The site's branch moves only past a deploy, and the stub deployed nothing.
      if (live.note) return ended('failed', live.note)
      return ended('succeeded', '', live.url ?? undefined)
    } catch (err) {
      return ended('failed', (err as Error).message)
    }
  }
}
