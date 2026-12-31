// src/domain/site/site-drafts.ts — the site editor as Basecamp installs it:
// site-kit's `siteDrafts()` (`FJS-D2597`) over Basecamp's Apps, built on the
// machine each App is placed on, asking on the workspace's own Anthropic key.
//
// Everything a person does to a site is site-kit's: the drafts service, its
// jobs, git, the ask. What is here is what only Basecamp knows.

import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { App } from '@frontierjs/junction'
import { siteDrafts, type Published } from '@frontierjs/site-kit/server'
import { env } from '../../core/env.ts'
import { anthropicStream } from '../../providers/model/anthropic.ts'
import { notifyPeople, workspaceMembers } from '../notification/notify.ts'
import { outpostBuilder } from './site-release.ts'
import { basecampSites, siteApp } from './sites.ts'

export const NO_KEY = 'asking a model is off for this workspace — connect an Anthropic key on /secrets/ to turn it on'

function sitesDir(): string {
  if (env.SITES_DIR) return env.SITES_DIR
  // A deployed Basecamp runs unprivileged with HOME=/, so only the
  // database's volume is writable.
  const db = process.env.DATABASE_URL
  return db && db !== ':memory:'
    ? join(dirname(db), 'sites')
    : join(homedir(), '.config', 'basecamp', 'sites')
}

/** `app` is asked at each call: this is built first, since the app's CORS list asks it which origins are previews. */
export function basecampSiteDrafts(app: () => App) {
  return siteDrafts({
    sites:     basecampSites(app),
    dir:       sitesDir(),
    env,
    publicUrl: env.FRONTIER_APP_URL,
    builder:   outpostBuilder(app),
    ask: async (siteId) => {
      const site = await siteApp(app(), siteId)
      return site && await anthropicStream(app(), site.workspaceId) || { refused: NO_KEY }
    },
    observers: { published: (event) => tellPublished(app(), event) },
  })
}

/**
 * The workspace, which holds the developer a refusal names. Not the publisher,
 * who may be a member of nothing and whose notice would link a screen they
 * cannot open; /sites/ shows them the outcome.
 */
async function tellPublished(app: App, { site, release, outcome, step }: Published) {
  const sys  = (app.db as any).asSystem()
  const row  = await sys.app.findFirst({ where: { id: site.id } })
  if (!row) return
  const environment = await sys.environment.findFirst({ where: { id: row.environmentId } })
  const stopped = outcome === 'failed' ? await sys.deploymentStep.findFirst({ where: { deploymentId: release.id, status: 'failed' } }) : null
  await notifyPeople(app, outcome === 'succeeded' ? 'DeploySuccess' : 'DeployFailed', await workspaceMembers(app, row.workspaceId), {
    deploymentId: release.id, appName: row.name, environment: environment?.name ?? 'an environment',
    ...(stopped ? { reason: stopped.output, step: step ?? stopped.name } : {}),
  }, row.workspaceId)
}
