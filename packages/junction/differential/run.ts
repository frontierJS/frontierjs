#!/usr/bin/env bun
// The differential run through Junction: litestone's random cases, with every
// operation that has a route sent as a request and graded against the same
// model, translated.
//
//   bun differential/run.ts                      40 seconds from a fresh seed
//   bun differential/run.ts --seed 7 --cases 1   replay one case exactly
//   bun differential/run.ts --seed 7 --seconds 60 --shards 4
//   bun differential/run.ts --src /path/to/a/junction/package   grade another copy
//
// The loop, the comparisons, the shards and the report are litestone's
// `differential/harness.mjs`; this file is Junction's door into it and
// `translate.ts` is what the door says. An operation with no route runs on the
// client, so the tables stay as varied as the generator makes them.

import path from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { main, flag, direct, tablesOf, compareOutcome, stable } from '../../litestone/differential/harness.mjs'
import { BASE, KNOWN, Skip } from '../../litestone/differential/model.mjs'
import { schemaText, opText, MODELS, PEOPLE, WRITES } from '../../litestone/differential/gen.mjs'
import { MARK, MARK_SERVICE, openSockets, joinAs, type Listener } from './frames.ts'
import { HELD_ROWS, HELD_EXCUSES, heldAt, planAt, opening, owedLists, carried, openLists, gradeLists } from './held.ts'
import { FRAME_ROWS, FRAME_EXCUSES, owedFrames, gradeFrames, gradeRegrades } from './owed.ts'
import { ROWS, EXCUSES, ROUTED, BULK, staysHome, requestOf, readOf, countOf, grade, gradeRelation, predictBulk, settingsOf, dress, refusedAsRead, GATE_OF, type Facts, type Wire } from './translate.ts'

const here = import.meta.dir
const repo = path.join(here, '../../..')
const pkg  = path.resolve(flag('src', path.join(here, '..')))
// `--through frames` also grades what every principal's socket is sent.
const FRAMES = flag('through') === 'frames'
// `--through resource` grades the list each principal's client holds instead.
const HELD   = flag('through') === 'resource'
const LIVE   = FRAMES || HELD
// Every principal, a second tab of one, and a socket that joined one channel of the two.
const LISTENERS: Listener[] = HELD ? [] : [...PEOPLE.map((as: unknown) => ({ as })), { as: PEOPLE[1] }, { as: PEOPLE[3], only: 'box' }]
// Who a held list's frames are predicted for: every principal, by its place in PEOPLE.
const HOLDERS: Listener[] = PEOPLE.map((as: unknown) => ({ as }))
const OWN: Record<string, { id: string; says: string }[]> = { 'owed.ts': FRAMES ? FRAME_EXCUSES : [], 'held.ts': HELD ? HELD_EXCUSES : [] }
const excuses = [...EXCUSES, ...OWN['owed.ts'], ...OWN['held.ts']]

let J: any, createClient: any, createJunctionClient: any

// ─── every sentence the translation rests on is somewhere ────────────────────

function unresolved(): string[] {
  const rules     = new Set<string>()
  const specDir   = path.join(repo, 'spec')
  for (const entry of ['envelope', 'errors', 'directives']) {
    for (const m of readFileSync(path.join(specDir, entry, 'README.md'), 'utf8').matchAll(/r\[([^\]\s]+)\]/g)) rules.add(m[1])
  }
  const decisions = readFileSync(path.join(repo, 'DECISIONS.md'), 'utf8')
  const resolves  = (source: string) => {
    if (/^FJS-D\d+$/.test(source)) return decisions.includes(`id="${source.toLowerCase()}"`)
    if (source.includes('/'))      return existsSync(path.join(repo, source))
    return rules.has(source)
  }
  const gone: string[] = []
  for (const [id, row] of Object.entries({ ...ROWS, ...(LIVE ? FRAME_ROWS : {}), ...(HELD ? HELD_ROWS : {}) })) {
    if (!row.source.length && row.grade !== 'observed') gone.push(`${id}: no source, and it is not marked observed`)
    for (const source of row.source) if (!resolves(source)) gone.push(`${id}: ${source}`)
  }
  // An excuse outlives its row in silence, and two of them keep a fixed path off the wire.
  const issues = readFileSync(path.join(repo, 'ISSUES.md'), 'utf8').split('\n')
  for (const { id } of excuses) {
    const row = issues.find(line => line.includes(`id="${id.toLowerCase()}"`))
    const file = Object.keys(OWN).find(f => OWN[f].some(x => x.id === id)) ?? 'translate.ts'
    if (!row || row.split('|')[4]?.trim() === 'closed') gone.push(`${id} is excused in ${file} and is no longer open`)
  }
  return gone
}

