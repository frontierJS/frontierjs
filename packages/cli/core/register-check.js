// ─── register-check.js — the registers, graded ───────────────────────────────
//
// `ISSUES.md`, `DECISIONS.md` and `IDEAS/` are prose, and prose is checked by
// attention. The register's own rules say so out loud — *an id is never
// reused*, *an id resolves in exactly one place*, *nothing is open unless it is
// here* — and every one of them was held up by nobody. The first parse of this
// tree found three ids each naming two different defects, one id naming three
// rulings, and 84 rulings with no id at all.
//
// This is the engine. `fli register:check` is one caller and `scripts/ci.mjs`
// is meant to be the other, the same two-caller shape as `core/checks.js`:
// zero dependencies, plain ESM, node or bun, so it runs before anything is
// installed.
//
// ── What is an error and what is a warning ───────────────────────────────────
//
// An **error** is a register that contradicts itself: two records under one id,
// a citation pointing at nothing, a link to a file that is not there, a value
// outside a vocabulary the register declares. None of those can be true on
// purpose.
//
// A **warning** is a register that is thin: a ruling nobody named, a row with
// no anchor to link, a date that has not moved in a long time. Every one of
// those is a legitimate state to be in on the way to somewhere.
//
// ── The clock ────────────────────────────────────────────────────────────────
//
// `stale-verified` is the one rule that reads the time of day, so its output is
// not reproducible and this must never feed a committed snapshot. `staleDays: 0`
// turns it off for a caller that needs a stable answer.

import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'

import { chalk } from './color.js'
import { packageMembers } from './workspace-members.js'
import { treePaths } from './tree.js'
import { gitOut } from './git.js'
import { ideaQuestions } from './decisions.js'
import { blockedBy, envCause, ENV_CAUSES, reproOf, seamOf } from './next.js'
import { linkedTest } from './repro.js'
import { readKeyList, identifierOf } from './seams.js'
import { resolveEnforcer, holdsTitle } from './invariants.js'
import { RULES as CHECK_RULES } from './checks.js'
import { runnables } from './runnables.js'
import { readRegisters, readOverviewRows, idPatterns, REGISTER_FILES, ISSUE_STATUS, IDEA_STATUS, RULING_STATUS, SEVERITY } from './registers.js'

const ISO = /^\d{4}-\d{2}-\d{2}$/

// A cell that says *nothing here* rather than a value. The register writes all
// three and means the same by each.
const BLANK = new Set(['', '—', '-', 'n/a'])

// `noted: true` marks a rule a caller that must be reproducible — CI, a
// committed artefact — reports and never grades on. Two reasons earn it: an
// answer that changes overnight (a branch that changed nothing must not go red
// because a date passed), and a backlog no edit to the tree can clear yet
// (`timing-unmeasured` waits on `register:repro` measuring a drive).
export const RULES = [
  { id: 'unparsed-record',  level: 'error', what: 'a line with a record\'s shape that produced no record — the reader could not see it, so every rule below passes over it' },
  { id: 'duplicate-id',     level: 'error', what: 'one id naming two records — an id is never reused' },
  { id: 'unknown-ref',      level: 'error', what: 'a citation pointing at an id no register holds' },
  { id: 'dead-citation',    level: 'error', what: 'code or a document citing a ruling id below the highest issued that no register holds — the ruling was deleted and this citation did not move to the one that replaced it' },
  { id: 'dead-link',        level: 'error', what: 'a linked path that is not in the tree' },
  { id: 'unknown-status',   level: 'error', what: 'a status outside the register\'s own vocabulary' },
  { id: 'closed-in-open',   level: 'error', what: 'a closed row still sitting in an open section — every count above it is wrong' },
  { id: 'row-shape',        level: 'error', what: 'a row whose columns do not line up with its table — read into the wrong fields, and any cell past the header\'s width is dropped when rendered' },
  { id: 'unknown-severity', level: 'error', what: 'an open row in a section with no severity' },
  { id: 'id-section',       level: 'error', what: 'an id filed under a section its prefix does not belong to — a `<PREFIX>-D##` is a ruling and a `<PREFIX>-###` is a defect, so neither needs judgment to place' },
  { id: 'cross-register-id', level: 'error', what: 'an open decision QUESTION whose id already names a ruling — either the ruling landed and nothing closed the row, or the two are different subjects wearing one id' },
  { id: 'ruling-status',    level: 'error', what: 'a ruling declaring a status outside the vocabulary, or retiring itself without naming what replaced it' },
  { id: 'unread-recommendation', level: 'error', what: 'an open question\'s `**Recommend …**` line naming no option letter — the queue shows no recommendation, and the line was once read as the words of the option above it' },
  { id: 'malformed-date',   level: 'error', what: 'a date that is not ISO-8601' },
  { id: 'env-cause',        level: 'error', what: 'an `env:` segment naming a cause outside the table — the row is counted under no cause' },
  { id: 'seam-name',        level: 'error', what: 'a `seam:` segment naming no entry in the root `CLAUDE.md` § Bridge index key list — the row is counted under no seam' },
  { id: 'lives-in',         level: 'error', what: 'a ruling\'s `*Lives in:*` naming a path that is not in the tree, a symbol its file no longer mentions, or a package no package.json declares — advice that fails when taken' },
  { id: 'enforced-by',      level: 'error', what: 'a ruling\'s `*Enforced by:*` naming a test, check rule, CI phase or drive that is not there, a test with no title or one its file no longer holds, or no `covers:` — a ruling that reads as held and is not' },
  { id: 'dead-path',        level: 'error', what: 'a code-span file path in a ruling that no clone holds, written from the root or from `packages/` — cited as if from the root when it lives in a package, renamed, moved or retired' },
  { id: 'overview-status',  level: 'error', what: 'an `IDEAS/overview.md` row whose Status cell says the work is still open while its paper says `shipped` or `withdrawn`, or its only cited defects are closed' },
  { id: 'ruling-order',     level: 'warn',  what: 'a ruling dated later than the one above it — a section runs newest first, so the top of one is the current thinking' },
  { id: 'unnamed-ruling',   level: 'warn',  what: 'a ruling with no id — nothing can cite it' },
  { id: 'missing-anchor',   level: 'warn',  what: 'an open row with no anchor — nothing can link it' },
  { id: 'stale-verified',   level: 'warn',  what: 'an open row nobody has re-checked in a long time', noted: true },
  { id: 'env-smell',        level: 'warn',  what: 'an open row whose title reads like an environment failure — a timeout, a hang, a port, a run that passes elsewhere — and names no `env:` cause and no `register:repro` measurement' },
  { id: 'blocked-by-closed', level: 'warn',  what: 'an open row saying `blocked by` a closed row or a ruled question — `fli next` ranks it ready while the row tells a person it waits' },
  { id: 'timing-unmeasured', level: 'warn', what: 'an open row naming `env: timing` that `register:repro` never measured', noted: true },
]

