#!/usr/bin/env bun
// Plants defects in a temporary copy of src/ and says which ones the run
// catches in a fixed number of cases: a clock would hand a loaded machine a
// miss. The package's own src/ is never written.
//
//   bun differential/self-check.mjs [--cases 400] [--seed 5000]
//   bun differential/self-check.mjs --anchors   only that each defect still finds its line; `test` runs this

import { mkdtempSync, cpSync, symlinkSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const argv = process.argv.slice(2)
const arg = (name, fallback) => { const at = argv.indexOf(`--${name}`); return at < 0 ? fallback : argv[at + 1] }
const cases = Number(arg('cases', 400))
const seed = Number(arg('seed', 5000))
const pkg = path.resolve(import.meta.dir, '..')

// `weak` marks a defect the run is not expected to catch, with the reason in
// its `breaks`; a miss there is printed and does not fail the check.
const MUTANTS = [
  { name: 'soft-delete-filter-dropped', file: 'src/core/client.js', breaks: 'no read or write leaves a soft-deleted row out',
    find: 'where: (where, args) => applySdFilter(where, args) },', replace: 'where: (where) => where },' },
  { name: 'template-filter-dropped', file: 'src/core/client.js', breaks: 'no statement leaves a template out',
    find: 'where: (where, args) => applyHtFilter(where, htMode(args)) },', replace: 'where: (where) => where },' },
  { name: 'every-verb-asks-the-read-policy', file: 'src/core/client.js', breaks: 'update and delete are graded by the read rule',
    find: "policy: (op) => ctx.hasPolicies ? buildPolicyFilter(modelName, op, ctx) : null },", replace: "policy: () => ctx.hasPolicies ? buildPolicyFilter(modelName, 'read', ctx) : null }," },
  { name: 'max-items-off-by-one', file: 'src/core/cardinality.js', breaks: '@maxItems admits one row too many',
    find: 'n > rule.max) throw', replace: 'n > rule.max + 1) throw' },
  { name: 'min-items-off-by-one', file: 'src/core/cardinality.js', breaks: '@minItems admits one row too few',
    find: 'n < rule.min) throw', replace: 'n < rule.min - 1) throw' },
  { name: 'created-by-forgeable', file: 'src/core/client.js', breaks: 'create keeps the @createdBy a caller sent',
    find: 'data = stampFromAuth(data, shape.createdBy, ctx.auth, stamped)', replace: 'void stamped' },
  { name: 'batch-create-rule-unstamped', file: 'src/core/stamps.js', weak: true, breaks: 'a batch create rule grades the row without its stamp (WEAK: the generator sends the stamp\'s own value wherever a create rule names the column, so one case in thousands sees it)',
    find: 'return stampFromAuth(applyAuthDefaults(row, shape.authDefaults, ctx.auth), shape.createdBy, ctx.auth)', replace: 'return applyAuthDefaults(row, shape.authDefaults, ctx.auth)' },
  { name: 'every-passes-a-null-child', file: 'src/core/policy.js', family: 'relation', breaks: '`rel.every(…)` admits a child whose condition is NULL',
    find: "case 'every': return `NOT EXISTS (SELECT 1 FROM ${scope} AND (${cond}) IS NOT TRUE)`", replace: "case 'every': return `NOT EXISTS (SELECT 1 FROM ${scope} AND (${cond}) IS FALSE)`" },
  { name: 'none-reads-as-some', file: 'src/core/policy.js', family: 'relation', breaks: '`rel.none(…)` compiles to EXISTS',
    find: "case 'none':  return `NOT EXISTS (SELECT 1 FROM ${scope} AND (${cond}))`", replace: "case 'none':  return `EXISTS (SELECT 1 FROM ${scope} AND (${cond}))`" },
  { name: 'include-ignores-read-rule', file: 'src/core/include.js', family: 'relation', breaks: 'an include answers rows the target model\'s read rule hides',
    find: "? buildPolicyFilter(rel.targetModel, 'read', ctx)", replace: '? null', all: true },
  { name: 'include-helper-ignores-read-rule', file: 'src/core/include.js', family: 'relation', weak: true, breaks: 'include.js:132 drops the read rule (WEAK: which include form this serves is not known; `_count` and `@from` are not generated)',
    find: "const policy = ctx.hasPolicies ? buildPolicyFilter(target, 'read', ctx) : null", replace: 'const policy = null' },
  { name: 'field-read-rule-ignored', file: 'src/core/field-policy.js', family: 'field', breaks: 'a @guarded or read-ruled field is handed to every caller',
    find: 'const strip = !visible || !included', replace: 'const strip = !included' },
  { name: 'field-write-rule-inverted', file: 'src/core/client.js', family: 'field', breaks: 'a field @allow(write) keeps the value for the callers it admits and writes it for the rest',
    find: 'return `"${c}" = CASE WHEN ${pred.sql} THEN ${expr} ELSE "${c}" END`', replace: 'return `"${c}" = CASE WHEN NOT (${pred.sql}) THEN ${expr} ELSE "${c}" END`' },
  { name: 'connect-ignored', file: 'src/core/nested-writes.js', family: 'nested', breaks: 'a nested `connect` is dropped',
    find: 'if (ops.connect) {', replace: 'if (false) {', all: true },
  { name: 'restore-forgets-cascaded-children', file: 'src/core/restore.js', breaks: 'a parent\'s restore brings back no child',
    find: 'const stamp = r.deletedAt', replace: "const stamp = 'never'" },
  { name: 'update-moves-under-hidden-parent', file: 'src/core/client.js', breaks: 'an update may move a row under a parent the caller cannot read',
    find: 'const [_upHidden] = gradesParents() ? await hiddenParents([data], [stamped], system) : []', replace: 'const [_upHidden] = []' },
  { name: 'js-null-test-inverted', file: 'src/core/policy.js', weak: true, breaks: 'evalPredicate reads `x == null` as `x != null` (WEAK: not shown to be on a path the generator reaches)',
    find: "return (v == null) === (n.op === '==')", replace: "return (v == null) === (n.op === '!=')" },
  { name: 'zero-row-write-announces', file: 'src/core/write-events.js', breaks: 'a write that matched nothing announces',
    find: 'if (!count) return', replace: 'if (count < 0) return' },
  { name: 'update-bumps-version-by-two', file: 'src/core/client.js', breaks: 'update moves @version by 2',
    find: '`${_v} = ${_v} + 1`', replace: '`${_v} = ${_v} + 2`' },
  { name: 'update-many-bumps-version-by-two', file: 'src/core/client.js', breaks: 'updateMany moves @version by 2',
    find: "_umV ? sqlJoin([_umV, sqlFragment(' = '), _umV, sqlFragment(' + 1')], '') : null,", replace: "_umV ? sqlJoin([_umV, sqlFragment(' = '), _umV, sqlFragment(' + 2')], '') : null," },
  { name: 'moved-child-leaves-parent-ungraded', file: 'src/core/cardinality.js', weak: true, breaks: 'a child moved out does not grade the parent it left (WEAK: update, updateMany, upsert and upsertMany refuse the move all the same, by hand; another path names the parent)',
    find: 'if (before) push(rule, rule.fkFields.map(', replace: 'if (false) push(rule, rule.fkFields.map(' },
  { name: 'bare-auth-is-null', file: 'src/core/policy.js', breaks: '`auth()` in a rule reads as no caller',
    find: 'if (field == null)     return ctx.auth?.id ?? null', replace: 'if (field == null)     return null' },
  { name: 'stale-version-answers-null', file: 'src/core/client.js', breaks: 'a stale @version answers null, not 409',
    find: 'throw new VersionConflictError(modelName, r.version.field, r.version.expect, cur.v)', replace: 'return null' },
]

const say = text => process.stdout.write(`${text}\n`)

// A defect whose line has moved is not planted, and a control that plants
// nothing passes for one the run missed.
function anchorError(m, dir) {
  const hits = readFileSync(path.join(dir, m.file), 'utf8').split(m.find).length - 1
  return hits < 1 || (hits > 1 && !m.all) ? `anchor matched ${hits} times` : null
}

if (argv.includes('--anchors')) {
  const stale = MUTANTS.map(m => [m, anchorError(m, pkg)]).filter(([, error]) => error)
  for (const [m, error] of stale) say(`  NOT PLANTED ${m.name} — ${m.file}: ${error}`)
  say(stale.length
    ? `${stale.length} of ${MUTANTS.length} planted defects no longer find their line in src/ — move each anchor in differential/self-check.mjs with the code`
    : `differential self-check: ${MUTANTS.length} planted defects still find their line in src/`)
  process.exit(stale.length ? 1 : 0)
}

const root = mkdtempSync(path.join(tmpdir(), 'litestone-differential-'))

function plant(m) {
  const dir = path.join(root, m.name)
  cpSync(path.join(pkg, 'src'), path.join(dir, 'src'), { recursive: true })
  cpSync(path.join(pkg, 'package.json'), path.join(dir, 'package.json'))
  symlinkSync(path.join(pkg, 'node_modules'), path.join(dir, 'node_modules'))
  if (!m.file) return { dir }
  const error = anchorError(m, dir)
  if (error) return { dir, error }
  const file = path.join(dir, m.file)
  writeFileSync(file, readFileSync(file, 'utf8').split(m.find).join(m.replace))
  return { dir }
}

async function grade(dir) {
  const child = Bun.spawn(['bun', path.join(import.meta.dir, 'run.mjs'), '--src', dir, '--seed', String(seed), '--cases', String(cases), '--json', '--no-shrink', '--max', '40'], { stdout: 'pipe', stderr: 'pipe' })
  const out = await new Response(child.stdout).text()
  const err = await new Response(child.stderr).text()
  await child.exited
  try { return JSON.parse(out.trim().split('\n').pop()) } catch { return { crash: `${out.slice(-200)} ${err.slice(-300)}` } }
}

let failed = 0
try {
  const base = await grade(plant({ name: 'baseline' }).dir)
  if (base.crash) throw new Error(`the unplanted copy does not run: ${base.crash}`)
  const known = new Set(base.disagreements.map(d => d.sig))
  say(`baseline: ${base.cases} cases, ${base.ops} ops, ${known.size} disagreement(s) of its own${known.size ? `: ${[...known].join(' ; ')}` : ''}`)
  const queue = [...MUTANTS]
  const results = []
  const worker = async () => {
    for (let m = queue.shift(); m; m = queue.shift()) {
      const planted = plant(m)
      if (planted.error) { results.push({ m, verdict: 'NOT PLANTED', detail: planted.error }); continue }
      const got = await grade(planted.dir)
      if (got.crash) { results.push({ m, verdict: 'CRASHED', detail: got.crash.replace(/\s+/g, ' ').slice(0, 160) }); continue }
      const fresh = got.disagreements.filter(d => !known.has(d.sig))
      const firstAt = fresh.length ? Math.min(...fresh.map(d => d.seed)) - seed + 1 : null
      results.push({ m, verdict: fresh.length ? 'caught' : 'MISSED', detail: fresh.length ? `after ${firstAt} case(s): ${fresh[0].sig}` : `${got.cases} cases, nothing new` })
    }
  }
  await Promise.all([worker(), worker(), worker(), worker()])
  for (const m of MUTANTS) {
    const r = results.find(x => x.m === m)
    if (r.verdict !== 'caught' && !m.weak) failed++
    say(`  ${(m.weak && r.verdict === 'MISSED' ? 'weak miss' : r.verdict).padEnd(12)}${m.name.padEnd(36)}${m.family ? `[${m.family}] ` : ''}${m.breaks} — ${r.detail}`)
  }
  const caught = results.filter(r => r.verdict === 'caught').length
  say(`\n${caught} of ${MUTANTS.length} planted defects caught in ${cases} cases each; ${failed} missed that the run is expected to catch`)
} finally {
  rmSync(root, { recursive: true, force: true })
}
process.exit(failed ? 1 : 0)