// ─── the principal travels as the token ──────────────────────────────────────

const tokenOf     = (as: unknown) => Buffer.from(JSON.stringify(as)).toString('base64url')
const principalOf = (token: string) => JSON.parse(Buffer.from(token, 'base64url').toString())
const NAMES: Record<string, string> = { box: 'Box', doc: 'Doc' }

async function send(app: any, wire: Wire, as: unknown) {
  const headers: Record<string, string> = { ...wire.headers }
  if (wire.body !== undefined) headers['content-type'] = 'application/json'
  if (as != null) headers.authorization = `Bearer ${tokenOf(as)}`
  const res: Response = await app.http.fetch(new Request(`http://localhost${wire.path}`, {
    method: wire.method, headers, body: wire.body !== undefined ? JSON.stringify(wire.body) : undefined,
  }))
  const text = await res.text()
  let json: any
  try { json = JSON.parse(text) } catch { json = undefined }
  return { status: res.status, json, text }
}

// What the model is asked beside the operation itself, before the request moves the tables.
function factsFor(model: any, op: any, i: number): Facts {
  const facts: Facts = { page: settingsOf(model.spec).page }
  if (op.as == null) facts.gated = !!model.atGate(op.m, GATE_OF[op.v], null).errs?.some((e: any) => e.required != null)
  if (op.v === 'update' || op.v === 'remove') {
    const read = model.predict(readOf(op), i)
    if (!read.skip) facts.canRead = !read.out.errs && read.out.ok != null
  }
  if (op.v === 'findMany') {
    const count = model.predict(countOf(op), i)
    if (!count.skip && !count.out.errs) facts.total = count.out.ok
  }
  return facts
}

const home = (op: any, spec: unknown) => staysHome(op, KNOWN, settingsOf(spec))

