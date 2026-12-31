// server/sites.ts — the seam between the site editor and an app's own rows.
//
// The engine never reads an app's tables, and an app never runs git. An app
// implements `Sites` over whatever holds its sites and who may edit them, and
// every method of the drafts service starts at `open`.

import type { GitSite } from './repository.ts'

/** `edit` drafts and previews; `publish` also makes a draft live. */
export type SiteRole = 'edit' | 'publish'

/** A site as the person editing it sees it. */
export interface Site {
  /** Opaque to the engine: it is in the editor's address, and names the site's clone. */
  id: string
  /** What a screen calls it, usually its domain. */
  name: string
}

/** The Cloudflare account and Worker a build uploads to. A null `workerName` leaves the Worker to the site's own wrangler config, which `dockerBox` refuses. */
export interface SiteCloudflare { accountId: string, workerName: string | null, token: string }

/** The site with its credentials, for a job. It never leaves the server. */
export interface SystemSite extends Site, GitSite {
  /** The address its visitors use, which a screen links to; null when it has none. */
  domain: string | null
  /**
   * Asked once a build, and by nothing else: every call an editor makes reads
   * the site, and an app may have to ask Cloudflare for the account. `refused`
   * is why a build cannot upload, in words for whoever asked.
   */
  cloudflare(): SiteCloudflare | { refused: string } | Promise<SiteCloudflare | { refused: string }>
  /** Whether a production deploy serves the site's own domain. False leaves the domain where it is. */
  isDomainAttached: boolean
}

export type ReleaseOutcome = 'queued' | 'running' | 'succeeded' | 'failed'

/** One production release, as the app recorded it. */
export interface Release {
  id: string
  outcome: ReleaseOutcome
  /** The draft it published; null for a site's first release. */
  draft: string | null
  /** What went live. The next publish measures from a succeeded release's. */
  commit: string | null
  /** The address the deploy printed; null until it has. */
  url: string | null
  /** The user who asked for it. */
  by: string | null
  /** The step it is on, or stopped at, and that step's words. */
  step: string | null
  output: string | null
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
}

/** How a release ended. */
export interface ReleaseEnd {
  outcome: 'succeeded' | 'failed'
  step: string | null
  output: string
  commit?: string
  url?: string
  filesUploaded?: number
}

/** One site's production releases, in the app's own record of them. */
export interface Releases {
  /** Newest first. A succeeded release always has its `commit`: the next publish measures from it. */
  list(opts: { limit: number, outcome?: ReleaseOutcome }): Promise<Release[]>
  get(id: string): Promise<Release | null>
  /**
   * Written as the caller, inside their call, so the app's own rules grade who
   * may release. A scheduled publish has no call to be inside: `as` is then
   * whoever scheduled it, by id alone, and the row is written as them.
   */
  queue(release: { draft: string | null, by: string, as?: Caller }): Promise<Release>
  /** Marks a queued release running; null when it is not queued, so a job run twice releases once. */
  start(id: string): Promise<Release | null>
  step(id: string, step: string, output?: string): Promise<void>
  finish(id: string, end: ReleaseEnd): Promise<void>
}

/**
 * Whoever is asking. It is the call's principal, or the id alone when a preview
 * redeems its sign-in and nobody is signed in yet, so an app reads their
 * standing from its rows when the principal does not carry it.
 */
export interface Caller { id: string, [claim: string]: unknown }

/** A user as a commit and a history name them. */
export interface Person { id: string, name: string | null, email: string | null }

/** The key a preview signed in with: its row's id in auth, and the key itself, which is shown nowhere again. */
export interface EditorKey { id: string, key: string, name: string, userId: string, scopes: string[], expiresAt: string }

export interface Sites {
  /**
   * The site and what `me` may do to it, or null. Null is answered as a 404
   * that says nothing about the site, so answer it for a site that is not
   * there and for one that is not theirs alike.
   */
  open(id: string, me: Caller): Promise<{ site: Site, role: SiteRole } | null>
  /** Every site `me` may edit. */
  list(me: Caller): Promise<Array<Site & { role: SiteRole }>>
  /** The users with these ids, in any order, read as the app: a client cannot read another person's row. */
  people(ids: string[]): Promise<Person[]>
  /** The same site for the engine's own work. It checks nobody: `open` answered first, or a job runs on what it queued. */
  system(id: string): Promise<SystemSite | null>
  releases(id: string): Releases
  /**
   * Record the key a preview is about to be handed, for an app that lists and
   * revokes its keys. A throw revokes the key and refuses the sign-in.
   */
  recordKey?(site: Site, key: EditorKey): Promise<void>
}
