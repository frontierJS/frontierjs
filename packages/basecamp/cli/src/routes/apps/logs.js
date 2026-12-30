// cli/src/routes/apps/logs.js — `apps logs <app>`, in place of the derived one,
// which takes only an id, lists none of its flags and prints both streams as JSON.

import { command, lines, Stop } from '../../lib/command.js'
import { APP, NARROW, findApp } from '../../lib/apps.js'

export default command({
  description: 'What an app\'s container is printing.',
  uses:        ['apps_find', 'apps_logs'],
  input: {
    type: 'object',
    properties: {
      id: APP, ...NARROW,
      tail:  { type: 'integer', description: 'How many of the last lines.' },
      since: { type: 'string', description: 'Only lines this recent, such as 10m or 2h.' },
    },
    required: ['id'], additionalProperties: false,
  },

  async run({ args, call }) {
    const app  = await findApp(call, args)
    const said = await call('apps_logs', { id: app.id, data: { tail: args.tail ?? 100, ...(args.since ? { since: args.since } : {}) } })
    const text = lines(said.stdout?.trimEnd() || null, said.stderr?.trimEnd() || null)
    if (!text && said.reason) throw new Stop(`no logs from ${app.name}: ${said.reason}`)
    return { data: said, text: text || `${app.name} has printed nothing in that window.` }
  },
})