async function open(spec: any, clock: { t: number }) {
  const db  = await createClient({ db: ':memory:', schema: schemaText(spec) + (LIVE ? MARK : ''), now: () => new Date(BASE + clock.t * 1000) })
  const app = J.createApp({
    db, logLevel: 'silent', config: { port: 0, hostname: '127.0.0.1' },
    auth: { verifySession: async (token: string) => principalOf(token) },
  })
  const set = settingsOf(spec)
  // In one process a reload is answered before the next request is sent, so no frame ever meets a read
  // that is out. A find waits here from an operation left unread until the next one's frames are in.
  const gate = { hold: null as Promise<void> | null, open: () => {} }
  const slow = HELD ? [async () => { await gate.hold }] : []
  const said: Record<string, (m: string) => object> = {
    channel:  m => ({ channel: m, hooks: { after: { find: slow } } }),
    function: m => ({ channel: () => app.channel(m), hooks: { after: { find: slow } } }),
    hook:     m => ({ hooks: { after: { all: [J.announce(() => app.channel(m))], find: slow } } }),
  }
  for (const m of MODELS) app.services.register(J.createService({ name: m, model: NAMES[m], ...said[LIVE ? set.announce : 'channel'](m), allowBulk: set.allowBulk, bulkMax: set.bulkMax, paginate: set.page }))
  let socks: Awaited<ReturnType<typeof openSockets>> | null = null
  let lists: ReturnType<typeof openLists> | null = null
  if (LIVE) {
    const names = [...MODELS, MARK_SERVICE]
    app.services.register(J.createService({ name: MARK_SERVICE, model: 'Mark', channel: MARK_SERVICE }))
    app.configure(J.channels(joinAs(names)))
    await app.start()
    socks = await openSockets({ app, db, port: app.http.port, listeners: LISTENERS, tokenOf })
    if (HELD) lists = openLists({ port: app.http.port, createJunctionClient, tokenOf })
  } else {
    await app._startForTest()
    app.http.router.build()
  }
  // A list held before the first operation whose load is not answered as the documents say.
  let early: ReturnType<typeof gradeLists> = null
  for (const { held, load } of lists ? opening(spec, set) : []) {
    if (load !== 'unsaid') early ??= gradeLists([], new Map(), { due: load, ok: await lists!.hold(held) })
  }

  // The relation a write was asked for, as the model says its caller reads it once the write has landed.
  let asked: any = null
  function related(op: any, exp: any, act: any) {
    if (!op.wire?.populate || exp.out.errs || exp.out.ok == null) return null
    const row = exp.tables[op.m].find((r: any) => r.id === exp.out.ok.id)
    try {
      const want = asked.shaped(op.m, exp.tables, row, { include: { [op.wire.populate]: true } }, op.as)[op.wire.populate]
      return gradeRelation(op, want, act.res)
    } catch (e) {
      if (e instanceof Skip) return null
      throw e
    }
  }

  async function answer(op: any, i: number, model: any) {
    asked = model
    if (home(op, spec)) return { home: await direct(db, op, clock, i) }
    const facts = factsFor(model, op, i)
    clock.t = i * 32
    return { res: await send(app, requestOf(op), op.as), facts }
  }

  let late: string[] = []
  // The lists an operation not waited for left owed a reload, and what every list was owed by it.
  let redo: string[] = []
  let unread: { lists: any[] } | null = null
  return {
    async exec(op: any, i: number, model: any) {
      if (!socks) return answer(op, i, model)
      socks.clear()
      // A list owed a reload asks on alternate operations as the next one starts, so its frames meet the answer in flight.
      lists?.restart(late)
      late = []
      // The reads an unread operation's frames started reach the app before this request, and their answers after its frames.
      if (lists && gate.hold) { await lists.flown(); gate.hold = null }
      const act: any = await answer(op, i, model)
      if (!lists) {
        await socks.settle()
        act.heard = socks.heard()
        return act
      }
      const plan = planAt(model, i)
      if (plan?.fresh && plan.load === 'unsaid') lists.drop(plan.fresh.key)
      else if (plan?.fresh) act.loaded = { due: plan.load, ok: await lists.hold(plan.fresh) }
      // One operation in five is not waited for, so the next one's frames meet its reloads in flight.
      if (i % 5 === 3 && !plan?.fresh && !unread) {
        late = redo = plan?.again ?? []
        gate.hold = new Promise<void>(done => { gate.open = done })
        act.unread = true
        return act
      }
      await lists.settle(await socks.settle(), gate.open)
      act.lists = lists.read(unread !== null)
      const again   = [...new Set([...(plan?.again ?? []), ...redo, ...lists.behind()])]
      redo = []
      if (i % 2) await lists.refresh(again)
      else late = again
      return act
    },
    grade(op: any, exp: any, act: any) {
      const bad = act.home ? compareOutcome(op, exp.out, act.home) : grade(op, exp.out, act.res, act.facts, KNOWN) ?? related(op, exp, act)
      if (bad || !LIVE) return bad
      if (HELD && act.unread) { unread = { lists: exp.lists }; return early }
      if (HELD) {
        const owed = unread ? carried(unread.lists, exp.lists) : exp.lists
        unread = null
        return early ?? gradeLists(owed, act.lists, act.loaded ?? null)
      }
      const road = act.home ? 'tap' : 'service'
      const lost = gradeRegrades(exp.regrades, act.heard, LISTENERS, road)
      if (lost || !exp.frames) return lost
      // A write is graded on the frames of the model it was called on, as its events are.
      const own   = (f: any) => (op.v === 'tx' || f.event.startsWith(`${op.m} `)) && f.data?.operation !== 'regrade'
      const heard = act.heard.map((fs: any[]) => fs.filter(own))
      return gradeFrames(exp.frames, heard, LISTENERS, road)
    },
    tables: () => tablesOf(db),
    close() {
      gate.open()
      lists?.close()
      socks?.close()
      app.stop().catch(() => {})
      for (const k of ['$close', 'close']) { try { db[k](); break } catch {} }
    },
  }
}

// ─── the case as requests ────────────────────────────────────────────────────

const ANNOUNCED = { channel: 'channel: <name>', function: 'channel: () => app.channel(<name>)', hook: 'the announce() hook, no channel:' }

function wireText(op: any) {
  const wire = requestOf(op)
  const head = wire.headers ? `  ${Object.entries(wire.headers).map(([k, v]) => `${k}: ${v}`).join(', ')}` : ''
  const body = wire.body !== undefined ? `  ${JSON.stringify(wire.body)}` : ''
  return `${wire.method} ${wire.path}${head}${body}   // as ${JSON.stringify(op.as)}`
}

