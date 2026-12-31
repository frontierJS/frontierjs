// What every door of the differential run shares: the loop over one case, the
// comparisons, which rule decided, the shrinker, the shards and the report.
//
// A door is the way a case reaches the code under test. Litestone's (`run.mjs`)
// calls the client; Junction's sends requests. `main(door)` is the whole
// program, and a door is:
//
//   src       the package under test, named in the report
//   replay    the command a disagreement's replay line starts with
//   told      the report's word for the code's own answer, beside `docs`
//   opens     the verb a schema the code refused to build is reported under
//   load()    imports the code under test, once per process
//   open(spec, clock)   builds the case's database and answers a session:
//     exec(op, i)           the door's answer to one operation
//     grade(op, exp, act)   null, or { kind, exp, act, tag } against the prediction
//     tables()              every row as stored: { box, doc, user }
//     close()
//
// A door whose operations differ from the statement verbs adds:
//
//   shape                    options for `genSpec` and `genOps`, so the cases suit the door
//   predict(model, op, i, off)   the prediction, where the door's operation is
//                            not the statement's; `off` is the rule switched off
//   counts(op, spec)         whether a cell this operation decides is the door's
//   sig(op, prediction)      what of a prediction must differ for a rule to have decided,
//                            where that is not the answer, the events and the tables
//   plans(row, key)          whether a planned cell is one the door can decide
//   planned                  [[row, key]]: the door's own cells, where they are not litestone's
//   caseText(spec, ops, fail)    the shrunk case as the door would send it
//   excuses                  [{ id, says }]: the door's own open rows, named in the report
//
// The tables are compared here after every operation, whatever the door.

import { Model, KNOWN } from './model.mjs'
import {
  makeRng, genSpec, genOps, sanitize, caseText, SPEC_SIMPLIFIERS, MODELS, OWN, READS, WRITES, EXCLUDED, FAMILIES,
  plannedCells, wantedShapes, specShapes, ruleKeys, crossKeys, rowLabel,
} from './gen.mjs'

const argv = process.argv.slice(2)
export const flag = (name, fallback = null) => {
  const at = argv.indexOf(`--${name}`)
  if (at < 0) return fallback
  const next = argv[at + 1]
  return next == null || next.startsWith('--') ? true : next
}
const startSeed = Number(flag('seed', Math.floor(Math.random() * 1e9)))
const maxCases = flag('cases') ? Number(flag('cases')) : Infinity
// A run asked for a number of cases runs them all: a clock that cut it short
// would make the same command decide fewer cells on a slower machine.
const seconds = flag('seconds') ? Number(flag('seconds')) : maxCases === Infinity ? 40 : Infinity
const minCells = Number(flag('cells', 0))
const json = !!flag('json') || !!flag('child')
const first = !!flag('first')
const brief = !!flag('brief')
const maxSigs = Number(flag('max', 8))
const shards = Math.min(4, Number(flag('shards', 1)))

const say = text => process.stdout.write(`${text}\n`)
const byId = (a, b) => a.id - b.id

