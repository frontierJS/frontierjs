// ─── prove.js — run what `fli proves` names ──────────────────────────────────
//
// `proves` answers *which drive*, and a person or an agent then did the rest by
// hand: read the *Start first* cell, start the API, poll its port, run the
// drive, stop what they started. An agent writes that spawn-and-poll by hand on
// every change, in a shell where backgrounding a server is unreliable, and a
// fix session spent seven of its thirty turns on it. This runs the same steps
// in the order `DRIVES.md` states them and reports one line per target.
//
// ── What it owns and what it borrows ────────────────────────────────────────
//
// It owns the ORDER only. Which targets is `provesFor`; what each drive needs
// first is the `needs` `runnables()` attaches from the *Start first* column;
// spawning, the process group and the kill are `children.js`'s, and whether a
// port answers is `ports.js`'s. Every one of those is injected, so the suite
// drives the order against fakes and nothing here spawns on its own.
//
// ── What it refuses ─────────────────────────────────────────────────────────
//
// **A server port that already answers.** A port that answers is not evidence
// the right process holds it (`FJS-740`) — a stale dev server from another tree
// passes every drive against the wrong code. The drive is failed by name with
// the port, and the servers it would have shared are not started.
//
// A step the table names and the drive's directory does not declare (`id:
// null` from `resolveNeeds`) fails its drive rather than being skipped, since a
// drive run without its preamble exits 1 on a missing server and reads as a
// broken change.
//
// Servers are started per drive and stopped after it. Two drives in one app
// could share an API, but a drive's `db:seed` runs before its servers, and a
// server kept across a reseed is serving rows the drive did not seed.
//
// ── A drive an open row says is broken is skipped ───────────────────────────
//
// Three example drives failed at HEAD for a fortnight, each with its own open
// row, and every `fli prove` over the example paid a minute to run them and
// print the same three `open:` tags; eight sessions in forty then ran the whole
// set a second time to see whether the tags were theirs. `skip(target)` is the
// caller's rule for which drives are not this change's to prove — `fli prove`
// passes `brokenDrives`, a row whose TITLE opens with the drive's name, and
// exempts a drive whose own file the change touches, since that change IS the
// fix the row waits on. A skipped drive is listed with its row, never folded
// into the passes.
//
// ── A pass is kept while the tree stands still ──────────────────────────────
//
// `kept` is `kept-passes.js`'s: which passes still answer. It is asked before a
// drive starts anything and told how each run ended. A kept drive is listed
// apart from the ones that ran, never folded into them: a pass nobody just
// watched is a different claim.
//
// Zero dependencies, plain ESM, node or bun — same rule as its neighbors.

import { HOLDS } from './runnables.js'

const TAIL     = 30
const POLLMS   = 250
const HOLDPOLL = 1000
const KILLMS   = 5000

const NONE_KEPT = { of: () => null, begin: () => () => {} }

/**
 * Run every target the proof rows name, in order.
 *
 * @param {object}   o
 * @param {object[]} o.proofs     `provesFor()`'s rows
 * @param {object[]} o.rows       `runnables()` — drive rows carry `needs`
 * @param {object}   o.procs      `{ startRow, stopRow, childOf, outputOf, alive, kill }` from `children.js`
 * @param {Function} o.answering  `port → Promise<boolean>`
 * @param {Function} [o.skip]     `target → string[] | null` — the open rows a drive is skipped on
 * @param {object}   [o.kept]     `{ of, begin }` — `keptPasses(root)`
 * @param {Function} [o.hold]     `resource → { ok, release } | { ok: false, by }` — `treeHold(root)`
 * @param {Function} [o.say]      one progress line
 * @returns {Promise<{ ran: object[], kept: object[], skipped: object[], read: object[], gone: object[] }>}
 */
