#!/usr/bin/env node
// ─── ruling-candidates.mjs — a first guess at what enforces each ruling ──────
//
// `IDEAS/ruling-enforcement.md` 0.1. For every ruling in `DECISIONS.md`: what
// the ruling says about itself, and every place the tree cites its id. A
// citation is a CANDIDATE and never an enforcer: a test may name a ruling to
// explain a fixture. The grade is a reader's, and lands in the ledger.
//
//   node scripts/ruling-candidates.mjs               write .cache/rulings/candidates.json
//   node scripts/ruling-candidates.mjs --sample 50   and the stratified pilot list
//
// Nothing here writes to a register.

import { spawnSync }                                 from 'node:child_process'
import { createHash }                                from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync }    from 'node:fs'
import { dirname, join }                             from 'node:path'
import { fileURLToPath }                             from 'node:url'
import { RULES }                                     from '../packages/cli/core/checks.js'
import { readRegisters }                             from '../packages/cli/core/registers.js'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const OUT  = join(ROOT, '.cache', 'rulings')

const TEST_FILE  = /(^|\/)tests?\/|\.(test|spec)\.[a-z]+$|(^|\/)verify[-.][^/]*$/
const CHECK_FILE = /^packages\/cli\/core\/(checks(\/|\.js$)|register-check\.js$)/
const TITLE      = /\b(?:describe|test|it|section|ok|check)(?:\.\w+)*\(\s*(['"`])(.+?)\1/

if (import.meta.main) main()

function main() {
  const { decisions } = readRegisters(ROOT)
  const cites = citations(new Set(decisions.map(r => r.id)))
  const heirs = successors(decisions)
  const rows  = decisions.map(r => candidate(r, cites.get(r.id) ?? [], heirs.get(r.id) ?? null))

  mkdirSync(OUT, { recursive: true })
  save('candidates.json', rows)
  console.table(tally(rows))

  const at = process.argv.indexOf('--sample')
  if (at < 0) return
  const size = Number(process.argv[at + 1])
  if (!Number.isInteger(size) || size < 1) throw new Error('--sample takes a whole number of rulings, e.g. --sample 50')
  const picked = sample(rows, size)
  save('pilot.json', picked)
  console.table(tally(picked))
}

// ─── one ruling ──────────────────────────────────────────────────────────────

function candidate(r, cites, replacedBy) {
  const row = {
    id: r.id, date: r.date, section: r.section, title: r.title, line: r.line,
    status:   r.status ?? null,
    replacedBy,
    claims:   paragraph(r.raw, 'Enforced by'),
    livesIn:  r.livesIn,
    tests:    cites.filter(c => c.kind === 'test'),
    checks:   [...rulesNaming(r.id), ...cites.filter(c => c.kind === 'check')],
    phases:   cites.filter(c => c.kind === 'phase'),
    source:   cites.filter(c => c.kind === 'source').map(c => `${c.file}:${c.line}`),
  }
  return { ...row, guess: guess(row) }
}

function guess(row) {
  if (row.replacedBy || ['superseded-by', 'withdrawn'].includes(row.status)) return 'superseded'
  if (row.tests.length || row.checks.length || row.phases.length) return 'enforced'
  if (row.source.length || row.livesIn.length) return 'enforceable'
  // Not `judgment`: in the pilot 8 of 21 rulings the code never cites were held
  // by a test that does not name them, and 3 were matters of judgment.
  return 'unknown'
}

/** id → the later ruling whose text says it replaces it, whether or not the old one carries a status. */
function successors(decisions) {
  const out = new Map()
  for (const r of decisions) {
    for (const [, old] of r.raw.matchAll(/\b(?:replaces|supersedes)\s+`?(FJS-D\d+)/gi)) {
      if (old !== r.id) out.set(old, r.id)
    }
  }
  return out
}

function rulesNaming(id) {
  const names = new RegExp(`${id}(?!\\d)`)
  return RULES.filter(rule => names.test(rule.title)).map(rule => ({ kind: 'rule', at: rule.id }))
}

function paragraph(raw, label) {
  const m = raw.match(new RegExp(`\\*${label}:?\\*:?([\\s\\S]*?)(?=\\n\\s*\\n|$)`, 'i'))
  return m ? m[1].replace(/\s+/g, ' ').trim() : null
}

// ─── the tree ────────────────────────────────────────────────────────────────

/** id → every citation in code, each with the test title or CI phase it sits under. */
function citations(known) {
  const run = spawnSync('git', ['grep', '--untracked', '-noE', 'FJS-D[0-9]+', '--',
    ':!*.md', ':!*.snapshot.*', ':!IDEAS'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 28 })
  // 1 is git grep's "no match", which here means the pattern broke
  if (run.status !== 0) throw new Error(`git grep failed (${run.status}): ${run.stderr}`)

  const byId  = new Map()
  const lines = new Map()
  for (const hit of run.stdout.trim().split('\n')) {
    const [, file, n, id] = hit.match(/^(.+?):(\d+):(FJS-D\d+)$/) ?? []
    if (!known.has(id)) continue
    if (!lines.has(file)) lines.set(file, readFileSync(join(ROOT, file), 'utf8').split('\n'))
    const list = byId.get(id) ?? []
    list.push(citation(file, Number(n), lines.get(file)))
    byId.set(id, list)
  }
  return byId
}

function citation(file, line, text) {
  if (TEST_FILE.test(file))         return { kind: 'test', file, line, under: titleNear(text, line) }
  if (CHECK_FILE.test(file))        return { kind: 'check', file, line }
  if (file === 'scripts/ci.mjs')    return { kind: 'phase', file, line, at: phaseAbove(text, line) }
  return { kind: 'source', file, line }
}

// A comment above a test explains the test BELOW it, so a citation in a comment
// looks down first; one in code belongs to the title above it.
function titleNear(text, line) {
  const comment = /^\s*(\/\/|\*|\/\*)/.test(text[line - 1])
  if (comment) for (let i = line; i < Math.min(line + 12, text.length); i++) {
    const m = text[i].match(TITLE)
    if (m) return m[2]
  }
  for (let i = line - 1; i >= 0; i--) {
    const m = text[i].match(TITLE)
    if (m) return m[2]
  }
  return null
}

function phaseAbove(text, line) {
  for (let i = line - 1; i >= 0; i--) {
    const m = text[i].match(/phase\('([^']+)'\)/)
    if (m) return m[1]
  }
  return null
}

// ─── the pilot ───────────────────────────────────────────────────────────────

/** `size` rulings spread over section, then month, in proportion; the same list every run. */
function sample(rows, size) {
  const sections = groupBy(rows, r => r.section)
  const picked   = []
  for (const [section, n] of shares(sections, size, 3)) {
    const months = groupBy(sections.get(section), r => r.date.slice(0, 7))
    for (const [month, k] of shares(months, n, 0)) {
      picked.push(...[...months.get(month)].sort(byHash).slice(0, k))
    }
  }
  return picked
}

/** Largest remainder, each group getting at least `floor`. */
function shares(groups, size, floor) {
  const total = [...groups.values()].reduce((n, g) => n + g.length, 0)
  const spare = Math.max(0, size - floor * groups.size)
  const parts = [...groups].map(([key, g]) => {
    const exact = spare * g.length / total
    return { key, n: floor + Math.floor(exact), rest: exact % 1 }
  })
  let left = size - parts.reduce((n, p) => n + p.n, 0)
  for (const p of [...parts].sort((a, b) => b.rest - a.rest)) if (left-- > 0) p.n++
  return parts.map(p => [p.key, p.n])
}

function byHash(a, b) {
  const hash = id => createHash('sha1').update(id).digest('hex')
  return hash(a.id) < hash(b.id) ? -1 : 1
}

function groupBy(rows, key) {
  const out = new Map()
  for (const r of rows) out.set(key(r), [...(out.get(key(r)) ?? []), r])
  return out
}

function tally(rows) {
  const out = {}
  for (const r of rows) {
    const t = out[r.section] ??= { enforced: 0, enforceable: 0, unknown: 0, superseded: 0, all: 0 }
    t[r.guess]++
    t.all++
  }
  return out
}

function save(name, data) {
  writeFileSync(join(OUT, name), JSON.stringify(data, null, 1) + '\n')
  console.log(`wrote .cache/rulings/${name} — ${data.length} rulings`)
}