export function stable(v) {
  if (v === undefined) return 'null'
  if (v === null || typeof v !== 'object') return typeof v === 'number' && !Number.isInteger(v) ? v.toFixed(9) : JSON.stringify(v)
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`
  return `{${Object.keys(v).filter(k => v[k] !== undefined).sort().map(k => `${k}:${stable(v[k])}`).join(',')}}`
}

// Order the docs leave open is taken out of both answers before they are compared.
export function norm(op, v) {
  if (op.v === 'tx') {
    const outs = v?.rolledBack ?? v
    const each = Array.isArray(outs) ? outs.map((x, j) => norm(op.ops[j], x)) : outs
    return v?.rolledBack ? { rolledBack: each } : each
  }
  if (v == null) return null
  if (op.v === 'restore' && Array.isArray(v)) return [...v].sort(byId)
  if (op.v === 'groupBy' && Array.isArray(v)) return [...v].sort((a, b) => String(a.status).localeCompare(String(b.status)))
  if (op.v === 'findMany' && Array.isArray(v)) return v.map(b => Array.isArray(b.docs) ? { ...b, docs: [...b.docs].sort(byId) } : b)
  if (op.v === 'create' && typeof v === 'object') { const { docs, box, ...rest } = v; return rest }
  return v
}

// ── a call on the client ─────────────────────────────────────────────────────

const accessor = (db, as) => as === 'sys' ? db.asSystem() : as == null ? db : db.$setAuth(structuredClone(as))
const call = (db, op) => accessor(db, op.as)[op.m][op.v](structuredClone(op.a))

class Rollback extends Error {
  constructor(outs) { super('rollback'); this.outs = outs }
}

// One operation called on a litestone client, as its principal.
export async function direct(db, op, clock, i) {
  try {
    if (op.v !== 'tx') { clock.t = i * 32; return { ok: await call(db, op) } }
    const outs = await db.$transaction(async tx => {
      const each = []
      for (let j = 0; j < op.ops.length; j++) { clock.t = i * 32 + j; each.push(await call(tx, op.ops[j])) }
      if (op.rollback) throw new Rollback(each)
      return each
    })
    return { ok: outs }
  } catch (e) {
    if (e instanceof Rollback) return { ok: { rolledBack: e.outs } }
    return { err: { name: e?.name, status: e?.status, required: e?.required, got: e?.got, batchIndex: e?.batchIndex, message: String(e?.message).replace(/\s+/g, ' ').slice(0, 220) } }
  }
}

export async function tablesOf(db) {
  const sys = db.asSystem()
  return { box: await sys.sql`SELECT * FROM box ORDER BY id`, doc: await sys.sql`SELECT * FROM doc ORDER BY id`, user: await sys.sql`SELECT * FROM user` }
}

// ── the comparisons ──────────────────────────────────────────────────────────

const errText = e => `${e.name}${e.status ? `/${e.status}` : ''}${e.required != null ? ` (requires ${e.required}, has ${e.got})` : ''}${e.row != null ? ` at data[${e.row}]` : ''}`
const sameErr = (want, got) => want.name === got.name
  && (want.status == null || want.status === got.status)
  && (want.required == null || (want.required === got.required && want.got === got.got))
  && (got.batchIndex == null || want.row == null || want.row === got.batchIndex)

export function compareOutcome(op, exp, act) {
  if (exp.errs) {
    const wanted = [...new Set(exp.errs.map(errText))].join(' or ')
    if (!act.err) return { kind: 'outcome', exp: `refuses with ${wanted}`, act: `returns ${stable(norm(op, act.ok))}`, tag: `E>V` }
    if (exp.errs.some(e => sameErr(e, act.err))) return null
    return { kind: 'outcome', exp: `refuses with ${wanted}`, act: `throws ${act.err.name}${act.err.status ? `/${act.err.status}` : ''}${act.err.batchIndex != null ? ` at data[${act.err.batchIndex}]` : ''}: ${act.err.message}`, tag: `E>${act.err.name}` }
  }
  if (act.err) {
    if (exp.also?.some(e => sameErr(e, act.err))) return null
    return { kind: 'outcome', exp: `returns ${stable(norm(op, exp.ok))}`, act: `throws ${act.err.name}${act.err.status ? `/${act.err.status}` : ''}: ${act.err.message}`, tag: `V>${act.err.name}` }
  }
  const want = stable(norm(op, exp.ok)), got = stable(norm(op, act.ok))
  return want === got ? null : { kind: 'outcome', exp: `returns ${want}`, act: `returns ${got}`, tag: 'V>V' }
}

const hasBoxWrite = op => op.ops.some(s => s.m === 'box' && WRITES.includes(s.v) || s.a?.data?.box?.create)

// A cascade's child events and a nested write's are not described anywhere, so
// an op is graded on the events of the model it was called on.
export function compareEvents(op, exp, seen) {
  let heard = seen.map(e => `${e.model}:${e.event}/${e.operation}/${e.scope}/${e.count}/${e.scope === 'row' ? e.result?.id ?? '-' : '-'}`)
  let want = exp.events
  if (op.v === 'tx') {
    if (!exp.out.errs && !op.rollback && hasBoxWrite(op)) return null
  } else {
    const own = op.m === 'doc' ? 'Doc:' : 'Box:'
    heard = heard.filter(e => e.startsWith(own))
  }
  if (op.v === 'restore') { heard = [...heard].sort(); want = [...want].sort() }
  if (heard.join(' ') === want.join(' ')) return null
  return { kind: 'events', exp: `announces [${want.join(' ')}]`, act: `announces [${heard.join(' ')}]`, tag: `${want.length}>${heard.length}` }
}

function compareTables(want, tables) {
  for (const t of ['doc', 'box', 'user']) {
    const a = stable(want[t] ?? []), b = stable(tables[t].map(r => ({ ...r })))
    if (a !== b) return { kind: 'tables', exp: `${t} holds ${a}`, act: `${t} holds ${b}`, tag: t }
  }
  return null
}

// ── which rule decided ───────────────────────────────────────────────────────

function predSig(op, p) {
  const out = p.out.errs ? ['E', ...[...new Set(p.out.errs.map(e => e.name))].sort()] : ['V', norm(op, p.out.ok)]
  return stable([out, p.events, p.tables])
}

// A cell counts only when the model with that one rule switched off predicts a
// different answer, row state or event for this very case.
function decide({ predict, sign, spec, keys, cross }, op, i, real, cells) {
  // A rule that decided took effect, and every effect is recorded as a hit;
  // `cross` names the few that act through another rule.
  const live = new Set(real.hits.map(h => h.key))
  const candidates = op.v === 'tx' ? (op.rollback ? ['tx.rollback'] : []) : keys.filter(k => live.has(k) || cross.has(k))
  if (!candidates.length) return
  const row = rowLabel(op)
  const want = sign(op, real)
  for (const key of candidates) {
    const without = predict(op, i, key)
    if (without.skip || sign(op, without) === want) continue
    const cell = ((cells[row] ??= {})[key] ??= { n: 0, shapes: {} })
    cell.n++
    const hits = real.hits.filter(h => h.key === key)
    const tags = new Set(specShapes(spec, key))
    const ids = new Set(hits.map(h => h.id).filter(x => x != null))
    const parents = new Set(hits.map(h => h.parent).filter(x => x != null))
    if (ids.size === 1) tags.add('one row')
    if (ids.size > 1) tags.add('several rows')
    if (parents.size > 1) tags.add('several parents')
    for (const h of hits) { if (h.half) tags.add(h.half); if (h.extra) tags.add(h.extra) }
    for (const t of tags) cell.shapes[t] = (cell.shapes[t] ?? 0) + 1
  }
}

// ── the run of one case ──────────────────────────────────────────────────────

const stats = { cases: 0, ops: 0, skipped: 0 }

async function runCase(door, spec, ops, cells) {
  let session
  try {
    session = await door.open(spec, { t: 0 })
  } catch (e) {
    return { i: -1, verb: door.opens, kind: 'schema', exp: 'a schema the docs describe builds', act: `${e?.name}: ${String(e?.message).replace(/\s+/g, ' ').slice(0, 300)}`, tag: 'schema' }
  }
  const model = new Model(spec)
  const predict = door.predict ? (op, i, off = null) => door.predict(model, op, i, off) : (op, i, off = null) => model.predict(op, i, off)
  const rules = { predict, sign: door.sig ?? predSig, spec, keys: cells ? ruleKeys(spec) : [], cross: cells ? crossKeys(spec) : null }
  try {
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i]
      const exp = predict(op, i)
      if (exp.skip) { if (cells) stats.skipped++; continue }
      if (cells) { stats.ops++; if (!door.counts || door.counts(op, spec)) decide(rules, op, i, exp, cells) }
      const act = await session.exec(op, i, model)
      const bad = session.grade(op, exp, act) ?? compareTables(model.dump(exp.tables), await session.tables())
      if (bad) return { i, verb: op.v === 'tx' ? 'tx' : rowLabel(op), ...bad }
      model.commit(exp)
    }
  } catch (e) {
    return { i: -2, verb: 'harness', kind: 'crash', exp: 'the harness runs', act: `${e?.name}: ${String(e?.stack).slice(0, 400)}`, tag: 'crash' }
  } finally {
    session.close()
  }
  return null
}

const sigOf = f => `${f.kind}|${f.verb}|${f.tag}`

async function shrink(door, spec, ops, fail, budgetMs = 6000) {
  const end = Date.now() + budgetMs
  const sig = sigOf(fail)
  const still = async (s, o) => {
    if (Date.now() > end) return null
    const fitted = sanitize(s, o)
    const f = await runCase(door, s, fitted, null)
    return f && sigOf(f) === sig ? { spec: s, ops: fitted.slice(0, f.i + 1), fail: f } : null
  }
  let best = (await still(spec, ops.slice(0, fail.i + 1))) ?? { spec, ops, fail }
  let moved = true
  while (moved && Date.now() < end) {
    moved = false
    for (let size = Math.max(1, best.ops.length >> 1); size >= 1; size >>= 1) {
      for (let at = 0; at + size <= best.ops.length;) {
        const got = await still(best.spec, best.ops.filter((_, k) => k < at || k >= at + size))
        if (got) { best = got; moved = true } else at += size
      }
    }
    for (let k = 0; k < best.ops.length; k++) {
      const op = best.ops[k]
      if (op.v !== 'tx') continue
      const flat = op.rollback ? [] : op.ops
      const got = await still(best.spec, [...best.ops.slice(0, k), ...flat, ...best.ops.slice(k + 1)])
      if (got) { best = got; moved = true }
    }
    for (const simpler of SPEC_SIMPLIFIERS) {
      const cand = simpler(best.spec)
      if (!cand) continue
      const got = await still(cand, best.ops)
      if (got) { best = got; moved = true }
    }
  }
  return best
}

// ── one process's share of the run ───────────────────────────────────────────

async function work(door) {
  await door.load()
  const cells = {}
  const features = {}
  const found = new Map()
  const started = Date.now()
  const deadline = started + seconds * 1000
  const count = name => { features[name] = (features[name] ?? 0) + 1 }
  for (let n = 0; n < maxCases && Date.now() < deadline; n++) {
    const seed = startSeed + n
    const r = makeRng(seed)
    const spec = genSpec(r, door.shape)
    const ops = genOps(r, spec, door.shape)
    stats.cases++
    for (const m of MODELS) {
      for (const f of ['unique', 'version', 'createdBy', 'updatedBy', 'soft', 'templates', 'gate', 'note', 'guarded']) if (spec[m][f]) count(`${m}.${f}`)
      if (Object.values(spec[m].map).some(Boolean)) count(`${m}.map`)
    }
    if (spec.rel.min != null || spec.rel.max != null) count('bounds')
    if (spec.rel.softCascade) count('cascade')
    const fail = await runCase(door, spec, ops, cells)
    if (!fail) continue
    const sig = sigOf(fail)
    const prior = found.get(sig)
    if (prior) { prior.count++; continue }
    if (found.size >= maxSigs) continue
    const entry = { sig, seed, count: 1, fail, spec, ops }
    found.set(sig, entry)
    if (!flag('no-shrink')) Object.assign(entry, await shrink(door, spec, ops, fail))
    if (first) break
  }
  return {
    seed: startSeed, ...stats, seconds: (Date.now() - started) / 1000, features, cells,
    disagreements: [...found.values()].map(f => ({ sig: f.sig, seed: f.seed, count: f.count, exp: f.fail.exp, act: f.fail.act, text: (door.caseText ?? caseText)(f.spec, f.ops, f.fail) })),
  }
}

// Shards are the same program on disjoint seed ranges, merged.
async function fanOut() {
  const pass = argv.filter((a, i) => !['--shards', '--seed'].includes(a) && !['--shards', '--seed'].includes(argv[i - 1]) && a !== '--json' && a !== '--brief')
  const kids = Array.from({ length: shards }, (_, k) => Bun.spawn([process.execPath, Bun.main, ...pass, '--child', '--seed', String(startSeed + k * 1_000_003)], { stdout: 'pipe', stderr: 'pipe', env: process.env }))
  const parts = []
  for (const kid of kids) {
    const out = await new Response(kid.stdout).text()
    await kid.exited
    try { parts.push(JSON.parse(out.trim().split('\n').pop())) }
    catch { parts.push({ cases: 0, ops: 0, skipped: 0, seconds: 0, features: {}, cells: {}, disagreements: [{ sig: 'crash|shard|crash', seed: startSeed, count: 1, exp: 'a shard runs', act: out.slice(-300) + (await new Response(kid.stderr).text()).slice(-300), text: '' }] }) }
  }
  const sum = { seed: startSeed, cases: 0, ops: 0, skipped: 0, seconds: 0, features: {}, cells: {}, disagreements: [] }
  for (const p of parts) {
    sum.cases += p.cases; sum.ops += p.ops; sum.skipped += p.skipped
    sum.seconds = Math.max(sum.seconds, p.seconds)
    for (const [k, v] of Object.entries(p.features)) sum.features[k] = (sum.features[k] ?? 0) + v
    for (const [row, by] of Object.entries(p.cells)) for (const [key, cell] of Object.entries(by)) {
      const into = ((sum.cells[row] ??= {})[key] ??= { n: 0, shapes: {} })
      into.n += cell.n
      for (const [t, n] of Object.entries(cell.shapes)) into.shapes[t] = (into.shapes[t] ?? 0) + n
    }
    for (const d of p.disagreements) {
      const prior = sum.disagreements.find(x => x.sig === d.sig)
      if (prior) prior.count += d.count
      else sum.disagreements.push(d)
    }
  }
  return sum
}

// ── the report ───────────────────────────────────────────────────────────────

// The cells a door can decide: every planned cell, less the ones it names as not its own.
const plannedFor = door => door.planned ?? (door.plans ? plannedCells().filter(([row, key]) => door.plans(row, key)) : plannedCells())

function holesOf(door, cells) {
  const undecided = [], shapes = []
  for (const [row, key] of plannedFor(door)) {
    const cell = cells[row]?.[key]
    if (!cell) { undecided.push([row, key]); continue }
    const missing = wantedShapes(row, key).filter(t => !cell.shapes[t])
    if (missing.length) shapes.push([row, key, missing])
  }
  return { undecided, shapes }
}

function report(door, run) {
  const { undecided, shapes } = holesOf(door, run.cells)
  if (json) {
    say(JSON.stringify({ ...run, holes: undecided.length, shapeHoles: shapes.length, disagreements: run.disagreements.map(({ text, ...d }) => flag('child') ? { ...d, text } : d), cells: flag('child') ? run.cells : undefined }))
    return
  }
  const planned = plannedFor(door)
  say(`differential — seed ${run.seed}${shards > 1 ? `, ${shards} shards` : ''} against ${door.src}`)
  say(`  families: ${[...FAMILIES].join(', ') || 'none'} · known-divergence switch ${KNOWN ? 'ON (FJS-5032 to FJS-5037 not graded; DIFFERENTIAL_KNOWN=off grades them)' : 'off'}`)
  if (door.excuses?.length && KNOWN) say(`  this door's own open rows, not graded: ${door.excuses.map(e => e.id).join(', ')}`)
  say(`  ${run.cases} cases, ${run.ops} operations compared, ${run.skipped} skipped as undocumented, ${run.seconds.toFixed(1)}s — ${Math.round(run.cases / run.seconds * 60)} cases/min, ${Math.round(run.ops / run.seconds * 60)} ops/min`)
  if (!brief) say(`  schemas carrying: ${Object.entries(run.features).sort().map(([k, v]) => `${k} ${v}`).join(' · ')}`)
  say('')
  say('decided cells — an operation counts for a rule only when the model with that one rule switched off answers differently.')
  if (!brief) {
    const rules = Object.keys(OWN)
    const listed = door.planned && new Set(door.planned.map(([row, key]) => `${row} × ${key}`))
    for (const m of MODELS) {
      say(`  ${`${m}.*`.padEnd(18)}${rules.map(x => x.slice(0, 7).padEnd(8)).join('')}`)
      for (const v of [...READS, ...WRITES]) {
        const line = rules.map(rule => {
          const mine = listed ? listed.has(`${m}.${v} × ${m}.${rule}`) : OWN[rule].includes(v) && door.plans?.(`${m}.${v}`, `${m}.${rule}`) !== false
          if (!mine) return '·'.padEnd(8)
          const n = run.cells[`${m}.${v}`]?.[`${m}.${rule}`]?.n ?? 0
          return (n ? String(n) : 'HOLE').padEnd(8)
        })
        say(`  ${v.padEnd(18)}${line.join('')}`)
      }
    }
    const own = new Set(MODELS.flatMap(m => Object.entries(OWN).flatMap(([rule, verbs]) => verbs.map(v => `${m}.${v} × ${m}.${rule}`))))
    const across = planned.filter(([row, key]) => !own.has(`${row} × ${key}`) && !listed?.has(`${row} × ${key}`)).map(([row, key]) => `${row} × ${key} ${run.cells[row]?.[key]?.n ?? 'HOLE'}`)
    if (across.length) say(`  across the relation, nested writes and transactions:\n    ${across.join('\n    ')}`)
  }
  say(`\n${planned.length - undecided.length} of ${planned.length} planned cells decided.`)
  if (brief && (undecided.length || shapes.length)) say(`${undecided.length} cell(s) no case decided, ${shapes.length} decided cell(s) missing a shape — the report without --brief names them`)
  if (!brief && undecided.length) {
    const byRow = new Map()
    for (const [row, key] of undecided) byRow.set(row, [...(byRow.get(row) ?? []), key])
    say(`${undecided.length} HOLE(S) — cells no case decided:`)
    for (const [row, keys] of byRow) say(`  ${row} × ${keys.join(', ')}`)
  }
  if (!brief && shapes.length) {
    say(`${shapes.length} decided cell(s) missing a shape:`)
    for (const [row, key, missing] of shapes) say(`  ${row} × ${key}: never ${missing.join(', ')}`)
  }
  if (!undecided.length && !shapes.length) say('every planned cell was decided, in every shape asked of it')
  if (!brief) say(`excluded by name:\n${EXCLUDED.map(([what, why]) => `  ${what} — ${why}`).join('\n')}`)
  if (!run.disagreements.length) { say('\nno disagreement'); return }
  say(`\n${run.disagreements.length} distinct disagreement(s):`)
  for (const f of run.disagreements) {
    say(`\n━━ ${f.sig} — first at seed ${f.seed}, seen in ${f.count} case(s) — replay: ${door.replay} --seed ${f.seed} --cases 1`)
    say(brief ? `   docs: ${f.exp.slice(0, 420)}\n   ${door.told}: ${f.act.slice(0, 420)}` : f.text)
  }
}

// A generator gone blind reads as a clean zero, so a run told how many cells
// its seeds decide fails when it decides fewer.
function shortfall(door, run) {
  if (!minCells || flag('child')) return null
  const decided = plannedFor(door).length - holesOf(door, run.cells).undecided.length
  return decided < minCells ? `${decided} planned cells decided, where --cells asks for ${minCells}` : null
}

export async function main(door) {
  // The code under test logs its own warnings, which would bury the report.
  console.warn = console.log = console.info = () => {}
  const run = shards > 1 && !flag('child') ? await fanOut() : await work(door)
  report(door, run)
  const short = shortfall(door, run)
  if (short && !json) say(`\nshort run: ${short}`)
  process.exit(run.disagreements.length || short ? 1 : 0)
}