// What an environment failure SAYS about itself in a title. A lead, never a
// verdict: the row may be code, which is why this warns and `env-cause`
// errors, and why a `repro:` measurement that found code answers it. Matched
// on the title alone, since a Detail cell is links. The reverse is the same
// rule: `env: timing` with no measurement is a guess the loop skips on.
const ENV_SMELL = /\b(times? out|timed out|(hangs?|hung)(?=[:,.]|\s+(at|on|in|after|waiting|until|for|forever|when|and)\b)|within \d+ ?(s|sec|seconds|min|minutes)\b|passes? (alone|in (a )?(fresh|new|second) (worktree|clone|checkout))|fails in the main tree|port \d{4}|stale process|flaky|intermittent(ly)?|on a real machine|never run on)\b/i

/** Whether a title reads like an environment failure — `env-smell`'s test,
 *  which `register:file` asks before the row is in the file. */
export function envSmells(title) {
  return ENV_SMELL.test(String(title ?? ''))
}

const LEVEL_OF = Object.fromEntries(RULES.map(r => [r.id, r.level]))

// ─── what a ruling's `*Lives in:*` can be held to ────────────────────────────
//
// Only what has an authority in the tree: a code-span path, the symbols in the
// parenthesis after it, and an `@scope/name`. A path is written from the root
// or from the package it concerns (`src/core/client.js`, `litestone/test/x`),
// so it is dead only when no package holds it either. One that leaves the
// root is another repository's file and not this one's to call dead.

const DEAD_SHAPE = /\s|[*<>{}]|^\/|^\.\.?$/

function workspaceNames(root) {
  const names = new Set()
  const members = packageMembers(root)
  const dirs    = members.map(m => m.dir)
  for (const dir of [root, ...dirs]) {
    try {
      const pkg = JSON.parse(readFileSync(resolve(dir, 'package.json'), 'utf8'))
      if (pkg.name) names.add(pkg.name)
      for (const k of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
        for (const dep of Object.keys(pkg[k] ?? {})) names.add(dep)
      }
    } catch {}
  }
  return { names, dirs, members }
}

// ─── what the tree cites ─────────────────────────────────────────────────────
//
// A ruling folded into a later one is deleted (`FJS-D2580`), and `unknown-ref`
// reads the registers alone, so a comment citing it would point at nothing and
// say so to nobody.
//
// An id above the highest issued was never a ruling, and one written with a
// single digit or as `D00` is an example of the format. In a test file only a
// comment or a test's title cites; an id anywhere else there is fixture data.

