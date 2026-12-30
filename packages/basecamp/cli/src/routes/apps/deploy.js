// cli/src/routes/apps/deploy.js — `apps deploy <app>`: release an App and wait.
//
// `deployments create` is the same write, by id, and answers before the release
// has run. This says what would ship first, and exits by how it ended.

import { ago, command, lines, planned, YES } from '../../lib/command.js'
import { APP, NARROW, findApp, labelOf } from '../../lib/apps.js'
import { finished, follow, liveRelease, refuseInFlight, shipped } from '../../lib/releases.js'

export default command({
  description: 'Releases an app from its source and waits for it to finish. Says what would ship unless given --yes.',
  uses:        ['apps_find', 'apps_get', 'deployments_find', 'deployments_get', 'deployments_create', 'variables_changedSinceRelease'],
  input: {
    type: 'object',
    properties: {
      id: APP, ...NARROW,
      branch: { type: 'string', description: 'Build this branch for this release only. The app\'s own when absent.' },
      yes:    YES,
      detach: { type: 'boolean', description: 'Answer once the release is queued, without waiting for it.' },
    },
    required: ['id'], additionalProperties: false,
  },

  async run(ctx) {
    const { args, call, err } = ctx
    const app = await findApp(call, args)
    await refuseInFlight(call, app)

    if (!args.yes) return plan(call, app, args.branch)

    const release = await call('deployments_create', { appId: app.id, ...(args.branch ? { branch: args.branch } : {}) })
    err(`· release ${release.id} of ${labelOf(app)}`)
    if (args.detach) return {
      data: { applied: true, releaseId: release.id, status: release.status, appId: app.id },
      text: `Queued. See how it ends with: deployments get ${release.id}`,
    }
    return finished(await follow(ctx, release.id), app)
  },
})

async function plan(call, app, branch) {
  const [detail, live, vars] = await Promise.all([
    call('apps_get', { id: app.id }), liveRelease(call, app.id), call('variables_changedSinceRelease', { data: { appId: app.id } }),
  ])
  const servers = (detail.placement ?? []).map(p => ({ name: p.server?.name ?? p.serverId, status: p.server?.status ?? null }))
  const data = {
    action: 'deploy', app: { id: app.id, slug: app.slug, name: app.name },
    project: app.environment?.project?.name ?? null, environment: app.environment?.name ?? null,
    isProtected: app.environment?.isProtected ?? false,
    source: detail.sourceLabel ?? null, branch: branch ?? null, servers,
    live: live && { id: live.id, commitSha: live.commitSha, finishedAt: live.finishedAt },
    variables: vars.changes,
  }
  return planned(data, lines(
    `Deploy ${labelOf(app)}${data.isProtected ? ' (protected)' : ''}`,
    `  from      ${data.source ?? 'no source'}${branch ? `, branch ${branch} for this release only` : ''}`,
    `  onto      ${servers.map(s => `${s.name} (${s.status})`).join(', ') || 'no server: this will be refused'}`,
    `  replaces  ${live ? `${shipped(live)}, live since ${ago(live.finishedAt)}` : 'nothing: this is its first release'}`,
    vars.changes.length > 0 && `  variables ${vars.changes.map(c => `${c.key} ${c.change}`).join(', ')}`,
  ))
}
