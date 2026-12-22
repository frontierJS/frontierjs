// src/domain/atlas/batch.ts — the Batch tab: review a fix-loop run's rows,
// start it, stop it, have Claude prep the next one, and ask about this one
// (IDEAS/autopilot.md § Phase 5).
//
// The file is fli's (`core/batch.js`), and what it does not store is read here
// on every call. The registers are read through `readRegisters`, not the
// atlas: a row's hash covers its body, the atlas trims the title off that
// body, and the prep script hashes the untrimmed one.
//
// Start approves exactly what the screen showed. The ids, lanes and dollars
// come in the call and are held against the file and the registers as they are
// now, so an Ask that moved a row, or a session that closed one, between the
// look and the press is a refusal naming the row.

import { existsSync, readFileSync } from 'node:fs'
import { join }                     from 'node:path'
import { stateDir }                 from '@frontierjs/cli/core/paths.js'

import { ask, shownThread, type Thread, type Threads } from './ask.ts'
import { spawnLogged }              from './autopilot-run.ts'

type Verdict = 'in' | 'ruling' | 'fixed' | 'out'
type BatchRow = { id: string, verdict: Verdict, why: string, question?: string, evidence?: string, hash?: string, tick?: boolean }
type Run   = { at: string, pid: number, log: string, ids: string[], lanes: number, spend: number, stopAt?: string }
type Batch = { stamp: string, made: string, lanes: number, spend: number | null, rows: BatchRow[], run?: Run }
type Facts = {
  id: string, pkg: string[], title: string, severity: string, refused: string | null, closed: boolean,
  env: string | null, sentBack: number, dirty: Array<{ pkg: string, files: number }>,
}
type RunState = Run & {
  running: boolean, holds: boolean, spent: number, summary: string[], tail: string[],
  rows: Array<{ id: string, outcome: string, lane: number | null, cost: number }>,
}
type Issue   = { id: string }
type LogLine = Record<string, unknown>
type Io      = { state?: string, issues: Issue[] }

type Core = {
  readRegisters: (root: string) => { issues: Issue[] }
  readLog:       (file: string) => LogLine[]
  laneHolders:   (o: { root: string, logDir: string }) => Array<{ n: number, pid: number }>
  closeIssue:    (o: { root: string, id: string, how: string }) => { ok: boolean, reason?: string }
  LOOPS:         { fix: { script: string, log: string } }
  MAX_LANES:     number
  listBatches:   (o?: { state?: string }) => string[]
  readBatch:     (stamp: string, io: Io) => Batch
  saveBatch:     (batch: Batch, io: Io) => Batch
  withVerdicts:  (batch: Batch, verdicts: unknown[], issues: Issue[]) => { batch: Batch, kept: string[] }
  verdictsIn:    (answer: string) => unknown[] | null
  runs:          (row: BatchRow) => boolean
  rowFacts:      (root: string, ids: string[], o: { issues: Issue[], log: LogLine[] }) => Facts[]
  perRow:        (log: LogLine[]) => { cost: number, minutes: number, of: number, model: string, effort: string | null } | null
  batchRun:      (batch: Batch, o: { root: string, state: string, log: LogLine[] }) => RunState | null
}

let core: Promise<Core> | null = null
const loadCore = () => core ??= Promise.all([
  import('@frontierjs/cli/core/registers.js'),
  import('@frontierjs/cli/core/loop-log.js'),
  import('@frontierjs/cli/core/close.js'),
  import('@frontierjs/cli/core/autopilot.js'),
  import('@frontierjs/cli/core/batch.js'),
]).then(mods => Object.assign({}, ...mods) as unknown as Core)

/** A refusal the service answers as a 409. */
export type Refused = { refused: string }

const PREP_SCRIPT = 'scripts/batch-prep.mjs'
const PREP_LOG    = () => join(stateDir(), 'batches', 'prep.log')
export const PREP_ROWS = 30

type Prep = { pid: number, at: string, running: boolean, code: number | null }
let prep: Prep | null = null
const threads: Threads = new Map()

