/*
 * verify-advisories.mjs — every row of the component table, asked of the live
 * source it names (IDEAS/server-posture.md 7.1), through the `askSource` a
 * posture report's lookup uses.
 *
 *   bun run verify:advisories
 *
 * A stale name in `domain/host/components.ts` answers "no advisories", which
 * reads exactly like a clean component. So each graded row is asked about a
 * version known to be affected and must name the advisory it is known for, and
 * the GitHub rows must leave nothing unread at that version, because one unread
 * advisory grades the component `unknown` on every machine.
 *
 * Needs the network: OSV and api.github.com, unauthenticated. GitHub allows 60
 * requests an hour without a token, and a run spends one per repository;
 * GITHUB_TOKEN is sent when set.
 */

import { COMPONENTS, lookupFor, matchAnswer } from '../src/domain/host/components.ts'
import { askSource, OSV_TARGET, GITHUB_ADVISORIES_TARGET } from '../src/core/dependencies.ts'

const BASE = { [OSV_TARGET]: 'https://api.osv.dev', [GITHUB_ADVISORIES_TARGET]: 'https://api.github.com' }

/** Conduit's `send`, over `fetch`. */
async function send({ target, method, path, body }) {
  const headers = { 'content-type': 'application/json', accept: 'application/json' }
  if (target === GITHUB_ADVISORIES_TARGET && process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`
  const r = await fetch(BASE[target] + path, { method, headers, body: body ? JSON.stringify(body) : undefined })
  if (!r.ok) return { error: { kind: String(r.status), message: `${path}: ${(await r.text()).slice(0, 200)}` } }
  return { data: await r.json() }
}

let failed = 0
const fail = (msg) => { failed++; console.log(`  ✗ ${msg}`) }

for (const c of COMPONENTS) {
  if (!c.source) { console.log(`  · ${c.id}: shown, not graded`); continue }
  const version = c.known?.version ?? '0.0.1'
  const lookup  = lookupFor(c, version)
  let answer
  try { answer = await askSource(send, lookup) } catch (e) { fail(`${c.id}: ${e.message}`); continue }
  const m   = matchAnswer(c, answer, version)
  const ids = m.advisories.map(a => a.id)

  if (m.unread.length) fail(`${c.id}@${version}: unread advisories ${m.unread.join(', ')}`)
  if (!c.known) { console.log(`  ✓ ${c.id}: answered, ${ids.length} at ${version} (no known advisory to prove)`); continue }
  if (!ids.includes(c.known.advisory)) fail(`${c.id}@${version}: ${c.known.advisory} not among ${ids.length} [${ids.join(', ')}]`)
  else console.log(`  ✓ ${c.id}@${version}: ${c.known.advisory} (${ids.length} in all)`)
}

console.log(failed ? `\n${failed} failed` : '\nall rows answer')
process.exit(failed ? 1 : 0)
