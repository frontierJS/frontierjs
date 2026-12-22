#!/usr/bin/env node
// ============================================================
// Judge the next rows into a batch, for one fix-loop run to take
//
//   bun scripts/batch-prep.mjs                      # the top 30 ready rows
//   bun scripts/batch-prep.mjs --rows 12
//   bun scripts/batch-prep.mjs --ids FJS-1,FJS-2    # these rows and no others
//   bun scripts/batch-prep.mjs --rows 5 --dry-run   # which rows would be read
//
// Writes ~/.fli/batches/<stamp>.json through `core/batch.js`; Workbench's
// Autopilot screen has it on the Batch tab, where the owner ticks rows and
// starts the run. Its Prep button runs this script.
//
// What a script can answer is answered first and costs nothing: a row by hand,
// one that failed on the machine (`env:`) and one sent back twice go in as
// `out` with that reason, and a row the last batch judged `in` or `fixed`
// keeps its verdict while its register text is the same, unless that batch
// ran it. A `ruling` or an `out` is always judged again: a ruling can land
// without the row changing, and an `out` may be what the owner wanted that day.
//
// The rest go to ONE read-only `claude -p` session running `/batch-next`. It
// has no tool that writes: it answers with a JSON list, and this script checks
// and saves it. --budget caps the session in dollars (default 8), --model and
// --effort pick it.
// ============================================================

import { runAsk } from '../packages/claude/index.ts'

import { SESSION }                             from '../packages/cli/core/autopilot.js'
import { areaDirs, listBatches, newStamp, readBatch, rowHash, saveBatch, verdictsIn, withVerdicts } from '../packages/cli/core/batch.js'
import { readLog, sentBack }                 from '../packages/cli/core/loop-log.js'
import { byHand, envCause, rankNext }        from '../packages/cli/core/next.js'
import { readRegisters }                     from '../packages/cli/core/registers.js'
import { ROOT, citation, logOf, parseArgs, printHelp } from './headless.mjs'

const args = parseArgs(process.argv.slice(2))
if (args.help) { printHelp(import.meta.url); process.exit(0) }

const refuse = why => { console.error(`[batch-prep] refused: ${why}`); process.exit(1) }

const LANES  = 3
const rows   = Number(args.rows ?? 30)
const budget = Number(args.budget ?? 8)
const ids    = args.ids ? String(args.ids).split(',').map(s => s.trim()).filter(Boolean) : null
if (!Number.isInteger(rows) || rows < 1) refuse('--rows takes a whole number, at least 1')
if (args.budget === true || !(budget > 0)) refuse('--budget takes dollars above 0')

const { issues } = readRegisters(ROOT)
const byId = new Map(issues.map(i => [i.id, i]))
const log  = readLog(logOf('fix'))

const { settled, judge } = sortQueue()
console.log(`[batch-prep] ${settled.length} row${settled.length === 1 ? '' : 's'} settled without a session · ${judge.length} to read`)
for (const v of settled) console.log(`  ${v.id} ${v.verdict} — ${v.why}`)
for (const r of judge)   console.log(`  ${r.id} to read — ${r.title}`)
if (args['dry-run']) process.exit(0)
if (!settled.length && !judge.length) refuse('no row is ready, so there is no batch to make')

const judged = judge.length ? await readRows(judge) : []
const asked  = { stamp: newStamp(), made: new Date().toISOString(), lanes: LANES, spend: null, rows: [] }
const { batch } = withVerdicts(asked, [...settled, ...judged], issues)
saveBatch(batch, { issues })
const count = verdict => batch.rows.filter(r => r.verdict === verdict).length
console.log(`[batch-prep] batch ${batch.stamp}: ${count('in')} in · ${count('ruling')} ruling · ${count('fixed')} fixed · ${count('out')} out`)

