// cli/src/routes/apps/show.js — `apps show <app>`: what one App is doing now.

import { ago, command, lines, table } from '../../lib/command.js'
import { APP, NARROW, findApp, labelOf } from '../../lib/apps.js'
import { liveRelease, shipped } from '../../lib/releases.js'

export default command({
  description: 'Where one app stands: what is live, its servers, domains, last releases and unreleased variables.',
  uses:        ['apps_find', 'apps_get', 'deployments_find', 'variables_changedSinceRelease'],
  input: { type: 'object', properties: { id: APP, ...NARROW }, required: ['id'], additionalProperties: false },

  async run({ args, call }) {
    const { id } = await findApp(call, args)
    const [app, live, vars] = await Promise.all([
      call('apps_get', { id }), liveRelease(call, id), call('variables_changedSinceRelease', { data: { appId: id } }),
    ])
    const servers = (app.placement ?? []).map(p => ({ id: p.serverId, name: p.server?.name ?? null, status: p.server?.status ?? null }))
    const recent  = (app.recent_deployments ?? []).slice(0, 5)
    const data = {
      id, slug: app.slug, name: app.name, kind: app.kind, status: app.status,
      project: app.environment?.project?.name ?? null, environment: app.environment?.name ?? null,
      isProtected: app.environment?.isProtected ?? false, source: app.sourceLabel ?? null,
      servers, domains: (app.domains ?? []).map(d => d.hostname),
      live: live && { id: live.id, commitSha: live.commitSha, commitMessage: live.commitMessage, image: live.toImage, finishedAt: live.finishedAt },
      recent: recent.map(r => ({ id: r.id, status: r.status, trigger: r.trigger, commitSha: r.commitSha, queuedAt: r.queuedAt })),
      unreleasedVariables: vars.changes,
    }
    return { data, text: lines(
      `${labelOf(app)}${data.isProtected ? ' (protected)' : ''}`,
      `Status     ${app.status}, ${app.kind}`,
      `Id         ${id}`,
      `Source     ${data.source ?? 'none'}`,
      `Live       ${live ? `${shipped(live)}, ${ago(live.finishedAt)}` : 'nothing released'}`,
      `Servers    ${servers.map(s => `${s.name} (${s.status})`).join(', ') || 'none'}`,
      `Domains    ${data.domains.join(', ') || 'none'}`,
      vars.changes.length > 0 && `Unreleased ${vars.changes.map(c => `${c.key} ${c.change}`).join(', ')}`,
      recent.length > 0 && ['', 'Last releases', table(recent.map(r => [`  ${ago(r.queuedAt)}`, r.status, r.trigger, shipped(r)]))],
    ) }
  },
})
