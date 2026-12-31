// src/domain/site/sites.ts — Basecamp's sites as the site editor reads them:
// site-kit's `Sites` over `App`, `AppEditor` and `Deployment`.
//
// **Takes no workspace.** An editor holds a grant on one site and need be a
// member of nothing (`FJS-D1230`), so there is no claim to scope a read by: the
// `AppEditor` row naming this person and this App is the authority, and every
// read is the app's own, confined by it.
//
// **A publish is a `Deployment` with steps**, written through `release-record`
// like every other release, so it is on the App's own page and a refusal is the
// words of the step it stopped at.

import { Conflict, type App } from '@frontierjs/junction'
import type { EditorKey, Person, Release, ReleaseOutcome, Releases, Site, SiteRole, Sites, SystemSite } from '@frontierjs/site-kit/server'
import { gitCredential } from '../../providers/source/index.ts'
import { maskToken } from '../../services/api-keys/api-keys.service.ts'
import { isGit } from '../release/app-source.ts'
import { finishRelease, lastSuccess, recordStep, startRelease } from '../release/release-record.ts'
import { cloudflareFor } from './cloudflare.ts'
import type { SiteSource } from './site-release.ts'

const DEPLOY_STEP = 'Build and deploy'

/** The steps of a publish, in the order the editor's engine runs them. */
export const PUBLISH_STEPS = ['Validate', 'Merge', DEPLOY_STEP, 'Advance branch']

type Row = Record<string, any>
type Step = { id: string, name: string, status: string, output: string | null }
interface AppRow { id: string, name: string, kind: string, source: unknown, workspaceId: string, environmentId: string }
interface SiteApp extends AppRow { source: SiteSource }

/** A release's status as the editor's engine says it. A cancelled or withdrawn one did not go live. */
const OUTCOME: Record<string, ReleaseOutcome> = { pending: 'queued', building: 'running', success: 'succeeded' }
const STATUS: Record<ReleaseOutcome, string> = { queued: 'pending', running: 'building', succeeded: 'success', failed: 'failed' }

const sys = (app: App): any => (app.db as any).asSystem()

const isSite = (row: AppRow | null): row is SiteApp => row?.kind === 'static' && isGit(row.source)
const asSite = ({ id, name }: AppRow): Site => ({ id, name })

/** The App `id` when it is a static site built from git, which is what an owner edits; null for any other. */
export async function siteApp(app: App, id: string): Promise<SiteApp | null> {
  const row = await sys(app).app.findFirst({ where: { id } }) as AppRow | null
  return isSite(row) ? row : null
}

/** `app` is asked at each call: the editor is built before the app is, since the app's CORS list asks it. */
export function basecampSites(app: () => App): Sites {
  return {
    async open(id, me) {
      const grant = await sys(app()).appEditor.findFirst({ where: { appId: id, userId: me.id } })
      const row   = grant && await siteApp(app(), id)
      return row ? { site: asSite(row), role: grant.role } : null
    },

    async list(me) {
      const grants = await sys(app()).appEditor.findMany({ where: { userId: me.id } }) as { appId: string, role: SiteRole }[]
      if (!grants.length) return []
      const role = new Map(grants.map((g) => [g.appId, g.role]))
      const rows = await sys(app()).app.findMany({ where: { id: { in: [...role.keys()] } } }) as AppRow[]
      return rows.filter(isSite).map((row) => ({ ...asSite(row), role: role.get(row.id)! }))
    },

    async people(ids) {
      const rows = await sys(app()).user.findMany({ where: { id: { in: ids } } }) as Person[]
      return rows.map(({ id, name, email }) => ({ id, name, email }))
    },

    async system(id): Promise<SystemSite | null> {
      const row = await siteApp(app(), id)
      if (!row) return null
      const { workspaceId, source } = row
      return {
        ...asSite(row),
        source,
        credential: await gitCredential(app(), { workspaceId, repo: source.repo }),
        // The site's own wrangler config names its Worker and its domain.
        domain: null,
        isDomainAttached: false,
        async cloudflare() {
          const account = await cloudflareFor(app(), workspaceId)
          return 'refused' in account ? account : { ...account, workerName: null }
        },
      }
    },

    releases: (id) => releasesOf(app, id),

    // A key with no row here is refused by `apiKeyGuard`, and this row is what an
    // administrator revokes it by.
    async recordKey(site: Site, { id, key, name, userId, scopes, expiresAt }: EditorKey) {
      const row = await siteApp(app(), site.id)
      await sys(app()).apiKey.create({ data: {
        workspaceId: row!.workspaceId, userId, credentialId: id, name, tokenHint: maskToken(key), scopes, expiresAt, createdBy: userId,
      } })
    },
  }
}

