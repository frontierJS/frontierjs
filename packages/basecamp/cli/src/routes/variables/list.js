// cli/src/routes/variables/list.js — `variables list <app>`: what the App's next release would be given.

import { command, table } from '../../lib/command.js'
import { APP, NARROW, findApp } from '../../lib/apps.js'
import { variablesOf } from '../../lib/variables.js'

export default command({
  description: 'An app\'s variables, its environment\'s included. A secret\'s value is never shown.',
  uses:        ['apps_find', 'variables_find', 'variables_changedSinceRelease'],
  input: { type: 'object', properties: { id: APP, ...NARROW }, required: ['id'], additionalProperties: false },

  async run({ args, call }) {
    const app  = await findApp(call, args)
    const vars = await variablesOf(call, app)
    const { changes } = await call('variables_changedSinceRelease', { data: { appId: app.id } })
    const waiting = new Map(changes.map(c => [c.key, c.change]))
    const rows = vars.map(v => ({
      id: v.id, key: v.key, isSecret: v.isSecret, value: v.isSecret ? null : v.value,
      setOn: v.appId ? 'app' : 'environment', unreleased: waiting.get(v.key) ?? null,
      notes: v.notes ?? null,
    }))
    return {
      data: { appId: app.id, variables: rows, changes },
      text: rows.length || changes.length
        ? [...table(rows.map(r => [r.key, r.isSecret ? '(secret)' : r.value, r.setOn, r.unreleased ? `${r.unreleased}, not released yet` : '', r.notes?.replace(/\s+/g, ' ') ?? ''])),
          ...changes.filter(c => c.change === 'removed').map(c => `${c.key} removed, still in the live release`)].join('\n')
        : `${app.name} has no variables.`,
    }
  },
})