export async function prove({ proofs, rows, procs, answering, skip = () => null, kept = NONE_KEPT, hold = () => ({ ok: true, release() {} }), say = () => {}, bootMs = 60_000, runMs = 600_000, stopMs = 15_000, holdMs = 600_000, sleep = ms => new Promise(r => setTimeout(r, ms)) }) {
  const byId = new Map(rows.map(r => [r.id, r]))
  const seen = new Set()
  const out  = { ran: [], kept: [], skipped: [], read: [], gone: [] }

  for (const proof of proofs) {
    for (const t of proof.targets) {
      if (t.kind === 'file')    { out.read.push(t); continue }
      if (t.kind === 'unknown' || !t.command) { out.gone.push(t); continue }

      const key = `${t.dir}::${t.command}`
      if (seen.has(key)) continue
      seen.add(key)

      const open = skip(t)
      if (open?.length) {
        say(`– ${t.dir}: ${t.command} — skipped, open: ${open.join(', ')}`)
        out.skipped.push({ name: t.name, dir: t.dir, command: t.command, open })
        continue
      }

      const pass = kept.of(t)
      if (pass) {
        say(`= ${t.dir}: ${t.command} — kept from ${pass.at}`)
        out.kept.push({ name: t.name, dir: t.dir, command: t.command, ...pass })
        continue
      }

      const drive = t.id ? byId.get(t.id) : null
      const argv  = t.command.split(/\s+/)
      const row   = { id: t.id ?? `script:${t.dir}/${t.name}`, name: t.name, dir: t.dir, kind: drive?.kind ?? 'script', argv }

      say(`▸ ${t.dir}: ${t.command}`)
      const end = kept.begin(t)
      const ran = await one(row, drive?.needs ?? [], drive?.holds ?? [], { byId, procs, answering, hold, say, bootMs, runMs, stopMs, holdMs, sleep })
      end(ran)
      out.ran.push(ran)
    }
  }
  return out
}

/**
 * The open register rows that name a failed drive — `verify:shell` → `FJS-1272`.
 *
 * A drive that was already failing reads exactly like one this change broke,
 * and telling them apart was a register search, two reruns and a HEAD worktree
 * (four turns, measured). A named row is a lead, not a verdict: it says the
 * failure is known, never that this change did not also cause it. Only a name
 * with a colon is looked up: a bare `verify` or `bun run test` is ordinary prose
 * in half the register.
 */
export function knownFailures(issues, name) {
  if (!/:/.test(name ?? '')) return []
  const word = new RegExp(`(^|[^\\w:-])${rx(name)}([^\\w:-]|$)`)
  return issues.filter(r => !r.closed && word.test(r.body ?? '')).map(r => r.id)
}

/**
 * The open rows whose TITLE opens with the drive's name — `verify:values
 * hangs: …` — which is a row about the drive, where `knownFailures`' body
 * match is any row that so much as cites it as the proof it needs. Only the
 * first is grounds to skip: a row waiting on `verify:live` to prove its fix is
 * the reason to run it.
 */
export function brokenDrives(issues, name) {
  if (!/:/.test(name ?? '')) return []
  const opens = new RegExp(`^${rx(name)}([^\\w:-]|$)`)
  return issues.filter(r => !r.closed && opens.test((r.title ?? '').trim())).map(r => r.id)
}

const rx = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