// `state` is fli's state folder; a test hands a scratch one, since a changed
// HOME does not reach `homedir()` in the process that changed it.
async function open(root: string, state: string) {
  const c = await loadCore()
  return { c, state, issues: c.readRegisters(root).issues, log: c.readLog(join(state, c.LOOPS.fix.log)) }
}

/** The stamp of the batch whose loop is still going, or null. */
function goingNow(root: string, { c, state, issues, log }: Awaited<ReturnType<typeof open>>): string | null {
  for (const stamp of c.listBatches({ state })) {
    try { if (c.batchRun(c.readBatch(stamp, { state, issues }), { root, state, log })?.running) return stamp } catch {}
  }
  return null
}

/** The batch `stamp`, or the newest for `latest`, with everything read now rather than stored. */
export async function readBatchScreen(root: string, stamp: string, state = stateDir()) {
  const at = await open(root, state)
  const { c, issues, log } = at
  const stamps = c.listBatches({ state })
  const want   = stamp === 'latest' ? stamps[0] : stamp
  const screen = {
    stamps, batch: null as null | (Omit<Batch, 'rows' | 'run'> & { rows: Array<BatchRow & Facts & { runs: boolean }>, run: RunState | null }),
    error: null as string | null, perRow: c.perRow(log), maxLanes: c.MAX_LANES,
    held: c.laneHolders({ root, logDir: state }), going: goingNow(root, at),
    prep: prep && { ...prep, tail: tailOf(PREP_LOG()) },
    thread: want ? shownThread(threads, want) : null,
  }
  if (!want) return screen
  let batch
  try { batch = c.readBatch(want, { state, issues }) } catch (err) { return { ...screen, error: (err as Error).message } }
  const facts = c.rowFacts(root, batch.rows.map(r => r.id), { issues, log })
  screen.batch = {
    ...batch,
    rows: batch.rows.map((r, i) => ({ ...r, ...facts[i]!, runs: c.runs(r) && !facts[i]!.refused })),
    run:  c.batchRun(batch, { root, state, log }),
  }
  return screen
}

const tailOf = (file: string) => { try { return readFileSync(file, 'utf8').trim().split('\n').slice(-6) } catch { return [] } }

/** The owner's tick on one row; null hands the row back to its verdict. */
export async function tickRow(root: string, stamp: string, { row, on }: { row?: unknown, on?: unknown }, state = stateDir()): Promise<Refused | { ok: true }> {
  const { c, issues } = await open(root, state)
  try {
    const batch = c.readBatch(stamp, { state, issues })
    if (batch.run) return { refused: `batch ${stamp} was started ${batch.run.at}, so its rows are settled` }
    const at = batch.rows.find(r => r.id === row)
    if (!at) return { refused: `batch ${stamp} has no row ${JSON.stringify(row)}` }
    if (on === null) delete at.tick
    else at.tick = on as boolean
    c.saveBatch(batch, { state, issues })
    return { ok: true }
  } catch (err) { return { refused: (err as Error).message } }
}

type StartInput = { ids?: unknown, lanes?: unknown, spend?: unknown, dirty?: unknown }

