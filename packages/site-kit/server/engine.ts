// server/engine.ts — what every part of the site editor's server half is handed:
// the app's options, resolved, and the one build both a preview and a publish run.

import { siteCheckout, type SiteCheckout } from './checkout.ts'
import { editableRules, type EditableRules } from './editable.ts'
import { ADDRESS_WAIT_SECONDS, waitForAddress } from './await-address.ts'
import type { Release, Site, SiteCloudflare, Sites, SystemSite } from './sites.ts'

export interface BuildRequest {
  /** The site with its git and Cloudflare credentials, read as the app and never from a request. */
  site: SystemSite & { cloudflare: SiteCloudflare }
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

/** Where one ask's run of Claude Code happens, and the one credential it runs on. */
export interface AskBox {
  /** The program started: `claude`, or a wrapper that starts it in a container. */
  bin: string
  /** Where each run's folder is made, when the box cannot read just anywhere; absent is the system's temp folder. */
  workRoot?: string
  /** The only credential the run is given. A changed file or a reply holding its value is never kept. */
  credential: { name: string, value: string }
  /** The run's whole environment beside the credential: nothing of the app's own is inherited. */
  envFor(dir: string, name: string): Record<string, string>
  /**
   * For a box that cannot read `dir`: put its files where it can, and answer
   * how they come back. That is called after a run that finished, and makes
   * `dir` hold what the run left; a throw there fails the ask, and nothing is kept.
   */
  prepare?(dir: string, name: string): Promise<() => Promise<void>>
  /** Remove whatever the run called `name` left. Called when a run is over, however it ended, and first at a timeout, which has signalled the process group. */
  stop?(name: string): unknown
}

/** The box a site's asks run in, or why there is none, in words for whoever asked. Asked again when the run starts. */
export type AskFor = (siteId: string) => AskBox | { refused: string } | Promise<AskBox | { refused: string }>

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
  /** Told after the fact. A throw is logged and changes nothing. */
  observers?: {
    /** A release ended. */
    published?(event: Published): unknown
    /** A draft's build ended, before its preview reads ready. */
    previewed?(event: Previewed): unknown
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
}

export function createEngine(options: SiteDraftsOptions): Engine {
  return {
    ...options,
    core:  siteCheckout({ dir: options.dir, env: options.env }),
    rules: editableRules({ components: options.components }),
    log:   { warn: (message, meta) => console.warn(message, meta ?? '') },
  }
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
  const { cloudflare } = site
  if ('refused' in cloudflare) return { outcome: 'failed', seconds: 0, log: cloudflare.refused }
  let result: BuildResult
  try {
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
