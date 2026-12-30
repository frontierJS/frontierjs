// cli/src/routes/apps/list.js — `apps list`: every App on one line each.

import { all, command, table } from '../../lib/command.js'
import { NARROW, placeOf, within } from '../../lib/apps.js'

export default command({
  description: 'Every app, one line each: slug, status, project and environment.',
  uses:        ['apps_find'],
  input: {
    type: 'object',
    properties: { ...NARROW, status: { type: 'string', description: 'Only apps in this status, such as running or error.' } },
    additionalProperties: false,
  },

  async run({ args, call }) {
    const apps = (await all(call, 'apps_find', args.status ? { status: args.status } : {}))
      .filter(a => within(a, args))
      .sort((a, b) => placeOf(a).localeCompare(placeOf(b)) || a.name.localeCompare(b.name))
    return {
      data: apps.map(a => ({
        id: a.id, slug: a.slug, name: a.name, kind: a.kind, status: a.status,
        project: a.environment?.project?.name ?? null, environment: a.environment?.name ?? null,
        source: a.sourceLabel ?? null, domains: (a.domains ?? []).map(d => d.hostname),
      })),
      text: apps.length ? table(apps.map(a => [a.slug, a.status, a.kind, placeOf(a)])).join('\n') : 'No apps.',
    }
  },
})