/** Start the loop on what the owner saw, or say what has moved since they did. */
export async function startBatch(root: string, stamp: string, input: StartInput, { env, script, state = stateDir() }: { env: NodeJS.ProcessEnv, script?: string, state?: string }): Promise<Refused | { started: Run }> {
  const at = await open(root, state)
  const { c, issues, log } = at
  const ids = Array.isArray(input.ids) ? input.ids.map(String) : []
  try {
    const batch = c.readBatch(stamp, { state, issues })
    if (batch.run) return { refused: `batch ${stamp} was already started, ${batch.run.at}` }
    if (!ids.length) return { refused: 'no row is ticked, so there is nothing to run' }
    if (input.spend == null) return { refused: 'a batch starts with the dollars it may spend' }

    const facts   = new Map(c.rowFacts(root, batch.rows.map(r => r.id), { issues, log }).map(f => [f.id, f]))
    const now     = batch.rows.filter(r => c.runs(r) && !facts.get(r.id)!.refused).map(r => r.id)
    const moved   = [
      ...ids.filter(id => !now.includes(id)).map(id => `${id} ${facts.get(id)?.refused ?? 'is no longer ticked'}`),
      ...now.filter(id => !ids.includes(id)).map(id => `${id} was ticked`),
    ]
    if (moved.length) return { refused: `Changed since you looked: ${moved.join('; ')}` }

    const going = goingNow(root, at)
    if (going) return { refused: `batch ${going} is still running` }
    const held = c.laneHolders({ root, logDir: state })
    if (held.length) return { refused: `lane ${held.map(h => h.n).join(', ')} is held by pid ${[...new Set(held.map(h => h.pid))].join(', ')}: another loop is running` }

    const seen  = new Set(Array.isArray(input.dirty) ? input.dirty.map(String) : [])
    const dirty = [...new Set(ids.flatMap(id => facts.get(id)!.dirty.map(d => d.pkg)))].filter(p => !seen.has(p))
    if (dirty.length) return { refused: `Uncommitted files in ${dirty.join(', ')}, which you have not been shown: look again` }

    const path = script || join(root, c.LOOPS.fix.script)
    if (!existsSync(path)) return { refused: `${path} is not there: the loop runs from a checkout of frontierjs` }

    // Saved before the spawn: lanes and dollars the writer refuses must refuse the start, not outlive it.
    batch.lanes = input.lanes as number
    batch.spend = input.spend as number
    c.saveBatch(batch, { state, issues })
    const out = join(state, 'batches', `${stamp}.log`)
    const { child, at: started } = spawnLogged(root, path, ['--ids', ids.join(','), '--lanes', String(batch.lanes), '--spend', String(batch.spend)], env, out)
    child.on('error', err => console.error(`[batch] ${stamp} did not start: ${err.message}`))
    const run: Run = { at: started, pid: child.pid ?? 0, log: out, ids, lanes: batch.lanes, spend: batch.spend }
    c.saveBatch({ ...batch, run }, { state, issues })
    return { started: run }
  } catch (err) { return { refused: (err as Error).message } }
}

/** Let the rows under way finish and start no more: SIGUSR2, which `fix-loop.mjs` answers. */
export async function stopBatch(root: string, stamp: string, state = stateDir()): Promise<Refused | { stopAt: string }> {
  const { c, issues, log } = await open(root, state)
  try {
    const batch = c.readBatch(stamp, { state, issues })
    if (!batch.run || !c.batchRun(batch, { root, state, log })?.running) return { refused: `batch ${stamp} is not running` }
    process.kill(batch.run.pid, 'SIGUSR2')
    batch.run.stopAt ??= new Date().toISOString()
    c.saveBatch(batch, { state, issues })
    return { stopAt: batch.run.stopAt }
  } catch (err) { return { refused: (err as Error).message } }
}

/** `fli close` on a row the prep found already fixed, its evidence as the How. */
export async function closeFixed(root: string, stamp: string, row: unknown, state = stateDir()): Promise<Refused | { closed: string }> {
  const { c, issues } = await open(root, state)
  try {
    const at = c.readBatch(stamp, { state, issues }).rows.find(r => r.id === row)
    if (at?.verdict !== 'fixed') return { refused: `${JSON.stringify(row)} is not a row batch ${stamp} found already fixed` }
    const out = c.closeIssue({ root, id: at.id, how: at.evidence! })
    return out.ok ? { closed: at.id } : { refused: out.reason ?? 'fli close refused it' }
  } catch (err) { return { refused: (err as Error).message } }
}

