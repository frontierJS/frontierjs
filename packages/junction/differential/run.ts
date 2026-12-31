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
import { FRAME_ROWS, FRAME_EXCUSES, owedFrames, gradeFrames, gradeRegrades } from './owed.ts'
import { ROWS, EXCUSES, ROUTED, BULK, staysHome, requestOf, readOf, countOf, grade, gradeRelation, predictBulk, settingsOf, dress, refusedAsRead, GATE_OF, type Facts, type Wire } from './translate.ts'

const here = import.meta.dir
const repo = path.join(here, '../../..')
const pkg  = path.resolve(flag('src', path.join(here, '..')))
// `--through frames` also grades what every principal's socket is sent.
const FRAMES = flag('through') === 'frames'
// Every principal, a second tab of one, and a socket that joined one channel of the two.
const LISTENERS: Listener[] = [...PEOPLE.map((as: unknown) => ({ as })), { as: PEOPLE[1] }, { as: PEOPLE[3], only: 'box' }]
const excuses = FRAMES ? [...EXCUSES, ...FRAME_EXCUSES] : EXCUSES

let J: any, createClient: any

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
  for (const [id, row] of Object.entries({ ...ROWS, ...(FRAMES ? FRAME_ROWS : {}) })) {
    if (!row.source.length && row.grade !== 'observed') gone.push(`${id}: no source, and it is not marked observed`)
    for (const source of row.source) if (!resolves(source)) gone.push(`${id}: ${source}`)
  }
  // An excuse outlives its row in silence, and two of them keep a fixed path off the wire.
  const issues = readFileSync(path.join(repo, 'ISSUES.md'), 'utf8').split('\n')
  for (const { id } of excuses) {
    const row = issues.find(line => line.includes(`id="${id.toLowerCase()}"`))
    const file = FRAME_EXCUSES.some(x => x.id === id) ? 'owed.ts' : 'translate.ts'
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
  const db  = await createClient({ db: ':memory:', schema: schemaText(spec) + (FRAMES ? MARK : ''), now: () => new Date(BASE + clock.t * 1000) })
  const app = J.createApp({
    db, logLevel: 'silent', config: { port: 0, hostname: '127.0.0.1' },
    auth: { verifySession: async (token: string) => principalOf(token) },
  })
  const set = settingsOf(spec)
  const said: Record<string, (m: string) => object> = {
    channel:  m => ({ channel: m }),
    function: m => ({ channel: () => app.channel(m) }),
    hook:     m => ({ hooks: { after: { all: [J.announce(() => app.channel(m))] } } }),
  }
  for (const m of MODELS) app.services.register(J.createService({ name: m, model: NAMES[m], ...said[FRAMES ? set.announce : 'channel'](m), allowBulk: set.allowBulk, bulkMax: set.bulkMax, paginate: set.page }))
  let socks: Awaited<ReturnType<typeof openSockets>> | null = null
  if (FRAMES) {
    const names = [...MODELS, MARK_SERVICE]
    app.services.register(J.createService({ name: MARK_SERVICE, model: 'Mark', channel: MARK_SERVICE }))
    app.configure(J.channels(joinAs(names)))
    await app.start()
    socks = await openSockets({ app, db, port: app.http.port, listeners: LISTENERS, tokenOf })
  } else {
    await app._startForTest()
    app.http.router.build()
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

  return {
    async exec(op: any, i: number, model: any) {
      if (!socks) return answer(op, i, model)
      socks.clear()
      const act: any = await answer(op, i, model)
      await socks.settle()
      act.heard = socks.heard()
      return act
    },
    grade(op: any, exp: any, act: any) {
      const bad = act.home ? compareOutcome(op, exp.out, act.home) : grade(op, exp.out, act.res, act.facts, KNOWN) ?? related(op, exp, act)
      if (bad || !FRAMES) return bad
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
  const lines = ['// schema', schemaText(spec), '', `// services: allowBulk ${set.allowBulk}, bulkMax ${set.bulkMax}, paginate ${JSON.stringify(set.page)}${FRAMES ? `, announced by ${ANNOUNCED[set.announce]}` : ''}`,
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
  if (!FRAMES || p.skip) return p
  const owed = owedFrames({ model, op, exp: p, listeners: LISTENERS, path: home(op, model.spec) ? 'tap' : 'service', announce: settingsOf(model.spec).announce, off, known: KNOWN })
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
  replay: `bun differential/run.ts${FRAMES ? ' --through frames' : ''}`,
  told: 'http',
  opens: 'createApp',
  shape: { assignedKeys: true, predict, dress, hiddenInPolicy: true },
  predict,
  async load() {
    const gone = unresolved()
    if (gone.length) throw new Error(`the translation rests on what is not there — ${gone.join(' · ')}`)
    J = await import(path.join(pkg, 'index.ts'))
    ;({ createClient } = await import(path.join(here, '../../litestone/src/index.js')))
  },
  open,
  // Through frames a rule has decided when a socket is owed something else without it,
  // whichever road the write took.
  ...(FRAMES
    ? { sig: (_op: any, p: any) => stable([p.frames ?? null, p.regrades]), planned: frameCells }
    : { counts: (op: any, spec: unknown) => !home(op, spec) && !refusedAsRead(op, settingsOf(spec).page), plans: (row: string) => routedRow(row) }),
  caseText,
  excuses,
})
