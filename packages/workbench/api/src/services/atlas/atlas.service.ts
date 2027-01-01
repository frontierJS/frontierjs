// src/services/atlas/atlas.service.ts
// The workspace's registers — what is wrong, what is settled, what is waiting
// on the owner — read on one screen, ruled on there, and handed to Claude Code
// in the workbench to be discussed, filed, framed or fixed.
//
// No model and nothing in the database: the records are fli's own readers over
// the workspace this API runs in (`domain/atlas/atlas.ts`). Gated at
// ADMINISTRATOR like the workbench — `decide` writes two tracked files and `discuss` runs
// Claude Code with every permission in that checkout.
//
//   GET  /atlas          overview  every open row, open question and ruling, without bodies
//   GET  /atlas          rings     the project half of `fli ws:atlas --as=rings`: documents, invariants and proof, ring counts
//   GET  /atlas          autopilot the project's loops as a town: lanes, attempts in the last day, Registry and Council tables, papers with an open box, the Dock, the last CI run
//   GET  /atlas/:id      record    every record holding that id, whole
//   POST /atlas          discuss   { text, intent, branch? } — a workbench send to this checkout or a new branch of it; the chat is tied to the first register row the text names
//   POST /atlas/:id      decide    { pick, why?, section } — fli's own `decide`
//   GET  /atlas          queue     every question with lettered options, in `fli decide`'s order, with its prose
//   POST /atlas/:id      explain   { ask? } — Claude, read-only, on one of them; a follow-up resumes its session
//   GET  /atlas/:id      explanation  what that run has said so far
//   POST /atlas/:id      run       entry :id (1-based) of ~/.config/fli/autopilot.json started now, its caps as the script's flags
//   POST /atlas/:id      turn      :id `on` or `off` — the file's switch; On is refused until every cap is set
//   GET  /atlas/:id      batch      the batch :id, or `latest`: its rows, what the registers and git say of each now, its run, its prep, its conversation
//   POST /atlas/:id      tickRow    { row, on } — the owner's own answer on one row; null hands it back to the verdict
//   POST /atlas/:id      startBatch { ids, lanes, spend, dirty } — fix-loop on exactly those rows, refused when any has moved since
//   POST /atlas/:id      stopBatch  the rows under way finish and no more start
//   POST /atlas/:id      askBatch   { ask } — Claude, read-only, on this batch; its verdicts are written, the owner's ticks stand
//   POST /atlas/:id      closeFixed { row } — fli's own `close`, on a row the prep found already fixed
//   POST /atlas          prepBatch  { rows? } — Claude judges the next rows into a new batch
//   GET  /atlas          cloud      main's CI on GitHub, the bug hunts and stranger runs so far, and what was started in the cloud
//   POST /atlas/:id      startCloud { agents?, pkg?, paths?, hunt?, brief? } — :id is ci, hunt, fix or stranger; one Claude Code cloud session
//   POST /atlas/:id      closeCloud  the owner says that run is over
//   POST /atlas/:id      setCloud   { url, token } for a saved task, { reports } for the private repository; no token is ever answered

import { createService, NotFound, BadRequest, Conflict, $ } from '@frontierjs/junction'
import { LEVELS }                  from '@frontierjs/litestone'
import { env } from '../../core/env.ts'
import { branchName }              from '../../domain/workbench/workbench-branch.ts'
import { startEntry }              from '../../domain/atlas/autopilot-run.ts'
import { inProcess }               from '../../domain/atlas/autopilot-post.ts'
import {
  loadFli, registerRoot, readAtlas, readRings, readAutopilot, forgetAtlas, recordsFor, composePrompt, aboutOf, branchSlug,
  readQueue, explain, explanationOf,
} from '../../domain/atlas/atlas.ts'
import { readBatchScreen, tickRow, startBatch, stopBatch, askBatch, closeFixed, prepBatch, type Refused } from '../../domain/atlas/batch.ts'
import { closeCloud, readCloud, setCloud, startCloud } from '../../domain/atlas/cloud.ts'

const READS  = ['overview', 'rings', 'autopilot', 'record', 'queue', 'explanation', 'batch', 'cloud']
const WRITES = ['discuss', 'decide', 'explain', 'run', 'turn', 'tickRow', 'startBatch', 'stopBatch', 'askBatch', 'closeFixed', 'prepBatch', 'startCloud', 'closeCloud', 'setCloud']

async function workspace() {
  const root = await registerRoot()
  if (!root) throw new NotFound('No package.json above this API declares `registers`, so there are none to show')
  return root
}

const body = () => ($.data ?? {}) as Record<string, unknown>

function answered<T extends object>(out: T | Refused): T {
  if ('refused' in out) throw new Conflict(out.refused)
  return out as T
}