// Walks the queue until `rows` rows are worth a verdict; what is out by a rule
// is listed as it is met and does not count, or thirty flaky drives would be
// the whole batch.
function sortQueue() {
  const settled = [], judge = []
  const before  = carried()
  const queue   = rankNext(ROOT).ready.map(r => byId.get(r.id))
  if (ids) {
    const gone = ids.filter(id => !queue.some(r => r.id === id))
    if (gone.length) refuse(`${gone.join(', ')} ${gone.length === 1 ? 'is' : 'are'} not ready: closed, blocked or in no register`)
  }
  let worth = 0
  for (const r of ids ? queue.filter(r => ids.includes(r.id)) : queue) {
    if (worth >= rows && !ids) break
    const back = sentBack(r.id, log)
    const why  = byHand(r) ? 'by hand' : envCause(r) ? `env: ${envCause(r)}, so a quiet machine is what it needs` : back ? `sent back ${back.length} times: ${back.join(', ')}` : null
    if (why) { settled.push({ id: r.id, verdict: 'out', why }); continue }
    worth++
    const had = before.get(r.id)
    if (had?.hash === rowHash(r)) settled.push(had)
    else judge.push(r)
  }
  return { settled, judge }
}

// The last batch's verdicts that still hold.
function carried() {
  const [stamp] = listBatches()
  if (!stamp) return new Map()
  let last
  try { last = readBatch(stamp, { issues }) } catch (err) { console.log(`[batch-prep] nothing carried over: ${err.message}`); return new Map() }
  const ran = new Set(last.run?.ids ?? [])
  return new Map(last.rows.filter(r => ['in', 'fixed'].includes(r.verdict) && !ran.has(r.id)).map(r => [r.id, r]))
}

async function readRows(list) {
  let answer = '', cost = 0, failed = null
  const run = runAsk({
    root: ROOT, prompt: promptFor(list), budget,
    model: String(args.model ?? SESSION.model), effort: String(args.effort ?? SESSION.effort),
    bin: process.env.CLAUDE_BIN || 'claude',
    onEvent: e => {
      if (e.type === 'text') answer = e.text
      if (e.type === 'tool') console.log(`  … ${e.text}`)
      if (e.type === 'result') { cost = e.cost ?? 0; if (!e.ok) failed = `the session stopped before finishing (${e.stop ?? 'unknown'})` }
      if (e.type === 'error') failed = e.text
    },
  })
  if (run.error) refuse(run.error)
  const code = await run.done
  console.log(`[batch-prep] session $${cost.toFixed(2)}`)
  if (failed || code) refuse(failed ?? `claude exited ${code}`)

  let verdicts
  try { verdicts = verdictsIn(answer) } catch (err) { refuse(err.message) }
  if (!verdicts) refuse(`the session answered no json block; it said: ${answer.slice(0, 400)}`)
  const want    = new Set(list.map(r => r.id))
  const strange = verdicts.filter(v => !want.has(v.id)).map(v => v.id)
  if (strange.length) refuse(`the session judged ${strange.join(', ')}, which it was not given`)
  const missed = [...want].filter(id => !verdicts.some(v => v.id === id))
  if (missed.length) console.log(`[batch-prep] no verdict on ${missed.join(', ')}; the next prep reads ${missed.length === 1 ? 'it' : 'them'} again`)
  return verdicts
}

function promptFor(list) {
  return [
    '/batch-next',
    '',
    ...list.flatMap(r => {
      const cites = [...new Set(`${r.title} ${r.body}`.match(/\bFJS-D?\d+\b/g) ?? [])].filter(id => id !== r.id).slice(0, 8)
      return [
        `### ${r.id} · ${r.severity} · ${areaDirs(ROOT, r.pkg).join(', ') || r.pkg.join(', ')}`,
        '', r.title, '', r.body, '',
        ...cites.map(id => `- ${id}: ${citation(id) ?? 'in no register'}`),
        ...(cites.length ? [''] : []),
      ]
    }),
  ].join('\n')
}
