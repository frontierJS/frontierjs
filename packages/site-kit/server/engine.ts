// server/engine.ts — what every part of the site editor's server half is handed:
// the app's options, resolved, and the one build both a preview and a publish run.

import type { Stream } from '@frontierjs/conduit-anthropic'
import { siteCheckout, type SiteCheckout } from './checkout.ts'
import { editableRules, type EditableRules } from './editable.ts'
import { ADDRESS_WAIT_SECONDS, waitForAddress } from './await-address.ts'
import type { Schedule, Schedules } from './schedules.ts'
import type { Release, Site, SiteCloudflare, Sites, SystemSite } from './sites.ts'

export interface BuildRequest {
  /** The site with its git and Cloudflare credentials, read as the app and never from a request. */
  site: Omit<SystemSite, 'cloudflare'> & { cloudflare: SiteCloudflare }
  commit: string
  /** The branch `commit` is on, for a builder that clones the repository itself. */
  branch: string
  /** A draft's preview: the alias keeps its link stable across saves, and `editor` is where its Edit button goes. Absent is a production deploy. */
  preview?: { alias: string, editor: string }
  /** Write the commit's whole repository tree into `into`, a new folder inside one that exists, for a builder that wants files. The site is in `site.source.path` of it. */
  exportTree(into: string): Promise<void>
}

export interface BuildResult {
  outcome: 'succeeded' | 'failed'
  /** Where the build is served: a preview's alias, or the address a deploy printed. */
  url?: string
  filesUploaded?: number
  /** The commit the upload's `site-build.txt` holds. Absent when it carries none, and then the address is not waited for. */
  marker?: string
  seconds: number
  log: string
}

/** Builds one commit and uploads it. It answers a failure in words; a throw is recorded as one. */
export type Builder = (request: BuildRequest) => Promise<BuildResult>

/**
 * Where a site's asks are sent: `bindStream(conduit, target)` on an Anthropic
 * target, or why there is none, in words for whoever asked. It is asked again
 * when the run starts. The key stays in the app's conduit.
 */
export type AskFor = (siteId: string) => Stream | { refused: string } | Promise<Stream | { refused: string }>

export interface DraftWaiting {
  site: Site
  draft: string
  /** The draft's head when it was said to be ready: one notice per head is one per version. */
  head: string
  by: { id: string, name: string | null }
}

export interface Published {
  site: Site
  release: Release
  outcome: 'succeeded' | 'failed'
  /** The step a failed publish stopped at. */
  step: string | null
  /** The schedule it came from, as it ended. Absent on one a person pressed. */
  schedule?: Schedule
}

export interface ScheduleHeld {
  site: Site
  schedule: Schedule
  /** The draft's head now, which is not `schedule.head` and will not go live. */
  head: string
}

export interface ScheduleFailed {
  site: Site
  schedule: Schedule
  /** In words for whoever scheduled it. */
  reason: string
}

export interface Previewed {
  site: Site
  draft: string
  branch: string
  commit: string
  /** Who asked for the build. */
  by: string
  startedAt: string
  result: BuildResult
}

export interface SiteDraftsOptions {
  /** The app's sites, who may edit them, and their releases. */
  sites: Sites
  /** Where the clones and the state beside them live. The clones are a cache; losing the state loses each draft's last preview link and ask. */
  dir: string
  /** The app's declared environment, whose keys git's own is stripped of. */
  env: object
  /** The app's public address, where a preview's Edit button goes. */
  publicUrl: string
  builder: Builder
  /** Absent: an ask is refused, saying it is not set up. */
  ask?: AskFor
  /** Let an owner change the site's own `.mesa` components, by hand and by asking. */
  components?: boolean
  /** A package a site may depend on whose guide an ask about a form is given, read from the site's own copy. Used only with `components`. */
  formKit?: { package: string, guide: string }
  /**
   * Tell whoever may publish the site that a draft is ready, and answer how
   * many were told. It is all that `ready` does, so without it `ready` refuses.
   */
  draftWaiting?: (event: DraftWaiting) => Promise<number>
  /** Publishing at a time somebody chose. The app also keeps the clock (`SiteDraftsPlugin.publishScheduled`). Absent: a schedule is refused, saying it is not set up. */
  schedules?: Schedules
  /** Told after the fact. A throw is logged and changes nothing. */
  observers?: {
    /** A release ended. */
    published?(event: Published): unknown
    /** A draft's build ended, before its preview reads ready. */
    previewed?(event: Previewed): unknown
    /**
     * A scheduled draft was edited by somebody who may not publish it, so it
     * will not go live until somebody who may schedules it again. Told on every save that leaves it
     * so: a notice keyed on `schedule.id` and `schedule.head` is one per
     * approved version.
     */
    scheduleHeld?(event: ScheduleHeld): unknown
    /** A schedule ended before it became a release. One that became a release is told by `published`. */
    scheduleFailed?(event: ScheduleFailed): unknown
  }
  /** How long a build's address is waited for once it has uploaded; 0 is no wait. */
  addressWaitSeconds?: number
}

