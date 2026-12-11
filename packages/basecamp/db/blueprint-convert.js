// db/blueprint-convert.js — a CapRover, Coolify or Dokploy one-click app as a
// `<slug>.blueprint.yml` (`bun run blueprint:convert`, `FJS-D2123`).
//
//   bun run blueprint:convert --from caprover|coolify|dokploy <file|dir|url> [--out <dir>] [--license <spdx>]
//   bun run blueprint:convert --batch --from <catalog> <catalog-dir> [--show <reason>]
//
// It writes a file for review and never rows: the catalog is db/blueprints/,
// which every hub syncs, so the default --out is a scratch directory and
// curation (plan step 3.6) moves a file in by hand. Every output has been
// through `readBlueprint`; what it dropped and what it refused is printed.

import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, basename } from 'node:path'
import { CATALOGS, convertEntry, runBatch } from '../api/src/domain/blueprint/convert/index.ts'

const args = process.argv.slice(2)
const flag = name => { const at = args.indexOf(`--${name}`); return at < 0 ? null : args.splice(at, 2)[1] }
const batch = args.includes('--batch') && !!args.splice(args.indexOf('--batch'), 1)
const from = flag('from'), out = flag('out'), license = flag('license'), show = flag('show')
const input = args[0]

if (!CATALOGS.includes(from) || !input) {
  console.error('usage: bun run blueprint:convert [--batch] --from caprover|coolify|dokploy <file|dir|url> [--out <dir>] [--license <spdx>]')
  process.exit(2)
}

const gitOf = path => {
  const run = a => Bun.spawnSync(['git', '-C', dirname(path), ...a]).stdout.toString().trim()
  const commit = run(['rev-parse', 'HEAD'])
  return commit.length === 40 ? { commit, remote: run(['config', '--get', 'remote.origin.url']) } : {}
}
const sourceOf = path => {
  const { commit, remote } = gitOf(path)
  return { catalog: remote || from, path: basename(path), commit, license: license ?? undefined }
}

if (batch) {
  const b = runBatch(from, input, sourceOf)
  const pct = (n, d) => d ? `${Math.round(100 * n / d)}%` : '-'
  console.log(`${from}: ${b.total} entries`)
  console.log(`  convertible by § Supported subset's rules (this script's own count): ${b.convertible}`)
  console.log(`  converted: ${b.converted}, of which ${b.convertedOfConvertible} are in the convertible count (${pct(b.convertedOfConvertible, b.convertible)})`)
  console.log('  refused, by reason (count, of which the rules count as convertible):')
  for (const [reason, r] of [...b.refused].sort((a, c) => c[1].count - a[1].count))
    console.log(`    ${String(r.count).padStart(4)} ${String(r.convertible).padStart(4)}  ${reason}  e.g. ${r.examples.join(', ')}`)
  if (show) for (const o of b.outcomes.filter(o => o.refusal?.reason === show)) console.log(`    ${o.slug}: ${o.refusal.detail}`)
  process.exit(0)
}

let path = input
let scratch = null
if (/^https?:\/\//.test(input)) {
  // A URL is read as data: fetched to a scratch file, parsed, never run.
  scratch = mkdtempSync(join(tmpdir(), 'blueprint-convert-'))
  const base = from === 'dokploy' ? join(scratch, basename(dirname(new URL(input).pathname))) : scratch
  mkdirSync(base, { recursive: true })
  const files = from === 'dokploy' ? ['template.toml', 'docker-compose.yml', 'meta.json'] : [basename(new URL(input).pathname)]
  for (const f of files) {
    const url = from === 'dokploy' ? new URL(f, input).href : input
    const res = await fetch(url)
    if (res.ok) writeFileSync(join(base, f), await res.text())
    else if (f !== 'meta.json') { console.error(`${url}: ${res.status}`); process.exit(1) }
  }
  path = from === 'dokploy' ? base : join(base, files[0])
}

const outcome = convertEntry(from, path, scratch ? { catalog: input, path: basename(path), license: license ?? undefined } : sourceOf(path))
if (outcome.refusal) {
  console.log(`REFUSED ${outcome.slug}: ${outcome.refusal.reason}${outcome.refusal.detail ? ` (${outcome.refusal.detail})` : ''}`)
  if (scratch) rmSync(scratch, { recursive: true, force: true })
  process.exit(1)
}
const dir = out ?? mkdtempSync(join(tmpdir(), 'blueprints-'))
mkdirSync(dir, { recursive: true })
const file = join(dir, `${outcome.converted.slug}.blueprint.yml`)
writeFileSync(file, outcome.converted.text)
console.log(`wrote ${file}`)
console.log(outcome.converted.dropped.length ? 'DROPPED:' : 'DROPPED: nothing')
for (const d of outcome.converted.dropped) console.log(`  ${d}`)
if (scratch) rmSync(scratch, { recursive: true, force: true })
