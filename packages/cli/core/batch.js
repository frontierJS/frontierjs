// ─── batch.js — ~/.fli/batches/<stamp>.json, one fix-loop run's rows ─────────
//
// IDEAS/autopilot.md § Phase 5. A batch is the `--ids` list one `fix-loop` run
// takes, with a verdict and a one-line reason on every row the prep read. The
// prep script, the Ask panel and the owner's ticks all write it through
// `saveBatch`, and Workbench's Batch tab reads it: this is its only reader and
// writer.
//
// ── The shape ────────────────────────────────────────────────────────────────
//
//   { "stamp": "20261221-213000", "made": "<iso>", "lanes": 3, "spend": 40,
//     "rows": [ { "id": "FJS-1", "verdict": "in",     "why": "still in code" },
//               { "id": "FJS-2", "verdict": "ruling", "why": "…", "question": "FJS-D9" },
//               { "id": "FJS-3", "verdict": "fixed",  "why": "…", "evidence": "src/a.js:12 …" },
//               { "id": "FJS-4", "verdict": "out",    "why": "…", "tick": true } ],
//     "run": { "at": "<iso>", "pid": 1, "log": "…", "ids": ["FJS-1"], "lanes": 3, "spend": 40 } }
//
// `tick` is the owner's own answer, kept beside the verdict and never written
// over it: a later prep or Ask rewrites verdicts, and what the owner ticked
// still decides whether the row runs. `hash` is the register row the verdict
// judged, so the next prep re-reads only rows that are new or changed.
//
// ── What is not stored ───────────────────────────────────────────────────────
//
// Anything the registers, the log or git answers — closed since, blocked, `by
// hand`, `env:`, sent back twice, uncommitted files — is `rowFacts`, read when
// somebody looks. A copy in the file would still say *open* an hour after the
// row closed.
//
// Plain ESM, node or bun; imports nothing from `scripts/`.

import { createHash }                                                    from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join }                                                          from 'node:path'

import { LOOPS, MAX_LANES }        from './autopilot.js'
import { gitOut }                  from './git.js'
import { laneHolders, pidAlive, sentBack } from './loop-log.js'
import { blockedBy, byHand, envCause } from './next.js'
import { stateDir }                from './paths.js'

/** What a prep says of a row: run it, it waits on a ruling (`question`), the code already has the fix (`evidence`), or leave it. */
export const VERDICTS = ['in', 'ruling', 'fixed', 'out']

const NEEDS = { ruling: 'question', fixed: 'evidence' }
const STAMP = /^\d{8}-\d{6}$/
const STARTING_MS = 2 * 60_000

const dirOf  = state => join(state ?? stateDir(), 'batches')
const fileOf = (stamp, state) => join(dirOf(state), `${stamp}.json`)
const text   = v => typeof v === 'string' && v.trim() !== ''