export default createService({
  name: 'atlas',

  methods: [
    ...READS.map(method => ({ method, read: true, gate: LEVELS.ADMINISTRATOR })),
    ...WRITES.map(method => ({ method, gate: LEVELS.ADMINISTRATOR })),
  ],

  async rings() {
    return readRings(await workspace())
  },

  async autopilot() {
    return readAutopilot(await workspace())
  },

  async overview() {
    const root  = await workspace()
    const atlas = await readAtlas(root)
    return {
      root,
      name:     atlas.name,
      prefix:   atlas.prefix,
      sources:  atlas.sources,
      sections: atlas.sections,
      // Bodies are the bulk — 1.2 MB for the open rows here — and a list
      // draws titles; `record` answers one whole.
      issues: atlas.issues.filter(i => !i.closed).map(i => ({
        id: i.id, pkg: i.pkg, title: i.title, status: i.status, severity: i.severity,
        verified: i.verified, blockedBy: i.blockedBy, rank: i.rank,
      })),
      questions: atlas.questions.filter(q => q.state !== 'ruled').map(q => ({
        id: q.id, source: q.source, question: q.question, state: q.state, paper: q.paper,
        options: q.options.length, recommend: q.recommend?.letter ?? null,
      })),
      rulings: atlas.rulings.map(r => ({ id: r.id, date: r.date, section: r.section, title: r.title, status: r.status })),
      ideas:   atlas.ideas.map(i => ({ id: i.id, title: i.title, status: i.status, questions: i.questions })),
    }
  },

  async record() {
    const root  = await workspace()
    const id    = String($.id ?? '')
    const found = recordsFor(await readAtlas(root), id)
    if (!found.issues.length && !found.rulings.length && !found.questions.length && !found.ideas.length)
      throw new NotFound(`No register holds '${id}'`)
    return { id, ...found }
  },

  async queue() {
    return readQueue(await workspace())
  },

  async explain() {
    const root = await workspace()
    const id   = String($.id ?? '')
    const q    = (await readQueue(root)).questions.find(x => x.id === id)
    if (!q) throw new NotFound(`'${id}' is not a question with options waiting on a ruling`)
    const out = await explain(root, q, { ask: body().ask, bin: env.CLAUDE_BIN })
    if ('refused' in out) throw new Conflict(out.refused)
    return out
  },

  async explanation() {
    await workspace()
    return explanationOf(String($.id ?? ''))
  },

  // The loop holds the day's cap itself (`scripts/headless.mjs`); asking here
  // first turns a run that would exit on its first line into a refusal with
  // the reason, before a lane is opened for it.
  async run() {
    const root = await workspace()
    const f    = await loadFli()
    const n    = Number($.id)
    if (!Number.isInteger(n) || n < 1) throw new BadRequest(`'${$.id}' is not an entry number; the first entry is 1`)
    let schedule
    try { schedule = f.readSchedule({ root }) } catch (err) { throw new Conflict((err as Error).message) }
    if (!schedule.exists) throw new Conflict(`${schedule.file} does not exist, so there is no entry to run`)
    const over = f.overDayCap(schedule.day, f.spentToday(f.logFiles().flatMap(l => f.readLog(l))))
    if (over) throw new Conflict(`Refused: ${over}`)
    const out = startEntry(root, f.LOOPS, schedule.entries, n - 1, $.app.workbench.shellEnv(), { inProcess: inProcess($.app, root, $.db) })
    if ('refused' in out) throw new Conflict(out.refused)
    return { entry: n, ...out.started }
  },

  async turn() {
    await workspace()
    const f = await loadFli()
    if ($.id !== 'on' && $.id !== 'off') throw new BadRequest(`'${$.id}' is not a switch position; it is on or off`)
    try { return { on: f.writeSwitch({ on: $.id === 'on' }).on } }
    catch (err) { throw new Conflict((err as Error).message) }
  },

  async batch() {
    return readBatchScreen(await workspace(), String($.id ?? 'latest'))
  },

  async tickRow() {
    return answered(await tickRow(await workspace(), String($.id ?? ''), body()))
  },

  async startBatch() {
    return answered(await startBatch(await workspace(), String($.id ?? ''), body(), { env: $.app.workbench.shellEnv(), script: env.BATCH_SCRIPT }))
  },

  async stopBatch() {
    return answered(await stopBatch(await workspace(), String($.id ?? '')))
  },

  async askBatch() {
    return answered(await askBatch(await workspace(), String($.id ?? ''), body().ask, env.CLAUDE_BIN))
  },

  async closeFixed() {
    const out = answered(await closeFixed(await workspace(), String($.id ?? ''), body().row))
    forgetAtlas()
    return out
  },

  async prepBatch() {
    return answered(await prepBatch(await workspace(), body(), { env: $.app.workbench.shellEnv(), bin: env.CLAUDE_BIN }))
  },

  async cloud() {
    return readCloud(await workspace())
  },

  async startCloud() {
    return answered(await startCloud(await workspace(), String($.id ?? ''), body()))
  },

  async closeCloud() {
    await workspace()
    return answered(closeCloud(String($.id ?? '')))
  },

  async setCloud() {
    await workspace()
    return answered(await setCloud(String($.id ?? ''), body()))
  },

  async discuss() {
    const root  = await workspace()
    const input = body()
    const atlas = await readAtlas(root)
    const out   = composePrompt(atlas, input)
    if ('refused' in out) throw new BadRequest(out.refused)

    const wb     = $.app.workbench
    const pinned = wb.pin(root)
    if ('refused' in pinned) throw new Conflict(pinned.refused)
    let target = pinned.pin

    if (input.branch) {
      const slug   = branchSlug(out.ids, s => 'refused' in branchName(root, s))
      const forked = await wb.fork(target.id, { slug })
      if ('refused' in forked) throw new Conflict(forked.refused)
      // A branch resumes its parent's chat; a discussion starts its own.
      await wb.fresh(forked.pin.id)
      target = forked.pin
    }

    const sent = await wb.send(target.id, out.prompt)
    if ('refused' in sent) throw new BadRequest(sent.refused)
    const about = aboutOf(atlas, String(input.text ?? ''))
    if (about) wb.tie(target.id, null, about)
    return { pin: { id: target.id, name: target.name, branch: target.branch }, queued: sent.queued, ids: out.ids }
  },

  async decide() {
    const root = await workspace()
    const f    = await loadFli()
    const b    = body()
    const out  = f.decide({
      root,
      id:      String($.id ?? ''),
      pick:    String(b.pick ?? ''),
      why:     String(b.why ?? ''),
      section: String(b.section ?? ''),
    })
    if (!out.ok) throw new BadRequest(out.reason)
    forgetAtlas()
    return out
  },

})