/** Have Claude judge the next rows into a new batch; the script writes the file, the session only reads. */
export async function prepBatch(root: string, { rows }: { rows?: unknown }, { env, bin }: { env: NodeJS.ProcessEnv, bin?: string }): Promise<Refused | { at: string }> {
  if (prep?.running) return { refused: `a prep is already running, since ${prep.at}` }
  const n = rows === undefined ? PREP_ROWS : Number(rows)
  if (!Number.isInteger(n) || n < 1) return { refused: `rows is ${JSON.stringify(rows)}, not a whole number above 0` }
  const script = join(root, PREP_SCRIPT)
  if (!existsSync(script)) return { refused: `${PREP_SCRIPT} is not beside the registers at ${root}` }
  const { child, at } = spawnLogged(root, script, ['--rows', String(n)], { ...env, ...(bin ? { CLAUDE_BIN: bin } : {}) }, PREP_LOG())
  const mine: Prep = { pid: child.pid ?? 0, at, running: true, code: null }
  prep = mine
  const over = (code: number | null) => { mine.running = false; mine.code = code }
  child.on('error', () => over(null))
  child.on('exit', over)
  return { at }
}

const ROW_LINE = (r: BatchRow & Facts, on: boolean) =>
  `- ${r.id} · ${r.pkg.join('+')} · ${r.severity} · ${r.verdict}${r.tick === undefined ? '' : ` · owner ticked it ${r.tick ? 'in' : 'out'}`}${on ? '' : ' · not running'}${r.refused ? ` · ${r.refused}` : ''} · ${r.title} — ${r.why}`

/** What an Ask is told: the batch as it is now, and the one way to change it. */
export function askPrompt(rows: Array<BatchRow & Facts & { runs: boolean }>, per: { cost: number, minutes: number } | null, question: string, resuming: boolean): string {
  return [
    ...(resuming ? ['The batch as it is now:'] : [
      'I am reviewing a batch: the rows one fix-loop run will fix, each in its own session. You are read-only, beside the review: Read, Grep, Glob, and git, rg and ls in Bash. The rows are in ISSUES.md.',
      '',
      `Verdicts: \`in\` runs; \`ruling\` waits on a decision and names it in \`question\`; \`fixed\` is already fixed in the code and says where in \`evidence\`; \`out\` is left for another run.${per ? ` A row costs about $${per.cost} and ${per.minutes} minutes.` : ''}`,
      '',
      'If I ask for a change to the batch, end your reply with one fenced ```json block: a list holding only the rows whose verdict changes, each { "id", "verdict", "why", and "question" or "evidence" where the verdict needs it }. The screen applies it. Rows I ticked myself keep my tick whatever you write, so say so if one matters. If I only asked a question, write no json block.',
      'Under 200 words. No preamble and no headings; the reply renders in a narrow column.',
    ]),
    '',
    ...rows.map(r => ROW_LINE(r, r.runs)),
    '',
    question,
  ].join('\n')
}

/** One question about the batch; an answer that carries verdicts is written through the batch's writer. */
export async function askBatch(root: string, stamp: string, question: unknown, bin?: string, state = stateDir()): Promise<Refused | Thread> {
  const text = String(question ?? '').trim()
  if (!text) return { refused: 'ask something' }
  const { batch, perRow, error } = await readBatchScreen(root, stamp, state)
  if (!batch) return { refused: error ?? `there is no batch ${stamp}` }
  const c = await loadCore()
  return ask(threads, stamp, {
    root, bin, ask: text,
    prompt: resuming => askPrompt(batch.rows, perRow, text, resuming),
    answered: answer => {
      const verdicts = c.verdictsIn(answer)
      if (!verdicts) return answer
      const said = answer.replace(/```json\s*\n[\s\S]*?```/g, '').trim()
      // Read again: the owner may have ticked, or started it, while Claude was answering.
      const { issues } = c.readRegisters(root)
      const now = c.readBatch(stamp, { state, issues })
      if (now.run) return `${said}\n\nNot applied: the batch was started while I was answering.`
      const { batch: next, kept } = c.withVerdicts(now, verdicts, issues)
      c.saveBatch(next, { state, issues })
      const had   = new Set(now.rows.map(r => r.id))
      const ids   = (verdicts as BatchRow[]).map(v => v.id)
      const added = ids.filter(id => !had.has(id))
      return `${said}\n\nChanged: ${ids.filter(id => had.has(id)).join(', ') || 'none'}.${added.length ? ` New in this batch: ${added.join(', ')}.` : ''}${kept.length ? ` Your own tick stands on ${kept.join(', ')}.` : ''}`
    },
  })
}
