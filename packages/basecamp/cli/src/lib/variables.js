// cli/src/lib/variables.js — the variables an App's container is given.

import { all } from './command.js'

/** The App's own and its environment's. A key set on both is the App's, as a release merges them. */
export async function variablesOf(call, app) {
  const rows  = await all(call, 'variables_find', { environmentId: app.environmentId })
  const byKey = new Map(rows.filter(v => v.appId === null).map(v => [v.key, v]))
  for (const v of rows) if (v.appId === app.id) byKey.set(v.key, v)
  return [...byKey.values()].sort((a, b) => a.key.localeCompare(b.key))
}