/** A batch's name: the machine's own clock to the second, so a listing sorts by when. */
export function newStamp(now = new Date()) {
  const p = n => String(n).padStart(2, '0')
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`
}

/** Every batch's stamp, newest first. */
export function listBatches({ state } = {}) {
  if (!existsSync(dirOf(state))) return []
  return readdirSync(dirOf(state)).map(f => f.replace(/\.json$/, '')).filter(s => STAMP.test(s)).sort().reverse()
}

/** Whether the row is in the run: the owner's tick, else the verdict. */
export const runs = row => row.tick ?? row.verdict === 'in'

/** The register row a verdict judged, as a short hash: title, severity, area and body. */
export function rowHash(issue) {
  return createHash('sha1').update(JSON.stringify([issue.title, issue.severity, issue.pkg, issue.body])).digest('hex').slice(0, 12)
}

/** Why `batch` is not one, or null. `issues` are the registers' own rows; an id none of them holds is refused by name. */
export function batchRefusal(batch, issues) {
  if (!batch || typeof batch !== 'object' || !Array.isArray(batch.rows)) return 'a batch is an object with a list of rows'
  if (!STAMP.test(batch.stamp ?? '')) return `'${batch.stamp}' is not a batch stamp`
  if (batch.lanes != null && !(Number.isInteger(batch.lanes) && batch.lanes >= 1 && batch.lanes <= MAX_LANES)) return `lanes is ${JSON.stringify(batch.lanes)}, not a whole number, 1 to ${MAX_LANES}`
  if (batch.spend != null && !(Number.isFinite(batch.spend) && batch.spend > 0)) return `spend is ${JSON.stringify(batch.spend)}, not dollars above 0`
  const known = new Set(issues.map(i => i.id))
  const seen  = new Set()
  for (const r of batch.rows) {
    if (!known.has(r?.id)) return `no register holds ${JSON.stringify(r?.id)}`
    if (seen.has(r.id)) return `${r.id} is listed twice`
    seen.add(r.id)
    if (!VERDICTS.includes(r.verdict)) return `${r.id}: '${r.verdict}' is not a verdict; a row is ${VERDICTS.join(', ')}`
    if (!text(r.why)) return `${r.id}: its verdict has no reason`
    const needs = NEEDS[r.verdict]
    if (needs && !text(r[needs])) return `${r.id}: '${r.verdict}' names its ${needs}, and this one names none`
    if (r.tick !== undefined && typeof r.tick !== 'boolean') return `${r.id}: tick is ${JSON.stringify(r.tick)}, not true or false`
  }
  return null
}

/** The batch, checked; throws by name on a file that is not one. */
export function readBatch(stamp, { state, issues }) {
  if (!STAMP.test(stamp ?? '')) throw new Error(`'${stamp}' is not a batch stamp`)
  const file = fileOf(stamp, state)
  if (!existsSync(file)) throw new Error(`there is no batch ${stamp}`)
  let batch
  try { batch = JSON.parse(readFileSync(file, 'utf8')) } catch (err) { throw new Error(`${file} is not JSON: ${err.message}`) }
  const refused = batchRefusal(batch, issues)
  if (refused) throw new Error(`${file}: ${refused}`)
  return batch
}

/** Write the batch whole; the same refusals as the reader, before anything is written. */
export function saveBatch(batch, { state, issues }) {
  const refused = batchRefusal(batch, issues)
  if (refused) throw new Error(refused)
  mkdirSync(dirOf(state), { recursive: true })
  const file = fileOf(batch.stamp, state)
  writeFileSync(`${file}.tmp`, JSON.stringify(batch, null, 2) + '\n')
  renameSync(`${file}.tmp`, file)
  return batch
}

/**
 * New verdicts laid over the batch's rows, a row it lacks added at the end.
 * An owner's tick is carried through, and `kept` names the rows where it now
 * disagrees with the new verdict. Answers a new batch and writes nothing.
 */
export function withVerdicts(batch, verdicts, issues) {
  const byId = new Map(issues.map(i => [i.id, i]))
  const rows = [...batch.rows]
  const kept = []
  for (const v of verdicts) {
    const at    = rows.findIndex(r => r.id === v.id)
    const tick  = rows[at]?.tick
    const issue = byId.get(v.id)
    const row   = { id: v.id, verdict: v.verdict, why: v.why }
    if (NEEDS[v.verdict]) row[NEEDS[v.verdict]] = v[NEEDS[v.verdict]]
    if (issue) row.hash = rowHash(issue)
    if (tick !== undefined) {
      row.tick = tick
      if (tick !== (v.verdict === 'in')) kept.push(v.id)
    }
    if (at === -1) rows.push(row); else rows[at] = row
  }
  return { batch: { ...batch, rows }, kept }
}

/**
 * The verdicts a session's answer ends with: the last fenced `json` block, a
 * list of rows. Null when it holds none, which is an answer to a question; a
 * block that is not a list of rows throws, since half an edit read as prose is
 * an edit the owner thinks was made.
 */
export function verdictsIn(answer) {
  const block = [...String(answer).matchAll(/```json\s*\n([\s\S]*?)```/g)].at(-1)?.[1]
  if (block === undefined) return null
  let list
  try { list = JSON.parse(block) } catch (err) { throw new Error(`the answer's json block does not parse: ${err.message}`) }
  if (!Array.isArray(list) || !list.every(v => v && typeof v === 'object' && typeof v.id === 'string')) throw new Error('the answer\'s json block is not a list of rows')
  return list
}