const IN_TESTS   = /(^|\/)tests?\/|\.(test|spec)\.[a-z]+$/
const CITES_THERE = /^\s*(\/\/|\/?\*|#|<!--)|\s\/\/\s|\b(describe|test|it|check|section)(\.\w+)*\(\s*['"`]/

// A ruling often began as a question row under the same id, and that row stays
// when the ruling goes. One that links its own id in `DECISIONS.md` holds the
// question and not the answer, so it keeps no citation live. A row without the
// link was answered where it stands.
function deletedRulings(doc) {
  const held = new Set(doc.decisions.map(r => String(r.id).toLowerCase()))
  return new Set(doc.issues
    .filter(r => r.closed && r.id && !held.has(r.id.toLowerCase()))
    .filter(r => String(r.raw ?? '').toLowerCase().includes(`decisions.md#${r.id.toLowerCase()})`))
    .map(r => r.id.toLowerCase()))
}

function deadCitations(root, doc, live) {
  const graded = new Set([...doc.issues, ...doc.decisions, ...doc.ideas].map(r => r.file))
  const top    = Math.max(0, ...doc.decisions.map(d => Number(/-D(\d+)$/i.exec(d.id ?? '')?.[1] ?? 0)))
  const id     = new RegExp(`\\b${doc.prefix}-D(\\d{2,})\\b`, 'g')

  const out = gitOut(root, ['grep', '--untracked', '-nIE', `${doc.prefix}-D[0-9]{2,}`, '--', '.', ':!*.snapshot.*']) ?? ''
  const dead = []
  for (const hit of out.split('\n')) {
    const [, file, line, text] = hit.match(/^(.+?):(\d+):(.*)$/) ?? []
    if (!file || graded.has(file)) continue
    if (IN_TESTS.test(file) && !CITES_THERE.test(text)) continue
    for (const [ref, digits] of text.matchAll(id)) {
      const n = Number(digits)
      if (n === 0 || n > top || live(ref)) continue
      dead.push({ ref, file, line: Number(line) })
    }
  }
  return dead
}

// ─── what a ruling's prose can be held to ────────────────────────────────────
//
// A code span that is a file path with a known extension, written from the
// root or from `packages/`. Only a path whose first segment names something at
// one of those two places is graded: `api/src/x.ts` is an app's file and
// `docs/x.md` is either the root's or a package's, which is the citation that
// goes dead when read from the root. The first segment is asked of the tree and
// not the disk, so an ignored sibling checkout grades the same on every machine.

const PATH_EXT = /\.(js|ts|md|mesa|lite|css|mjs|json|html|sh|sql|ya?ml)$/

function deadPathFindings(ruling, { root, inTree, tree, members = [] }) {
  const out    = []
  // Graded by `lives-in` and `enforced-by`, which would report the same path twice.
  const lives  = new Set([...(ruling.livesIn ?? []).map(l => l.token), ...(ruling.enforcedBy ?? []).map(e => e.at)])
  const prose  = (ruling.raw ?? '').replace(/^\s*```[\s\S]*?^\s*```/gm, '')
  const seen   = new Set()
  const topHas = (seg) => tree
    ? tree.has(seg) || tree.has(`packages/${seg}`) || members.some(m => m.folder === seg)
    : existsSync(resolve(root, seg)) || existsSync(resolve(root, 'packages', seg)) || members.some(m => m.folder === seg)

  for (const [, token] of prose.matchAll(/`([^`\n]+)`/g)) {
    if (seen.has(token) || lives.has(token)) continue
    seen.add(token)
    if (DEAD_SHAPE.test(token) || /^https?:|^~|^@|\$|\(|\|/.test(token)) continue

    const rel = token.replace(/#.*/, '').replace(/:\d+(-\d+)?$/, '')
    if (!rel.includes('/') || leavesTree(rel) || !PATH_EXT.test(rel) || !topHas(rel.split('/')[0])) continue
    if (inTree(resolve(root, rel)) || inTree(resolve(root, 'packages', rel))) continue
    // Written from a member's own folder name, wherever that member sits.
    const [head, ...rest] = rel.split('/')
    if (members.some(m => m.folder === head && inTree(resolve(m.dir, rest.join('/'))))) continue
    out.push({ message: `cites ${token}, which is not in the tree` })
  }
  return out
}

function packageOf(token) {
  const m = token.match(/^(@[a-z0-9-]+\/[a-z0-9-]+)(?:\/|$)/)
  return m ? m[1] : null
}

/** [{ message, detail }] for each citation of one ruling that no longer holds. */
function livesInFindings(ruling, { root, names, dirs, inTree }) {
  const out = []
  for (const { token, symbols } of ruling.livesIn ?? []) {
    if (/^FJS-/i.test(token) || DEAD_SHAPE.test(token)) continue

    const pkg = packageOf(token)
    if (pkg) {
      if (!names.has(pkg)) out.push({ message: `Lives in names ${pkg}, which no package.json declares` })
      continue
    }
    if (!token.includes('/')) continue

    const rel = token.replace(/#.*/, '')
    const candidates = [
      resolve(root, rel),
      resolve(root, 'packages', rel),
      ...dirs.flatMap(d => [resolve(d, rel), resolve(d, 'src', rel)]),
    ]
    const found = candidates.filter(inTree)
    // A bare `src/index.ts` matches in every package, so the file it means is
    // unknowable and a symbol missing from all of them proves nothing.
    const exact = inTree(candidates[0]) || inTree(candidates[1])
    if (!found.length) {
      if (leavesTree(rel)) continue
      out.push({ message: `Lives in names ${token}, which is not in the tree` })
      continue
    }

    const files = found.filter(f => statSync(f).isFile())
    if (!exact || !files.length || !symbols.length) continue
    const texts = files.map(f => readFileSync(f, 'utf8'))
    for (const sym of symbols) {
      const bare = sym.replace(/\(.*$/, '').split('.').pop()
      if (!/^[\w$]+$/.test(bare)) continue
      if (texts.some(t => t.includes(bare))) continue
      out.push({ message: `Lives in names ${sym} in ${token}, which the file no longer mentions` })
    }
  }
  return out
}

// ─── what a ruling's `*Enforced by:*` can be held to ─────────────────────────
//
// That the pointer resolves, and never that the test holds the rule: whether an
// assertion would fail is a reader's judgment, recorded in `covers:`. A test is
// named by its title as well as its file, because deleting one case leaves the
// file standing (`FJS-D2578`).

const ENFORCED_BY_SHAPE = 'write it as `path/x.test.js` § the test\'s title (covers: …) · `rule-id` (covers: …) · phase `name` (covers: …) · drive `id` (covers: …), or `none`'

const NOT_THERE = {
  test:  'which is not a file in the tree, written from the root',
  rule:  'which no `fli check` or `register:check` rule is called',
  phase: 'which is no phase of `bun run ci`',
  drive: 'which is no runnable\'s id',
}

/** [{ message, detail }] for each claim of one ruling that does not resolve. */
function enforcedByFindings(ruling, { root, inTree, rules, driveIds, textOf }) {
  const out = []
  for (const e of ruling.enforcedBy ?? []) {
    if (!e.kind) {
      out.push({ message: `Enforced by has a claim that cannot be read: ${truncate(e.at, 80)}`, detail: ENFORCED_BY_SHAPE })
      continue
    }

    const at       = resolve(root, e.at)
    const resolved = e.kind === 'test'
      ? inTree(at) && statSync(at).isFile()
      : resolveEnforcer(root, e, { rules, runnableIds: e.kind === 'drive' ? driveIds() : null })
    if (!resolved) out.push({ message: `Enforced by names ${e.kind} ${e.at}, ${NOT_THERE[e.kind]}` })
    else if (e.kind === 'test' && !e.title) {
      out.push({ message: `Enforced by names ${e.at} with no § title, so deleting the case would pass`, detail: ENFORCED_BY_SHAPE })
    }
    else if (e.kind === 'test' && !holdsTitle(textOf(at), e.title)) {
      out.push({ message: `Enforced by names "${e.title}" in ${e.at}, which holds no test by that title` })
    }

    if (!e.covers) out.push({ message: `Enforced by names ${e.at} and no covers:, so nobody can tell which half of the ruling it holds`, detail: ENFORCED_BY_SHAPE })
  }
  return out
}

// A sibling checkout (`../conduit-connectors/…`) is somebody else's tree. Read
// off the spelling, never the disk: the sibling is there on one laptop and on
// no clone, so a probe is green here and red on the runner.
function leavesTree(rel) {
  return rel.startsWith('../')
}

// ─── the check around a write ────────────────────────────────────────────────
//
// The writers (`decide.js`, `close.js`) grade their own result: keys taken
// before the write, compared after, and a new error puts the write back.
// Compared as a multiset of rule and message with line numbers left out, since
// every line after an edit moves and a moved finding is not a new one.

export function errorKeys(root) {
  const counts = new Map()
  for (const f of runRegisterCheck({ root }).errors) {
    const k = `${f.rule}|${f.id ?? ''}|${f.file ?? ''}|${f.message}`
    counts.set(k, (counts.get(k) ?? 0) + 1)
  }
  return counts
}

export function newErrors(baseline, root) {
  const seen = new Map(baseline)
  const out  = []
  for (const f of runRegisterCheck({ root }).errors) {
    const k = `${f.rule}|${f.id ?? ''}|${f.file ?? ''}|${f.message}`
    const n = seen.get(k) ?? 0
    if (n > 0) seen.set(k, n - 1)
    else out.push(f)
  }
  return out
}

// What a put-back write says. Findings sharing a rule, record and message are
// one sentence with a count -- an unparsed-record per row would otherwise print
// the same words hundreds of times -- and the first of each names where it is
// and quotes the text the reader choked on.
export function describeNewErrors(found) {
  const groups = new Map()
  for (const f of found) {
    const k = `${f.rule}|${f.id ?? ''}|${f.message}`
    const g = groups.get(k)
    if (g) g.count++
    else groups.set(k, { first: f, count: 1 })
  }
  return [...groups.values()].map(({ first: f, count }) => {
    const at = f.file ? ` (${f.id ? `${f.id} ` : ''}${f.file}${f.line ? `:${f.line}` : ''}${f.detail ? `: ${f.detail}` : ''})` : ''
    return `${f.rule} — ${f.message}${at}${count > 1 ? ` ×${count}` : ''}`
  }).join('; ')
}

/**
 * Every finding, in register order. `staleDays: 0` disables the one rule that
 * reads the clock; `today` is injectable so a test asserts a fixed answer.
 */
export function runRegisterCheck({ root, staleDays = 60, today = new Date() } = {}) {
  const doc      = readRegisters(root)

  // A root holding none of the registers is not a project whose registers
  // agree with each other — it is a directory this check cannot answer for,
  // and answering `0 open · 0 rulings · ✓` is the one thing it must not do.
  // The case is ordinary rather than hypothetical: `fli` walks UP to the
  // nearest package root, so running this from `packages/cli` reads that
  // package's own directory, finds nothing, and grades a clean sheet — which
  // is what the root `CLAUDE.md` tells everyone to do before running anything.
  // A refusal here rather than in each caller, because a caller that has to
  // remember to ask is the same hole one layer up.
  if (!doc.sources.length) {
    throw new Error(
      `no register at ${doc.dir}\n` +
      `  looked for: ${REGISTER_FILES.join(' · ')}\n` +
      `  a register that is absent cannot be graded, and a pass here would say it agrees with itself.\n` +
      `  run this from the root of a project that keeps registers.`
    )
  }

  // Without a prefix every row and heading is unparsed, and the list of them
  // is the whole file — the missing declaration is the finding.
  if (!doc.prefix && doc.sources.some(s => s !== 'IDEAS')) {
    throw new Error(
      `no usable register prefix for ${root}\n` +
      (doc.declaredPrefix ? `  ${JSON.stringify(doc.declaredPrefix)} is not [A-Z][A-Z0-9]*\n` : '') +
      `  declare it in package.json:  "registers": { "prefix": "ACME" }  (add "dir" if they are not at the root)`
    )
  }
  const ids = idPatterns(doc.prefix)

  const findings = []

  const add = (rule, record, message, detail) => findings.push({
    rule,
    level:  LEVEL_OF[rule],
    id:     record?.id ?? null,
    kind:   record?.kind ?? null,
    file:   record?.file ?? null,
    line:   record?.line ?? null,
    message,
    ...(detail ? { detail } : {}),
  })

  // ── a register the reader could not read ──
  //
  // Graded first and as an error, because every rule under it is asked of the
  // records that parsed: a file none of them came from is a file all of them
  // pass. The refusal above separates *no register here* from *an empty one*;
  // this separates an empty one from an UNREADABLE one, which is the state a
  // project not using this id prefix is in — an `ACME-1` table graded
  // `0 open · ✓ every register agrees with itself`.

  for (const row of doc.unparsed) {
    add('unparsed-record', row,
      'has a record\'s shape and produced no record — the reader takes an id it did not find here',
      row.text)
  }

  // ── a recommendation the queue could not read ──
  //
  // `fli decide` compares a pick against the recommendation's letter, so a line
  // with none leaves every pick looking like one against no recommendation.

  for (const q of ideaQuestions(root)) {
    if (q.state === 'ruled') continue
    for (const u of q.unread) {
      add('unread-recommendation', { id: q.id, kind: 'question', file: q.file, line: u.line },
        `"${truncate(q.question)}" has a recommendation naming no option — write \`**Recommend X**\` or \`**Recommend X, <qualifier>**\``,
        u.text)
    }
  }

  // ── one id, one record ──
  //
  // Reported against the SECOND record, because the first one is where the id
  // was legitimately issued and the second is the one somebody has to rename.

  for (const dup of doc.ids.duplicates) {
    add('duplicate-id', { id: dup.id, kind: dup.kind, file: dup.at.file, line: dup.at.line },
      `${dup.id} names more than one ${dup.kind}`,
      `also at ${dup.also.file}${dup.also.line ? `:${dup.also.line}` : ''}`)
  }

  const known = doc.ids.byId
  const gone  = deletedRulings(doc)
  const live  = ref => known.has(ref.toLowerCase()) && !gone.has(ref.toLowerCase())

  // A link is live when a clone would hold it, which the disk does not answer:
  // an ignored build output and a sibling checkout are both there locally.
  const tree = treePaths(root)
  // A register folder git ignores is kept on purpose (a client repo's notes),
  // and a clone holds neither its papers nor the rows linking them — so a link
  // inside it is graded the way the folder is kept, on the disk.
  const regRel  = relative(root, doc.dir).split(sep).join('/')
  const regKept = !tree || !regRel || tree.has(regRel)
  const inTree = (abs) => {
    if (!existsSync(abs)) return false
    if (!tree) return true
    const rel = relative(root, abs).split(sep).join('/')
    return tree.has(rel) || (!regKept && (rel === regRel || rel.startsWith(`${regRel}/`)))
  }
  const leavesRoot = (abs) => {
    const rel = relative(root, abs)
    return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)
  }

  if (doc.prefix && tree) for (const { ref, file, line } of deadCitations(root, doc, live)) {
    add('dead-citation', { id: null, kind: 'citation', file, line }, `cites ${ref}, which no register holds`)
  }

  // ── every record ──

  const all = [...doc.issues, ...doc.decisions, ...doc.ideas]

  for (const record of all) {
    const own = String(record.id).toLowerCase()
    if (gone.has(own)) add('unknown-ref', record, `says its answer is ${record.id} in DECISIONS.md, which does not hold it — link the ruling that replaced it`)

    // A record citing itself is a sentence, not a reference.
    for (const ref of record.refs ?? []) {
      if (ref.toLowerCase() === own) continue
      if (live(ref)) continue
      add('unknown-ref', record, `cites ${ref}, which no register holds`)
    }

    // A closed record's links point at the code as it was. A file renamed since
    // is the normal outcome of fixing the thing, and grading it would make the
    // register harder to close things in.
    if (record.closed) continue

    for (const path of record.files ?? []) {
      // Two conventions are in use and both are legitimate: a link relative to
      // the file it is in (`../ISSUES.md` from a paper under `IDEAS/`) and one
      // relative to the workspace (`packages/mesa/src/compiler.js`, written the
      // same way from any depth). At the root they coincide, which is why one
      // register could be read with either and the other could not. A path is
      // dead only when neither reading finds it.
      const beside = resolve(root, dirname(record.file), path)
      if (inTree(beside)) continue
      if (inTree(resolve(root, path))) continue
      // Out of the root is another repository's file, and this one has no
      // authority to call it dead or alive — which is all a grade of it said.
      if (leavesRoot(beside)) continue
      add('dead-link', record, `links ${path}, which is not in the tree`)
    }
  }

  // ── issues ──
  //
  // A closed row is history: its section carries no severity, its links point
  // at code that has legitimately moved, and grading it would make the register
  // harder to close things in.

  // Matched the way `seam-listed` matches, by the identifier a name ends in, so
  // `seam: $setAuth` and `seam: $setAuth(user)` are one seam.
  const seamKeys = readKeyList(root)
  const openIds  = new Set(doc.issues.filter(r => !r.closed).map(r => r.id))

  for (const row of doc.issues) {
    // ── does the row line up with the table it is in ──
    //
    // Graded before the closed guard, because this is the one rule about a
    // closed row that is still about TODAY: a row wider than its header has its
    // last cell dropped when the file is rendered, and for § Closed that cell
    // is *how*. Asked at the date column alone — the only cell with a shape,
    // and the only one sitting ahead of every free-text column, so a `|` in a
    // Detail cannot move it while a column the header does not have moves it by
    // one.
    //
    // Both directions were live when this was written and neither was visible.
    // Four closed rows sat in § S3 wearing the closed shape, so `closed-in-open`
    // could not see them — the reader infers a row's shape from its CELL COUNT,
    // so a four-cell row in a six-column table was read as a decision-shaped one
    // and given a status nobody wrote. Two open rows sat in § Closed and were
    // therefore counted as done, which is the more expensive direction: a defect
    // that is still there and is in nobody's list.
    if (row.headWidth != null && row.columns !== row.headWidth) {
      // The header declares the shape and the row disagrees with it. Graded on
      // the COUNT alone, which is exact — a date cell holding something odd is
      // `malformed-date`'s, a bad value in the right column.
      const wider = row.columns > row.headWidth
      add('row-shape', row,
        `has ${row.columns} cells where its table declares ${row.headWidth}`,
        wider
          ? 'every cell past the header\'s width is dropped when the file is rendered — fold it into the ' +
            'last declared column, and escape a `|` that is part of the prose'
          : `it is a row from another table: column ${(row.dateColumn ?? 0) + 1} should hold the date and ` +
            'the row does not reach it, so the reader gives it a status nobody wrote and no other rule sees it')
    }

    if (row.closed) continue

    // ── the id says which register a row belongs to ──
    //
    // `ISSUES.md` holds two registers in one file, and the reader tells them
    // apart by SECTION while every other document tells them apart by PREFIX —
    // the register's own Conventions row says `FJS-D##` is a ruling and
    // `FJS-###` is a defect. Neither rule written for misplacement can see the
    // two disagree. `row-shape` grades on the CELL COUNT and both tables
    // declare four columns, so a closed defect parked among the questions reads
    // as a decision whose Question cell holds a date; and the status branch is
    // only reached for a row carrying a severity, which a decision-section row
    // never does — so `closed-in-open`, the rule written for exactly this
    // direction, is skipped for exactly the table where it is invisible. Five
    // rows sat there and every rule passed over them (`FJS-1033`).
    //
    // § Closed and the archive are exempt in BOTH directions, and that is the
    // lifecycle rather than a loophole: a question that gets its ruling closes
    // as a row under the id it was asked under, so twenty-seven `FJS-D##` rows
    // legitimately sit there. What is exact is the two OPEN cases.
    const isRulingId = ids.rulingRe.test(String(row.id ?? ''))
    if (row.severity === 'decision' && !isRulingId) {
      add('id-section', row,
        `${row.id} is a defect id sitting under ${row.severity}`,
        `a \`${doc.prefix}-###\` belongs under a severity heading; move it, or reissue it as a \`${doc.prefix}-D##\` if it ` +
        'really is a question waiting for a ruling')
    } else if (SEVERITY.includes(row.severity) && isRulingId) {
      add('id-section', row,
        `${row.id} is a ruling id sitting under ${row.severity}`,
        'a question waiting for a ruling belongs in the decisions section, which is the table somebody ' +
        'reads to pick one — under a severity it is counted as a defect by every tally')
    }

    // ── the question and the ruling that answers it ──
    //
    // `duplicate-id` keys on `kind:id`, so a `FJS-D##` appearing once as the
    // question in `ISSUES.md` and once as the ruling in `DECISIONS.md` is
    // exempt — and that exemption assumes the pair are the SAME subject. Where
    // they are not, the register holds two different questions under one id and
    // every rule here passes them (`FJS-768`, found by reading rather than by
    // running: `FJS-D183` was the encryption envelope in one file and the
    // transaction scope in the other).
    //
    // The rule cannot tell the two causes apart, and does not try: an id whose
    // ruling EXISTS while the question is still open is wrong either way. Either
    // the ruling answers this row and nothing closed it — the register saying a
    // settled question is open, which is how a fixed thing gets re-argued — or
    // it answers a different one and the id was issued twice. The message names
    // both, because the fix differs and only a person can say which it is.
    if (row.severity === 'decision' && doc.decisions.some(d => d.id && d.id.toLowerCase() === String(row.id).toLowerCase())) {
      add('cross-register-id', row,
        `${row.id} is open here and already names a ruling`,
        'if that ruling answers this row, close it and cite the ruling; if it answers something else, ' +
        'the id was issued twice — reissue THIS one, since the ruling is the half other documents cite')
    }

    // `closed` is in ISSUE_STATUS because the READER synthesizes it for every row
    // under § Closed — which is what made it silently legal as a hand-written
    // cell in an open section, where it means the opposite. A row saying it is
    // done, in the table of what is not, is counted as open by everything that
    // reads this file: `register:check`'s own tally, `ws:atlas`, and
    // whoever is choosing what to work on next. Sixteen of them had accumulated
    // when this rule was written, one being the only S1.
    //
    // Its own rule rather than an `unknown-status`, because the remedy is not
    // *you wrote a bad word*: the row is correct and it is in the wrong place.
    // This is the direction the register's own Conventions section already
    // names — *the register also goes stale in the closing direction, which
    // nothing here was watching for*.
    if (row.status === 'closed') {
      add('closed-in-open', row,
        `is closed but sits under ${row.severity} — move it to § Closed, which is what every count reads`)
    } else if (!ISSUE_STATUS.includes(row.status)) {
      add('unknown-status', row, `status "${row.status}" is not one of ${ISSUE_STATUS.join(', ')}`)
    }

    // A decision-shaped row sits in its own section and is graded by the ruling
    // it is waiting for, not by a severity it has never carried.
    if (row.severity !== 'decision' && !SEVERITY.includes(row.severity)) {
      add('unknown-severity', row, `sits under a section with no severity ("${row.severity}")`)
    }

    if (!BLANK.has(row.verified.toLowerCase()) && !ISO.test(row.verified)) {
      add('malformed-date', row, `verified "${row.verified}" is not YYYY-MM-DD`)
    }

    if (!row.anchor) {
      add('missing-anchor', row, 'has no <a id> — a ruling cannot link to it')
    }

    const cause = envCause(row)
    if (cause !== null && !ENV_CAUSES.includes(cause)) {
      add('env-cause', row, `env: "${cause}" is not one of ${ENV_CAUSES.join(', ')}`)
    } else if (cause === 'timing' && !reproOf(row)) {
      const { reason } = linkedTest(row, root)
      add('timing-unmeasured', row, `names env: timing and nothing measured it — ${reason ? `register:repro cannot: the row ${reason}` : `fli repro ${row.id} writes one`}`)
    } else if (cause === null && !reproOf(row) && envSmells(row.title)) {
      add('env-smell', row, 'reads like an environment failure and names no env: cause')
    }

    const seam = seamOf(row)
    if (seam !== null && !seamKeys?.has(identifierOf(seam))) {
      add('seam-name', row, seamKeys
        ? `seam: "${seam}" is not in the CLAUDE.md § Bridge index key list`
        : `seam: "${seam}" — this root's CLAUDE.md has no § Bridge index to name a seam from`)
    }

    // `fli next` counts a blocker only while it is an open row, so a marker
    // naming a closed row or a ruled question is dropped there in silence while
    // the row still tells a person it waits. An id no register holds is
    // `unknown-ref`'s.
    for (const ref of new Set(blockedBy(row))) {
      if (openIds.has(ref) || !known.has(ref.toLowerCase())) continue
      add('blocked-by-closed', row, `says blocked by ${ref}, which is not open — drop the marker so fli next and the row agree`)
    }

    const age = staleDays > 0 && ISO.test(row.verified) ? daysBetween(row.verified, today) : null
    if (age !== null && age > staleDays) {
      add('stale-verified', row, `last verified ${age} days ago (${row.verified})`)
    }
  }

  // ── decisions ──

  const lives = { root, ...workspaceNames(root), inTree, tree }

  let runnableIds
  const texts = new Map()
  const holds = {
    root,
    inTree,
    rules:    [...CHECK_RULES, ...RULES],
    driveIds: () => runnableIds ??= new Set(runnables(root).map(r => r.id)),
    textOf:   at => texts.get(at) ?? texts.set(at, readFileSync(at, 'utf8')).get(at),
  }

  // The ruling above this one, within the same section. `doc.decisions` is in
  // file order, so a section change resets it.
  let prevInSection = null
  let prevSection   = null

  for (const ruling of doc.decisions) {
    if (ruling.section !== prevSection) { prevSection = ruling.section; prevInSection = null }

    if (!ruling.id) {
      add('unnamed-ruling', ruling, `"${truncate(ruling.title)}" has no id`)
    }
    if (!ISO.test(ruling.date)) {
      add('malformed-date', ruling, `date "${ruling.date}" is not YYYY-MM-DD`)
    }

    // ── newest first ──
    //
    // A section is read from the top, so the order is a claim about which
    // ruling is current. It was the practice in seven sections of nine and
    // written down in none, which is how the other two drifted into a legacy
    // block at the foot — the original ascending run, with every later ruling
    // prepended above it (`FJS-D196`'s neighbour: the convention nothing
    // grades is the one that stops being true quietly).
    //
    // Reported against the LATER ruling, which is the one that moves up, and
    // only within a section — the file's sections are subject areas and have no
    // order between them. A warning rather than an error: the register does not
    // contradict itself here, and a ruling deliberately placed beside the one it
    // amends is a legitimate reason to be out of order that no rule can see.
    if (prevInSection && ISO.test(ruling.date) && ISO.test(prevInSection.date) && prevInSection.date < ruling.date) {
      add('ruling-order', ruling,
        `is dated ${ruling.date} and sits below ${prevInSection.id ?? 'a ruling'} dated ${prevInSection.date}`,
        'a section runs newest first — move it above, or say in the ruling why it sits where it does')
    }
    prevInSection = ruling

    // A retired ruling describes the tree as it was, as a closed row does.
    if (ruling.status == null) {
      for (const f of livesInFindings(ruling, lives)) add('lives-in', ruling, f.message, f.detail)
      for (const f of deadPathFindings(ruling, lives)) add('dead-path', ruling, f.message)
    }

    // An amended ruling still governs, so what it claims must still resolve.
    if (ruling.status == null || ruling.status === 'amended-by') {
      for (const f of enforcedByFindings(ruling, holds)) add('enforced-by', ruling, f.message, f.detail)
    }

    // ── what a ruling says about itself ──
    //
    // Absence is the answer for nearly every ruling and is not graded: being in
    // `DECISIONS.md` is the statement that it was decided, so a status is only
    // written where that has stopped being true (`FJS-D196`). What is graded is
    // the two ways a written one can be useless — a word outside the set, and a
    // retirement that does not say what replaced it, which sends the reader
    // looking through 182 rulings for a successor nobody named. `withdrawn` is
    // the exception on purpose: nothing replaced it, and that is the content.
    if (ruling.status == null) continue

    if (!RULING_STATUS.includes(ruling.status)) {
      add('ruling-status', ruling,
        `status "${ruling.status}" is not one of ${RULING_STATUS.join(', ')}`,
        'a ruling with no status is in force, which is the state of nearly every one — a word is written only where that stopped being true')
    } else if (ruling.status !== 'withdrawn' && !ruling.supersededBy) {
      add('ruling-status', ruling,
        `is ${ruling.status} and names no ruling`,
        `name the ruling that replaced it, or the issue that moved it — a reader who cannot follow the retirement has to search 182 rulings for a successor nobody wrote down`)
    }
  }

  // ── ideas ──
  //
  // A paper with no frontmatter is not graded on values it does not declare —
  // the reader reports it as `form: 'heading'` and the migration is what fixes
  // it. Grading it here would fail a tree nobody has migrated yet.

  for (const paper of doc.ideas) {
    if (paper.form !== 'frontmatter') continue

    if (!IDEA_STATUS.includes(paper.status)) {
      add('unknown-status', paper, `status "${paper.status}" is not one of ${IDEA_STATUS.join(', ')}`)
    }
    for (const [field, value] of [['dated', paper.dated], ['revised', paper.revised]]) {
      if (!value) continue
      if (!ISO.test(value)) add('malformed-date', paper, `${field} "${value}" is not YYYY-MM-DD`)
    }
  }

  // ── the overview's ranked rows ──
  //
  // `overview.md` is derived and read by `ideaRanks`, the repo map and rings,
  // and the frame loop; none of them says anything when a row is unreadable.
  // A row with the wrong cell count is read into the wrong fields (or, past
  // the header's width, dropped when rendered), a rank that two rows share
  // answers for whichever came first, and a Status cell can go on saying
  // `idea` after its paper shipped. The rows are read by `readOverviewRows`.

  const OPEN_STATUS  = new Set(['idea', 'proposed', 'defect'])
  const DONE_PAPER   = new Set(['shipped', 'withdrawn'])
  const paperOf      = new Map(doc.ideas.map(p => [p.file.split(/[\\/]/).pop(), p]))
  const issueOf      = new Map(doc.issues.filter(i => i.id).map(i => [i.id, i]))
  const rankedAt     = new Map()

  for (const row of readOverviewRows(resolve(doc.dir, 'IDEAS'))) {
    const at = { ...row, file: relative(root, resolve(doc.dir, row.file)).split(sep).join('/'), kind: 'idea' }
    at.id = row.rank

    if (row.headWidth != null && row.cells.length !== row.headWidth) {
      add('row-shape', at,
        `has ${row.cells.length} cells where its table declares ${row.headWidth}`,
        'a row with the wrong count is read into the wrong fields, and a cell past the header\'s width is dropped when the file is rendered — escape a `|` that is part of the prose')
      continue
    }
    if (!row.rank) {
      add('row-shape', at,
        `opens with "${row.cells[0]}", which is not a rank`,
        'every reader keys a row by its first cell (`0.1`, `4.12a`), so a row without one is in none of them')
      continue
    }

    if (rankedAt.has(row.rank)) {
      add('duplicate-id', at,
        `rank ${row.rank} names more than one overview row`,
        `also at ${at.file}:${rankedAt.get(row.rank)}`)
    } else {
      rankedAt.set(row.rank, row.line)
    }

    // Only a bare word is a claim that work is open. A struck cell, or one
    // that goes on to say what remains, is the author already reconciling.
    const word = (row.cells[6] ?? '').replace(/[*`]/g, '').trim().toLowerCase()
    if (!OPEN_STATUS.has(word)) continue

    const source = row.cells[row.cells.length - 1].match(/`([\w-]+\.md)`/)
    const paper  = source && paperOf.get(source[1])
    if (paper && DONE_PAPER.has(paper.status)) {
      add('overview-status', at,
        `Status says ${word} and ${source[1]} says ${paper.status}`,
        'the paper wins over a derived index — move the cell to what the paper says')
      continue
    }

    if (word === 'defect') {
      // The opening claim is what the row IS; a later citation is history
      // or the neighbor a remainder hangs off, and a row can cite a closed
      // defect while three others are still open.
      const claim = row.cells[1].match(/\*\*([\s\S]+?)\*\*/)?.[1] ?? ''
      const cited = [...new Set(claim.match(new RegExp(`\\b${doc.prefix}-\\d+\\b`, 'g')) ?? [])]
        .map(id => issueOf.get(id))
      if (cited.length && cited.every(i => i?.closed)) {
        add('overview-status', at,
          `Status says defect and every row it cites is closed (${cited.map(i => i.id).join(', ')})`,
          'a defect with nothing open behind it is shipped or settled — say which')
      }
    }
  }

  const errors   = findings.filter(f => f.level === 'error')
  const warnings = findings.filter(f => f.level === 'warn')

  return {
    root,
    sources: doc.sources,
    findings,
    errors,
    warnings,
    counts: {
      issues:      doc.issues.length,
      open:        doc.issues.filter(i => !i.closed).length,
      decisions:   doc.decisions.length,
      namedRulings: doc.decisions.filter(r => r.id).length,
      ideas:       doc.ideas.length,
      errors:      errors.length,
      warnings:    warnings.length,
    },
    byRule: Object.fromEntries(RULES.map(r => [r.id, findings.filter(f => f.rule === r.id).length])),
  }
}

/** Whole days between an ISO date and a moment, floored, never negative. */
function daysBetween(iso, to) {
  const from = Date.parse(`${iso}T00:00:00Z`)
  if (Number.isNaN(from)) return 0
  return Math.max(0, Math.floor((to.getTime() - from) / 86_400_000))
}

function truncate(text = '', n = 60) {
  return text.length > n ? `${text.slice(0, n - 1)}…` : text
}

/**
 * The findings as lines, worst first and grouped by rule — a register with 90
 * warnings read one-per-line is a wall nobody finishes.
 */
export function formatRegisterCheck(result) {
  const out = []
  const { counts } = result

  out.push(`  ${chalk.bold(counts.open)} open · ${chalk.bold(counts.decisions)} rulings ${chalk.dim(`(${counts.namedRulings} named)`)} · ${chalk.bold(counts.ideas)} ideas`)
  // What was READ, beside what was found in it. A project keeping two of the
  // three registers is normal; the line exists so a small count is legible as
  // a small register rather than as a register nobody opened.
  out.push(chalk.dim(`  read ${(result.sources ?? []).join(' · ')}  in ${result.root}`))
  out.push('')

  if (!result.findings.length) {
    out.push(`  ${chalk.green('✓')}  every register agrees with itself`)
    return out
  }

  for (const rule of RULES) {
    const hits = result.findings.filter(f => f.rule === rule.id)
    if (!hits.length) continue

    const isError = rule.level === 'error'
    const tone = isError ? chalk.red : chalk.yellow
    out.push(`  ${tone(isError ? '✗' : '⚠')}  ${chalk.bold(rule.id)} ${chalk.dim(`— ${rule.what}  (${hits.length})`)}`)

    for (const f of hits) {
      const where = f.line ? `${f.file}:${f.line}` : f.file
      out.push(`       ${chalk.cyan(f.id ?? '—')}  ${f.message}`)
      out.push(chalk.dim(`         ${where}${f.detail ? `  · ${f.detail}` : ''}`))
    }
    out.push('')
  }

  out.push(`  ${counts.errors ? chalk.red(`${counts.errors} error(s)`) : '0 error(s)'}, ${counts.warnings ? chalk.yellow(`${counts.warnings} warning(s)`) : '0 warning(s)'}`)
  return out
}