// ─── A site's releases ───────────────────────────────────────────────────

/** The step a release is on or stopped at; for one that went live, where it says so. */
function toldStep(steps: Step[], outcome: ReleaseOutcome): Step | undefined {
  if (outcome === 'succeeded') return steps.find((s) => s.name === DEPLOY_STEP)
  return steps.find((s) => s.status === 'failed') ?? steps.find((s) => s.status === 'running')
}

function releaseOf(row: Row, steps: Step[]): Release {
  const outcome = OUTCOME[row.status] ?? 'failed'
  const told    = toldStep(steps, outcome)
  return {
    id: row.id, outcome,
    draft:      row.trigger === 'publish' ? row.configSnapshot.draft : null,
    commit:     row.commitSha,
    url:        null,
    by:         row.triggeredBy,
    step:       told?.name ?? null,
    output:     told?.output ?? null,
    createdAt:  row.queuedAt,
    startedAt:  row.startedAt,
    finishedAt: row.finishedAt,
  }
}

function releasesOf(app: () => App, appId: string): Releases {
  const rowOf   = (id: string) => sys(app()).deployment.findFirst({ where: { id, appId } }) as Promise<Row | null>
  const stepsOf = (id: string) => sys(app()).deploymentStep.findMany({ where: { deploymentId: id }, orderBy: { position: 'asc' } }) as Promise<Step[]>
  const told    = async (row: Row) => releaseOf(row, await stepsOf(row.id))

  return {
    async list({ limit, outcome }) {
      const live = outcome === 'succeeded'
      const rows = await sys(app()).deployment.findMany({
        where:   { appId, ...(outcome ? { status: STATUS[outcome] } : {}), ...(live ? { commitSha: { not: null } } : {}) },
        orderBy: live ? { finishedAt: 'desc' } : { queuedAt: 'desc' },
        limit,
      }) as Row[]
      return Promise.all(rows.map(told))
    },

    async get(id) {
      const row = await rowOf(id)
      return row && told(row)
    },

    async queue({ draft, by }) {
      if (!draft) throw new Conflict("a site's first release is a developer's deploy, made on its App's page")
      const row      = await siteApp(app(), appId)
      const previous = await lastSuccess(app(), appId)
      const user     = await sys(app()).user.findFirst({ where: { id: by } })
      const { workspaceId, environmentId, source } = row!
      const release = await sys(app()).deployment.create({ data: {
        workspaceId, appId, environmentId,
        trigger: 'publish', branch: source.branch ?? null, commitMessage: `Publish ${draft}`,
        commitAuthor: user?.name || user?.email, triggeredBy: by, previousDeploymentId: previous?.id ?? null,
        configSnapshot: { source, draft },
      } })
      await sys(app()).deploymentStep.createMany({
        data: PUBLISH_STEPS.map((name, position) => ({ deploymentId: release.id, position, name, status: 'pending' })),
      })
      return told(release)
    },

    async start(id) {
      const row = await rowOf(id)
      if (row?.trigger !== 'publish') return null
      const { runnable } = await startRelease(app(), row)
      return runnable ? told((await rowOf(id))!) : null
    },

    async step(id, name) {
      const row   = (await rowOf(id))!
      const steps = await stepsOf(id)
      const done  = steps.find((s) => s.status === 'running')
      const next  = steps.find((s) => s.name === name)
      if (!next) throw new Error(`the release has no ${name} step`)
      if (done) await recordStep(app(), row, { stepId: done.id, status: 'success' })
      await recordStep(app(), row, { stepId: next.id, status: 'running' })
    },

    async finish(id, { outcome, output, commit, url }) {
      const row   = (await rowOf(id))!
      const steps = await stepsOf(id)
      const last  = steps.find((s) => s.status === 'running')
      if (outcome === 'failed') {
        // One refused before its first step says so on that step.
        await finishRelease(app(), row, { status: 'failed', error: output, stepId: (last ?? steps[0]).id })
        return
      }
      const deployed = steps.find((s) => s.name === DEPLOY_STEP)!
      await recordStep(app(), row, { stepId: last!.id, status: 'success', output, commit })
      await recordStep(app(), row, { stepId: deployed.id, status: 'success', output: `live at ${url ?? "the site's own domain"} (${commit!.slice(0, 7)})` })
      await finishRelease(app(), row, { status: 'success' })
    },
  }
}