interface Log { warn(message: string, meta?: Record<string, unknown>): void }

export interface Engine extends SiteDraftsOptions {
  core: SiteCheckout
  rules: EditableRules
  /** The app's logger once the plugin is configured. */
  log: Log
  /** The publishes this process is running, by release. */
  publishing: Map<string, Promise<{ outcome: string }>>
  /** The last turn taken on each site (`inTurn`). */
  turns: Map<string, Promise<unknown>>
}

export function createEngine(options: SiteDraftsOptions): Engine {
  return {
    ...options,
    core:  siteCheckout({ dir: options.dir, env: options.env }),
    rules: editableRules({ components: options.components }),
    log:   { warn: (message, meta) => console.warn(message, meta ?? '') },
    publishing: new Map(),
    turns:      new Map(),
  }
}

/**
 * One at a time per site: what decides whether a release may start, and queues
 * it. Two drafts due the same minute would each find no release in flight, and
 * the second deploy would take the first one's change off the live site.
 */
export function inTurn<T>(engine: Engine, site: string, fn: () => Promise<T>): Promise<T> {
  const turn = (engine.turns.get(site) ?? Promise.resolve()).catch(() => {}).then(fn)
  engine.turns.set(site, turn)
  return turn
}

/** Run one observer. */
export async function observe<K extends keyof NonNullable<SiteDraftsOptions['observers']>>(
  engine: Engine, name: K, event: Parameters<NonNullable<NonNullable<SiteDraftsOptions['observers']>[K]>>[0],
): Promise<void> {
  try {
    await (engine.observers?.[name] as ((e: unknown) => unknown) | undefined)?.(event)
  } catch (err) {
    engine.log.warn(`the ${name} observer failed`, { error: (err as Error)?.message ?? String(err) })
  }
}

/** One build of `commit`, answered once its address serves it. A refusal before the builder is a failed result, like the builder's own. */
export async function buildCommit(engine: Engine, site: SystemSite, build: Pick<BuildRequest, 'commit' | 'branch' | 'preview'>): Promise<BuildResult> {
  let result: BuildResult
  try {
    const cloudflare = await site.cloudflare()
    if ('refused' in cloudflare) return { outcome: 'failed', seconds: 0, log: cloudflare.refused }
    result = await engine.builder({
      ...build,
      site: { ...site, cloudflare },
      exportTree: (into) => engine.core.exportCommit(site, build.commit, into),
    })
  } catch (err) {
    return { outcome: 'failed', seconds: 0, log: (err as Error).message }
  }

  const seconds = engine.addressWaitSeconds ?? ADDRESS_WAIT_SECONDS
  if (result.outcome === 'succeeded' && result.url && result.marker && seconds > 0) {
    const waited = await waitForAddress(result.url, result.marker, { timeoutMs: seconds * 1000 })
    if (!waited.served) engine.log.warn(`${result.url} had not caught up to ${result.marker.slice(0, 7)} when the wait ended, and is called ready anyway`, { ...waited })
  }
  return result
}

/** The last lines of a build's log, which is what a failure's record keeps. */
export const logTail = (log: string, lines = 40): string => log.trimEnd().split('\n').slice(-lines).join('\n')
