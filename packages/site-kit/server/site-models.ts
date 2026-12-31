// server/site-models.ts — `Sites` over the two models this package ships
// (`@frontierjs/site-kit/schema.lite`), for an app that keeps its sites in them.
//
// **A site is read on the caller's own client**, so the app's gates and policies
// decide what they see, and a release is queued the same way. The role comes
// first and opens nothing by itself: a person the app calls a publisher and
// whose client cannot read the row gets null, as for a site that is not there.
//
// Everything a run reports is written as the app, since Deployment is updated
// at SYSTEM: an outcome is what the build said, not what a person did.

import { $, Conflict } from '@frontierjs/junction'
import type { Previewed } from './engine.ts'
import { gitCredential, repoUrl, type GitCredential } from './repository.ts'
import type { Caller, Person, Release, ReleaseOutcome, Releases, Site, SiteCloudflare, SiteRole, Sites, SystemSite } from './sites.ts'

/** The calls made of one model. A Litestone client's accessor has them all. */
export interface SiteTable {
  findMany(args?: object): Promise<unknown>
  findFirst(args?: object): Promise<unknown>
  create(args: object): Promise<unknown>
  update(args: object): Promise<unknown>
}

/** A Litestone client over a schema holding `Site` and `Deployment`. */
export interface SiteDb {
  site: SiteTable
  deployment: SiteTable
  /** Read for `people` alone: `@frontierjs/auth`'s model. */
  user?: SiteTable
  asSystem(): SiteDb
}

/** What the engine reads of a `Site` row. */
export interface SiteRow {
  id: string
  domain: string
  repository: string | null
  sitePath?: string | null
  productionBranch: string
  cloudflareAccountId?: string | null
  workerName?: string | null
  /** Both tokens are @secret, so only a row read as the system has them. */
  cloudflareToken?: string | null
  gitUsername?: string | null
  gitToken?: string | null
  isDomainAttached?: boolean | null
}

interface DeploymentRow {
  id: string
  outcome: ReleaseOutcome
  draft: string | null
  commit: string | null
  url: string | null
  requestedById: string
  step: string | null
  output: string | null
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
}

export interface SiteModelsOptions {
  /** The client the rows are in. Asked again at each call, so a database per tenant can be opened late. */
  db: () => SiteDb | Promise<SiteDb>
  /**
   * Whoever is asking: their own client, and what they may do to a site.
   * `me` may be an id alone (see `Caller`), so read their standing from your
   * rows when it does not carry it. `roleOf` is asked of any site in the
   * database, another tenant's included; the client is what keeps those shut.
   */
  caller(me: Caller): Standing | Promise<Standing>
  /** An organization's GitHub token, for a github.com site that has none of its own. */
  githubToken?: string | null
  /** Where the app keeps the repository of a site whose `repository` is null. */
  heldAt?(siteId: string): string
}

export interface Standing {
  /** `db.$setAuth(principal)`, or the request's own client. */
  db: Pick<SiteDb, 'site' | 'deployment'>
  roleOf(siteId: string): SiteRole | null
}

export interface SiteModels extends Sites {
  /** A draft's build as a `Deployment` row. Pass it as `observers.previewed`. */
  recordPreview(event: Previewed): Promise<void>
}

/**
 * `Sites` for an app whose schema holds this package's `Site` and `Deployment`.
 *
 * @example
 * const sites = siteModels({
 *   db: () => db,
 *   caller: async (me) => {
 *     const principal = await principalOf(me)
 *     return { db: db.$setAuth(principal), roleOf: () => principal.isAdmin ? 'publish' : null }
 *   },
 * })
 * app.configure(siteDrafts({ sites, observers: { previewed: sites.recordPreview }, ...rest }))
 */
export function siteModels(options: SiteModelsOptions): SiteModels {
  const sys = async () => (await options.db()).asSystem()

  return {
    async open(id, me) {
      const { db, roleOf } = await options.caller(me)
      const role = roleOf(id)
      const row  = role && await db.site.findFirst({ where: { id } }) as SiteRow | null
      return role && row ? { site: asSite(row), role } : null
    },

    async list(me) {
      const { db, roleOf } = await options.caller(me)
      const every = await (await sys()).site.findMany({ select: { id: true } }) as { id: string }[]
      const roles = new Map(every.flatMap(({ id }) => { const role = roleOf(id); return role ? [[id, role] as const] : [] }))
      if (!roles.size) return []
      const rows = await db.site.findMany({ where: { id: { in: [...roles.keys()] } }, orderBy: { domain: 'asc' } }) as SiteRow[]
      return rows.map((row) => ({ ...asSite(row), role: roles.get(row.id)! }))
    },

    async people(ids) {
      const rows = await (await sys()).user!.findMany({ where: { id: { in: ids } } }) as Person[]
      return rows.map(({ id, name, email }) => ({ id, name, email }))
    },

    async system(id) {
      const row = await (await sys()).site.findFirst({ where: { id } }) as SiteRow | null
      return row && systemSite(row, options)
    },

    releases: (id) => releasesOf(id, sys, options),

    async recordPreview({ site, draft, branch, commit, by, startedAt, result }) {
      await (await sys()).deployment.create({
        data: {
          siteId: site.id, branch, draft, commit, startedAt,
          requestedById:   by,
          target:          'preview',
          outcome:         result.outcome,
          step:            'Build',
          output:          result.log ? tail(result.log) : null,
          url:             result.url ?? null,
          filesUploaded:   result.filesUploaded ?? null,
          durationSeconds: Math.round(result.seconds),
          finishedAt:      now(),
        },
      })
    },
  }
}

