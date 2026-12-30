// cli/src/routes/deployments/recent.js — `deployments recent`: what shipped lately, everywhere or for one App.

import { ago, command, table } from '../../lib/command.js'
import { NARROW, findApp } from '../../lib/apps.js'
import { shipped } from '../../lib/releases.js'

export default command({
  description: 'The latest releases, newest first, one line each.',
  uses:        ['apps_find', 'deployments_find'],
  input: {
    type: 'object',
    properties: {
      app: { type: 'string', description: 'Only this app: its id, slug or name.' }, ...NARROW,
      status: { type: 'string', enum: ['pending', 'building', 'success', 'failed', 'cancelled', 'rolledBack'], description: 'Only releases in this status.' },
      limit:  { type: 'integer', minimum: 1, maximum: 100, description: 'How many. 20 when absent.' },
    },
    additionalProperties: false,
  },

  async run({ args, call }) {
    const app   = args.app ? await findApp(call, { ...args, id: args.app }) : null
    const found = await call('deployments_find', {
      query:      { ...(app ? { appId: app.id } : {}), ...(args.status ? { status: args.status } : {}) },
      directives: { limit: args.limit ?? 20 },
    })
    const rows = found.data.map(r => ({
      id: r.id, status: r.status, trigger: r.trigger, queuedAt: r.queuedAt, finishedAt: r.finishedAt,
      app: r.app?.name ?? null, appId: r.appId, project: r.app?.project?.name ?? null, environment: r.app?.environment?.name ?? null,
      commitSha: r.commitSha, commitMessage: r.commitMessage, image: r.toImage, branch: r.branch,
    }))
    const text = table(found.data.map((r, i) => [
      ago(r.queuedAt), r.status, r.trigger, `${rows[i].app} in ${rows[i].project} / ${rows[i].environment}`, shipped(r),
    ])).join('\n')
    return { data: { total: found.total, rows }, text: text || 'No releases.' }
  },
})