function caseText(spec: any, ops: any[], fail: any) {
  const set   = settingsOf(spec)
  const lines = ['// schema', schemaText(spec), '', `// services: allowBulk ${set.allowBulk}, bulkMax ${set.bulkMax}, paginate ${JSON.stringify(set.page)}${LIVE ? `, announced by ${ANNOUNCED[set.announce]}` : ''}`,
    '// a request is sent as its principal; an `await db…` line runs on the client']
  ops.forEach((op, i) => {
    if (i === fail.i) lines.push(`// ↓ the ${fail.kind} disagrees here`)
    lines.push(home(op, spec) ? opText(op) : wireText(op))
  })
  lines.push('', `// the docs say:  ${fail.exp}`, `// junction:      ${fail.act}`)
  return lines.join('\n')
}

// ─── the door ────────────────────────────────────────────────────────────────

// A write of many that travels is Junction's loop of single writes, in the generator's own tables too.
function answered(model: any, op: any, i: number, off: string | null) {
  if (!BULK.includes(op.v) || home(op, model.spec)) return model.predict(op, i, off)
  return predictBulk(model, op, i, off, settingsOf(model.spec))
}

function predict(model: any, op: any, i: number, off: string | null = null) {
  const p = answered(model, op, i, off)
  if (!LIVE || p.skip) return p
  const road = home(op, model.spec) ? 'tap' : 'service'
  if (HELD) {
    const set  = settingsOf(model.spec)
    const page = set.page
    const { lists, plan } = heldAt(model, op, i, set)
    const told = owedFrames({ model, op, exp: p, listeners: HOLDERS, path: road, announce: settingsOf(model.spec).announce, off })
    const owed = owedLists({ spec: model.spec, op, events: p.events, before: model.tables, after: p.tables, frames: told.frames, regrades: told.regrades, lists, fresh: plan.fresh?.key ?? null, page, i, off, known: KNOWN })
    if (off === null) plan.again = owed.lists.filter(l => l.again).map(l => l.key)
    return { ...p, lists: owed.lists, load: plan.load, hits: [...p.hits, ...told.hits, ...owed.hits] }
  }
  const owed = owedFrames({ model, op, exp: p, listeners: LISTENERS, path: road, announce: settingsOf(model.spec).announce, off })
  return { ...p, frames: owed.frames, regrades: owed.regrades, hits: [...p.hits, ...owed.hits] }
}

const routedRow = (row: string) => row.includes('(include') || (!row.includes('(') && ROUTED.includes(row.split('.')[1]))

// The frames layer's own cells: a write, and a rule that grades a recipient.
// A count names no row, so only the gate grades it; a removal carries the key
// alone, so no field rule shapes it.
const ROW_FRAMES  = ['create', 'createMany', 'update', 'updateMany', 'upsert', 'restore']
const KEY_FRAMES  = ['remove', 'removeMany', 'delete']
const frameCells  = MODELS.flatMap((m: string) => [
  ...WRITES.map((v: string) => [`${m}.${v}`, `${m}.gate`]),
  ...[...ROW_FRAMES, ...KEY_FRAMES].map(v => [`${m}.${v}`, `${m}.read`]),
  ...ROW_FRAMES.flatMap(v => [[`${m}.${v}`, `${m}.fieldRead`], [`${m}.${v}`, `${m}.guarded`]]),
])

await main({
  src: pkg,
  replay: `bun differential/run.ts${LIVE ? ` --through ${flag('through')}` : ''}`,
  told: 'http',
  opens: 'createApp',
  shape: { assignedKeys: true, predict, dress, hiddenInPolicy: true },
  predict,
  async load() {
    const gone = unresolved()
    if (gone.length) throw new Error(`the translation rests on what is not there — ${gone.join(' · ')}`)
    J = await import(path.join(pkg, 'index.ts'))
    ;({ createClient } = await import(path.join(here, '../../litestone/src/index.js')))
    ;({ createJunctionClient } = await import(path.join(pkg, 'src/client/index.ts')))
  },
  open,
  // Through frames a rule has decided when a socket is owed something else without it,
  // whichever road the write took.
  ...(LIVE
    ? { sig: (_op: any, p: any) => stable(HELD ? [p.load, p.lists.map((l: any) => [l.key, l.rows ?? l.all, l.why ?? null])] : [p.frames ?? null, p.regrades]), planned: frameCells }
    : { counts: (op: any, spec: unknown) => !home(op, spec) && !refusedAsRead(op, settingsOf(spec).page), plans: (row: string) => routedRow(row) }),
  caseText,
  excuses,
})