const now  = () => new Date().toISOString()
/** The end of a log: what failed is there, and a row is read by a page. */
const tail = (text: string) => text.slice(-8000)

const asSite = (row: SiteRow): Site => ({ id: row.id, name: row.domain })

// ─── The site with its credentials ───────────────────────────────────────

/** The login for a site's git calls, or null for a repository the app holds itself. */
export function siteCredential(row: Pick<SiteRow, 'repository' | 'gitUsername' | 'gitToken'>, githubToken?: string | null): GitCredential | null {
  if (row.repository == null) return null
  return gitCredential({ repository: row.repository, username: row.gitUsername, token: row.gitToken, githubToken })
}

function systemSite(row: SiteRow, { githubToken, heldAt }: SiteModelsOptions): SystemSite {
  if (row.repository == null && !heldAt) throw new Conflict(`${row.domain} names no repository — an administrator sets it first`)
  return {
    ...asSite(row),
    domain: row.domain,
    source: {
      repo:   row.repository == null ? heldAt!(row.id) : repoUrl(row.repository),
      branch: row.productionBranch,
      ...(row.sitePath ? { path: row.sitePath } : {}),
    },
    credential:       siteCredential(row, githubToken),
    cloudflare:       () => cloudflareOf(row),
    isDomainAttached: row.isDomainAttached === true,
  }
}

function cloudflareOf(row: SiteRow): SiteCloudflare | { refused: string } {
  if (!row.cloudflareToken || !row.cloudflareAccountId)
    return { refused: `${row.domain} has no Cloudflare account connected — an administrator connects its token first` }
  if (!row.workerName) return { refused: `${row.domain} names no Worker to upload to — an administrator sets it first` }
  return { accountId: row.cloudflareAccountId, workerName: row.workerName, token: row.cloudflareToken }
}

// ─── The release record ──────────────────────────────────────────────────

const releaseOf = ({ id, outcome, draft, commit, url, requestedById, step, output, createdAt, startedAt, finishedAt }: DeploymentRow): Release =>
  ({ id, outcome, draft, commit, url, by: requestedById, step, output, createdAt, startedAt, finishedAt })

function releasesOf(siteId: string, sys: () => Promise<SiteDb>, options: SiteModelsOptions): Releases {
  const mine = { siteId, target: 'production' }
  const rows = async () => (await sys()).deployment
  const read = async (id: string) => await (await rows()).findFirst({ where: { ...mine, id } }) as DeploymentRow | null

  return {
    async list({ limit, outcome }) {
      const succeeded = outcome === 'succeeded'
      const found = await (await rows()).findMany({
        where:   { ...mine, ...(outcome ? { outcome } : {}), ...(succeeded ? { commit: { not: null } } : {}) },
        orderBy: succeeded ? { finishedAt: 'desc' } : { createdAt: 'desc' },
        limit,
      }) as DeploymentRow[]
      return found.map(releaseOf)
    },

    async get(id) {
      const row = await read(id)
      return row && releaseOf(row)
    },

    async queue({ draft, by, as }) {
      // A scheduled publish runs in no call, so there is no `$.me` to read.
      const { db } = await options.caller(as ?? $.me as unknown as Caller)
      const site = await db.site.findFirst({ where: { id: siteId } }) as SiteRow
      return releaseOf(await db.deployment.create({
        data: { ...mine, branch: site.productionBranch, outcome: 'queued', draft, requestedById: by },
      }) as DeploymentRow)
    },

    async start(id) {
      const row = await read(id)
      if (row?.outcome !== 'queued') return null
      return releaseOf(await (await rows()).update({ where: { id }, data: { outcome: 'running', startedAt: now() } }) as DeploymentRow)
    },

    async step(id, step, output) {
      await (await rows()).update({ where: { id }, data: { step, output: output ?? null } })
    },

    async finish(id, end) {
      const startedAt = (await read(id))?.startedAt
      await (await rows()).update({
        where: { id },
        data: {
          outcome:         end.outcome,
          step:            end.step,
          output:          tail(end.output),
          finishedAt:      now(),
          durationSeconds: startedAt ? Math.round((Date.now() - Date.parse(startedAt)) / 1000) : null,
          ...(end.commit ? { commit: end.commit } : {}),
          ...(end.url ? { url: end.url } : {}),
          ...(end.filesUploaded !== undefined ? { filesUploaded: end.filesUploaded } : {}),
        },
      })
    },
  }
}