/** The directories a row's area names, relative to `root`: `example` sits at the root, every other area under packages/. */
export function areaDirs(root, pkg) {
  return pkg.map(p => [join('packages', p), p].find(d => existsSync(join(root, d)))).filter(Boolean)
}

/**
 * What the registers, the log and git say of each row now. `refused` is why
 * the loop would not run it — closed, blocked, or a person's — or null; `env`,
 * `sentBack` and `dirty` are things to know before ticking it, not refusals.
 * `log` is the fix loop's lines.
 */
export function rowFacts(root, ids, { issues, log }) {
  const byId  = new Map(issues.map(i => [i.id, i]))
  const open  = new Set(issues.filter(i => !i.closed).map(i => i.id))
  const dirty = new Map()
  const dirtyIn = pkg => {
    if (!dirty.has(pkg)) {
      const dirs = areaDirs(root, [pkg])
      dirty.set(pkg, dirs.length ? (gitOut(root, ['status', '--porcelain', '--', ...dirs]) ?? '').split('\n').filter(Boolean).length : 0)
    }
    return dirty.get(pkg)
  }
  return ids.map(id => {
    const i       = byId.get(id)
    const waits   = i.closed ? [] : blockedBy(i).filter(b => open.has(b))
    const refused = i.closed ? 'closed since' : i.severity === 'decision' ? 'a question, not a defect' : waits.length ? `waits on ${waits.join(', ')}` : byHand(i) ? 'by hand' : null
    return {
      id, pkg: i.pkg, title: i.title, severity: i.severity,
      refused, closed: i.closed, env: envCause(i), sentBack: sentBack(id, log)?.length ?? 0,
      dirty: i.pkg.map(p => ({ pkg: p, files: dirtyIn(p) })).filter(d => d.files),
    }
  })
}

/**
 * What one row costs and takes: the mean of the last hundred finished attempts
 * at the loop's own model and effort, `effort` naming it. After a change of
 * effort there are none, so the model's attempts at any effort stand in, with
 * `effort` null. Null with none at all.
 */
export function perRow(log) {
  const [{ model, effort }] = LOOPS.fix.ladder
  const onModel = log.filter(e => e.cost > 0 && e.minutes > 0 && e.model === model)
  const exact   = onModel.filter(e => e.effort === effort)
  const recent  = (exact.length ? exact : onModel).slice(-100)
  if (!recent.length) return null
  const mean = key => +(recent.reduce((s, e) => s + e[key], 0) / recent.length).toFixed(2)
  return { cost: mean('cost'), minutes: mean('minutes'), of: recent.length, model, effort: exact.length ? effort : null }
}

/**
 * How a started batch is going, off the loop's own log and what it printed.
 * It is running while its pid is alive AND holds a lane, so a pid the machine
 * reused does not read as a run; for its first two minutes the pid is enough,
 * since a loop reads its queue before it claims a lane.
 */
export function batchRun(batch, { root, state, log, now = Date.now() }) {
  const { run } = batch
  if (!run) return null
  const lines = log.filter(e => run.ids.includes(e.id) && e.at >= run.at)
  const rows  = run.ids.map(id => {
    const mine = lines.filter(e => e.id === id)
    const last = mine.at(-1)
    return { id, outcome: last?.outcome ?? 'waiting', lane: last?.lane ?? null, cost: +mine.reduce((s, e) => s + (e.cost ?? 0), 0).toFixed(2) }
  })
  const holds   = laneHolders({ root, logDir: state }).some(h => h.pid === run.pid)
  const running = pidAlive(run.pid) && (holds || now - Date.parse(run.at) < STARTING_MS)
  let printed = []
  try { printed = readFileSync(run.log, 'utf8').trim().split('\n') } catch {}
  return {
    ...run, running, holds, rows,
    spent:   +rows.reduce((s, r) => s + r.cost, 0).toFixed(2),
    // The loop's own last lines; a run that is over without them was killed.
    summary: printed.filter(l => /^\[fix-loop\] (\d+ closed ·|stopped:|refused:)/.test(l)),
    tail:    running ? [] : printed.slice(-6),
  }
}