async function one(row, needs, holds, ctx) {
  const t0      = Date.now()
  const started = []
  const result  = (ok, extra) => ({ name: row.name, dir: row.dir, command: row.argv.join(' '), ok, ms: Date.now() - t0, ...extra })

  const unknown = holds.filter(h => !HOLDS.includes(h))
  if (unknown.length) return result(false, { reason: `${row.name} declares holds \`${unknown.join('`, `')}\`, which is no resource (${HOLDS.join(', ')})` })
  const held = await takeHolds(holds, ctx)
  if (held.reason) return result(false, { reason: held.reason })

  try {
    for (const need of needs) {
      if (!need.id) return result(false, { reason: `Start first names \`${need.run}\`, which ${row.dir} does not declare` })
      const nrow = ctx.byId.get(need.id)

      if (typeof nrow?.port === 'number') {
        if (await ctx.answering(nrow.port)) {
          return result(false, { reason: `port ${nrow.port} (${need.script}) already answers — stop what holds it; a port that answers is not the right process (FJS-740)` })
        }
        ctx.say(`  start ${need.script} → :${nrow.port}`)
        const up = await boot(nrow, ctx)
        started.push({ id: nrow.id, pid: up.pid })
        if (!up.ok) return result(false, { reason: up.reason, tail: up.tail })
        continue
      }

      ctx.say(`  run ${need.script}`)
      const ran = await runToExit(nrow ?? { id: need.id, name: need.script, dir: row.dir, argv: need.run.split(/\s+/) }, ctx, ctx.runMs)
      if (ran.code !== 0) return result(false, { reason: `${need.script} exited ${ran.code}`, tail: ran.tail })
    }

    const ran = await runToExit(row, ctx, ctx.runMs)
    return result(ran.code === 0, { code: ran.code, tail: ran.tail, ...(ran.code === 0 ? {} : { reason: ran.timedOut ? `no exit after ${ctx.runMs / 1000}s` : `exited ${ran.code}` }) })
  } finally {
    for (const { id } of started.reverse()) ctx.procs.stopRow(id)
    // The next drive starts the same ports, so a stop is done when the process
    // group is GONE, not when the row's port goes quiet: junction closes its
    // listener first and holds every other port it bound -- the example's psp
    // sink -- through its drain, and the next API died on that bind (FJS-4604).
    // Past the grace it is killed, as an orchestrator would, and still waited
    // on: a SIGKILLed group exits a beat later, and the next drive read its
    // port as answering and refused to start (FJS-4498).
    for (const { id, pid } of started) {
      const port = ctx.byId.get(id)?.port
      const holding = async () => (pid != null && ctx.procs.alive(pid)) || (typeof port === 'number' && await ctx.answering(port))
      let waited = 0
      for (; waited < ctx.stopMs && await holding(); waited += POLLMS) await ctx.sleep(POLLMS)
      if (waited < ctx.stopMs || pid == null || !ctx.procs.alive(pid)) continue
      ctx.procs.kill(pid)
      for (let after = 0; after < KILLMS && await holding(); after += POLLMS) await ctx.sleep(POLLMS)
    }
    for (const h of held.taken.reverse()) h.release()
  }
}

// In `HOLDS` order always, so two runs each waiting on a second resource while
// holding a first cannot be waiting on each other.
async function takeHolds(names, ctx) {
  const taken = []
  for (const name of HOLDS.filter(h => names.includes(h))) {
    for (let waited = 0, told = false; ; waited += HOLDPOLL) {
      const got = ctx.hold(name)
      if (got.ok) { taken.push(got); break }
      if (waited >= ctx.holdMs) {
        for (const h of taken.reverse()) h.release()
        return { taken: [], reason: `${name} still held by pid ${got.by ?? '?'} after ${ctx.holdMs / 1000}s — another fli prove in this tree` }
      }
      if (!told) { ctx.say(`  waiting on ${name} — held by pid ${got.by ?? '?'}, another fli prove in this tree`); told = true }
      await ctx.sleep(HOLDPOLL)
    }
  }
  return { taken }
}

async function boot(nrow, ctx) {
  const s = ctx.procs.startRow(nrow)
  if (!s.ok) return { ok: false, reason: s.error }
  for (let waited = 0; waited < ctx.bootMs; waited += POLLMS) {
    if (await ctx.answering(nrow.port)) return { ok: true, pid: s.pid }
    const exit = ctx.procs.childOf(nrow.id)?.exit
    if (exit) return { ok: false, pid: s.pid, reason: `${nrow.name} exited ${exit.code ?? exit.signal} before :${nrow.port} answered`, tail: tail(ctx, nrow.id) }
    await ctx.sleep(POLLMS)
  }
  return { ok: false, pid: s.pid, reason: `${nrow.name} started and :${nrow.port} did not answer within ${ctx.bootMs / 1000}s`, tail: tail(ctx, nrow.id) }
}

async function runToExit(row, ctx, limit) {
  const s = ctx.procs.startRow(row)
  if (!s.ok) return { code: null, tail: [s.error] }
  for (let waited = 0; waited < limit; waited += POLLMS) {
    const exit = ctx.procs.childOf(row.id)?.exit
    if (exit) {
      const lines = tail(ctx, row.id)
      ctx.procs.stopRow(row.id)
      return { code: exit.code ?? exit.signal, tail: lines }
    }
    await ctx.sleep(POLLMS)
  }
  const lines = tail(ctx, row.id)
  ctx.procs.stopRow(row.id)
  return { code: null, timedOut: true, tail: lines }
}

// `children.js` spawns with FORCE_COLOR, and escape codes are tokens to an agent.
function tail(ctx, id) { return ctx.procs.outputOf(id).slice(-TAIL).map(l => l.replace(/\x1b\[[0-9;]*m/g, '')) }
