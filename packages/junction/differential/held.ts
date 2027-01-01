// The held-list layer of the differential run: one Junction client per
// principal, each holding the list a `findMany` of the case asked for, and what
// the documents say that list holds after every later write.
//
// A list is held from the find that asked for it until the same principal asks
// the same model again, and two principals hold four from the first operation.
// It is read after the marker has reached its client and every reload the
// client started has been answered; nothing is waited for by time.
//
// What a list is owed rests on the frames its principal is owed (`owed.ts`),
// never on what the client did with them.

import { matchesQuery } from '@frontierjs/toolbelt/match'
import { Model, matchWhere } from '../../litestone/differential/model.mjs'
import { stable } from '../../litestone/differential/harness.mjs'
import { PEOPLE } from '../../litestone/differential/gen.mjs'
import { MARK_SERVICE } from './frames.ts'
import { writesUnseen } from './owed.ts'
import type { Frame } from './frames.ts'
import type { Settings } from './translate.ts'

type Row = { says: string; source: string[]; grade: 'spec' | 'docs' | 'test' | 'observed' }

export const HELD_ROWS: Record<string, Row> = {
  heldLeaves:  { grade: 'docs', says: 'a list holds what its last load asked for: a pushed row its filter refuses is taken out, and one it admits is put in',
                 source: ['.claude/skills/ui-hazards/references/tethers-and-records.md'] },
  heldPlaced:  { grade: 'docs', says: 'a pushed row is placed by `orderBy`, and the first page trims what falls past `limit`, which is the limit the server answered with',
                 source: ['packages/junction/docs/internals.md', '.claude/skills/ui-hazards/references/tethers-and-records.md'] },
  heldRefused: { grade: 'docs', says: 'past the first page a new row is refused and counted on `stale`; with a limit and no order it is counted at the page size, and a page not yet full appends',
                 source: ['packages/junction/docs/internals.md', '.claude/skills/ui-hazards/references/tethers-and-records.md'] },
  heldGap:     { grade: 'docs', says: 'a gap a removal leaves counts on `stale`, which `load()` clears',
                 source: ['.claude/skills/ui-hazards/references/tethers-and-records.md'] },
  heldChanged: { grade: 'docs', says: '`changed` names no row, and a list answers it and a row its matcher cannot judge by asking again, never by a `stale` count',
                 source: ['.claude/skills/ui-hazards/references/tethers-and-records.md'] },
  heldTotal:   { grade: 'docs', says: 'a list\'s `total` is how many rows its query matches: what a load answered, and never fewer while pushes keep it in step',
                 source: ['packages/sierra/README.md', 'packages/junction/test/client-views-keep-the-newest.test.ts'] },
  heldFrames:  { grade: 'docs', says: 'a list hears of a write only through a frame, so a row that moved with no frame owed leaves it behind',
                 source: ['packages/junction/docs/guide/transport/live-updates.md'] },
}

// Each is an open disagreement between Junction and its documents, as in `translate.ts`.
export const HELD_EXCUSES: { id: string; says: string }[] = [
  { id: 'FJS-5195', says: 'a pushed row its reader may see is taken by a list whose find leaves it out, soft-deleted or a template' },
  { id: 'FJS-5196', says: 'an ordered first page holding its query\'s last row grows by each row placed, past its limit' },
]

// ─── which finds are held ────────────────────────────────────────────────────

// `blind` is a list whose matcher judges no row, as one whose filter names a column a push does not carry.
export type Held = { key: string; who: number; m: string; blind?: boolean; a: { where: any; orderBy?: Record<string, 'asc' | 'desc'>; limit?: number; offset?: number } }

const LIFECYCLE = ['withDeleted', 'onlyDeleted', 'withTemplates', 'onlyTemplates']
const COMBINATOR: Record<string, string> = { OR: '$or', AND: '$and', NOT: '$not' }

const whoOf = (as: unknown) => PEOPLE.findIndex((p: unknown) => stable(p) === stable(as))

/**
 * The list `op` leaves its principal holding, or null where it leaves none: a
 * find by the system, one that steps outside the lifecycle (no frame says a row
 * was deleted to a list that shows deleted rows), or one refused as it is read.
 * One find in four is held with no order, which is the list nothing can place a
 * row in.
 */
export function heldBy(op: any, i: number, page: Settings['page']): Held | null {
  if (op.v !== 'findMany' || op.as === 'sys' || op.wire?.bad) return null
  const a = op.a ?? {}
  if (LIFECYCLE.some(f => a[f]) || a.limit > page.max) return null
  const who = whoOf(op.as)
  if (who < 0) return null
  return { key: `${who}:${op.m}`, who, m: op.m, a: { where: a.where ?? {}, ...(i % 4 ? { orderBy: a.orderBy } : {}), ...(a.limit != null ? { limit: a.limit } : {}), ...(a.offset != null ? { offset: a.offset } : {}) } }
}

/**
 * The five lists two of the case's principals hold before its first operation,
 * one of each window: an order a patch can move a row in, a filter and a limit,
 * a second list over a service the principal already holds one of, a limit with
 * no order, and a page past the first.
 */
export function opening(spec: any, set: Settings) {
  const [a, b] = set.holders
  const list  = (who: number, m: string, asks: Held['a']): Held => ({ key: `${who}:${m}`, who, m, a: asks })
  const empty = new Model(spec).tables
  return [
    list(a, 'box', { where: {}, orderBy: { n: 'desc', id: 'asc' } }),
    { ...list(a, 'box', { where: { status: 'draft' }, orderBy: { id: 'desc' }, limit: 2 }), key: `${a}:box:2` },
    { ...list(a, 'doc', { where: { status: ['live', 'locked'] }, orderBy: { id: 'desc' }, limit: Math.min(3, set.page.max) }), blind: a % 2 === 0 },
    list(b, 'box', { where: { n: { gte: 2 } }, limit: 2 }),
    list(b, 'doc', { where: {}, orderBy: { n: 'asc', id: 'asc' }, limit: 2, offset: 1 }),
  ].map(held => ({ held, load: loadOf(matched(spec, empty, held, 0, null)) }))
}

function wireWhere(where: any): any {
  if (Array.isArray(where)) return where.map(wireWhere)
  if (!where || typeof where !== 'object') return where
  return Object.fromEntries(Object.entries(where).map(([k, v]) => [COMBINATOR[k] ?? k, COMBINATOR[k] ? wireWhere(v) : v]))
}

// ─── what a list is owed ─────────────────────────────────────────────────────

export type OwedList = {
  key: string; as: unknown; m: string; query: string
  /** The rows in order, or null where the documents do not say. */
  rows: any[] | null
  /** Every row the query matches for its reader, where the list has no order. */
  all: any[] | null
  limit: number
  offset: number
  /** Whether the documents let the list say it is behind after this operation. */
  mayLag: boolean
  /** Whether the list is asked again once it is read: it is behind by the documents' own account. */
  again: boolean
  /** Whether the list was loaded by this operation, so its total is the answer's. */
  fresh?: boolean
  why?: string
  /** Rows an open disagreement lets the list hold in place of `rows`. */
  also?: any[] | null
}

const plain = (v: unknown) => JSON.parse(JSON.stringify(v ?? null))
const byId  = (a: any, b: any) => a.id - b.id

// Every row the list's query matches for its reader, by id, or why that is not said.
function matched(spec: any, tables: any, held: Held, i: number, off: string | null) {
  const model = Object.assign(new Model(spec), { tables })
  const p = model.predict({ m: held.m, v: 'findMany', as: PEOPLE[held.who], a: { where: held.a.where, orderBy: { id: 'asc' } } }, i, off)
  if (p.skip) return { why: p.skip as string, hits: [] }
  if (p.out.errs) return { errs: p.out.errs, hits: p.hits }
  return { rows: plain(p.out.ok).sort(byId) as any[], hits: p.hits }
}

// Rows in the order a list asked for, each column in turn.
const inOrder = (rows: any[], orderBy: Record<string, 'asc' | 'desc'>) => [...rows].sort((x, y) => {
  for (const [col, dir] of Object.entries(orderBy)) {
    if (x[col] !== y[col]) return (x[col] < y[col] ? -1 : 1) * (dir === 'desc' ? -1 : 1)
  }
  return 0
})

const sameRows = (a: any[], b: any[]) => {
  const was = new Map(a.map(r => [r.id, stable(r)]))
  const now = new Map(b.map(r => [r.id, stable(r)]))
  return [...new Set([...was.keys(), ...now.keys()])].filter(id => was.get(id) !== now.get(id))
}

// The stored rows an operation left other than it found them.
const written = (before: any[], after: any[]) => {
  const was = new Map(before.map(r => [r.id, stable(r)]))
  return after.filter(r => was.get(r.id) !== stable(r))
}

/**
 * What each held list holds once `after` is the tables, given the frames its
 * principal is owed for the operation.
 *
 * A list told `changed` asks again, so it holds its query's answer. A list told
 * of each row that moved holds the answer too: on its first page with an order
 * the first `limit` rows, with no order rows of its query, all of them where
 * they fit the page. A row that moved for its reader with no frame owed leaves
 * the list behind and nothing to say so, which the documents concede: such a
 * list is not compared, and is asked again before the next operation.
 *
 * It may say it is behind where the documents say a browser cannot know: past
 * the first page, at its page size with no order to place a row by, and where a
 * row left a page that had rows behind it.
 */
export function owedLists(o: { spec: any; op: any; events: string[]; before: any; after: any; frames: Frame[][] | null; regrades: Record<string, (boolean | null)[]>; lists: Map<string, Held>; fresh: string | null; page: Settings['page']; i: number; off: string | null; known: boolean }) {
  const hits: unknown[] = []
  const out: OwedList[] = []
  for (const held of o.lists.values()) {
    const limit  = held.a.limit ?? o.page.default
    const offset = held.a.offset ?? 0
    const base   = { key: held.key, as: PEOPLE[held.who], m: held.m, query: stable(held.a), limit, offset }
    const unsaid = (why: string) => out.push({ ...base, rows: null, all: null, mayLag: true, again: true, why })
    const now    = matched(o.spec, o.after, held, o.i, o.off)
    hits.push(...now.hits)
    if (!now.rows) { unsaid(now.why ?? 'the find is refused'); continue }
    const ordered = held.a.orderBy ? inOrder(now.rows, held.a.orderBy) : now.rows
    const answer  = { ...base, all: now.rows, rows: held.a.orderBy ? ordered.slice(offset, offset + limit) : null }
    if (held.key === o.fresh) { out.push({ ...answer, mayLag: false, again: false, fresh: true }); continue }

    const was = matched(o.spec, o.before, held, o.i, o.off)
    if (!was.rows) { unsaid(was.why ?? 'the find was refused'); continue }
    const said    = o.frames && !writesUnseen(o.op, o.events, held.m)
    const told    = said ? o.frames![held.who].filter(f => f.event.startsWith(`${held.m} `)) : null
    // Null is a regrade the documents do not say, which `??` would read as none owed.
    const regrade = held.m in o.regrades ? o.regrades[held.m][held.who] : false
    const named   = (told ?? []).filter(f => !f.event.endsWith(' changed'))
    const placed  = named.filter(f => !f.event.endsWith(' removed')).map(f => f.data as any)
    const moved   = sameRows(was.rows, now.rows)
    // A single-row update regrades when it moved a column the verdict reads, and a row that moved for the reader says it did.
    const reread  = regrade === true || (regrade === null && told !== null && o.op.v === 'update' && o.op.m !== held.m && moved.length > 0)
    // A row the matcher cannot judge is answered as `changed` is.
    const asks    = reread || !!told?.some(f => f.event.endsWith(' changed')) || (!!held.blind && placed.length > 0)
    const kept    = new Set(now.rows.map(r => r.id))
    const wasIds  = new Set(was.rows.map(r => r.id))
    // A gap needs a row to leave a full page: a list cannot tell a removed row it never held from one
    // of its query's, so its count of rows behind may run high until it next asks. With no order, a
    // row told of past the page size is counted.
    const stays   = placed.filter(row => kept.has(row.id))
    const filled  = was.rows.length + stays.filter(row => !wasIds.has(row.id)).length
    const leaves  = named.some(f => wasIds.has((f.data as any)?.id) && !kept.has((f.data as any)?.id))
    const gap     = leaves && filled >= limit
    const counted = !held.a.orderBy && stays.length > 0 && filled > limit
    // A row whose sort key a patch moved may land on the page's edge, where only the server knows what belongs.
    const sortKey = (rows: any[], id: unknown) => stable(Object.keys(held.a.orderBy ?? {}).map(k => rows.find(r => r.id === id)?.[k]))
    const resorts = stays.some(row => wasIds.has(row.id) && sortKey(was.rows!, row.id) !== sortKey(now.rows!, row.id))
    const mayLag  = offset > 0 ? named.length > 0 : gap || counted || resorts
    // FJS-5196
    const grows   = o.known && !!held.a.orderBy && offset === 0 && was.rows.length <= limit && now.rows.length > limit
    const owed    = { ...answer, mayLag, again: grows, also: grows ? ordered : null }
    if (asks) { out.push(owed); continue }
    // FJS-5195: a written row the find leaves out and the filter admits, as far as a frame may carry it.
    const stray = (rows: any[]) => o.known && rows.some(row => !kept.has(row.id) && matchWhere(row, held.a.where))
    if (told === null || regrade === null) {
      if (moved.length) unsaid('what its principal is told is not said')
      else if (stray(written(o.before[held.m], o.after[held.m]))) unsaid('FJS-5195')
      else out.push({ ...owed, mayLag: true })
      continue
    }
    const ids = new Set(named.map(f => (f.data as any)?.id))
    if (moved.some(id => !ids.has(id))) { unsaid('a row moved for its reader and no frame is owed'); continue }
    if (stray(placed)) { unsaid('FJS-5195'); continue }
    out.push(owed)
  }
  return { lists: out, hits }
}

/**
 * What the lists are owed where two operations are read as one, the first not
 * waited for. A list the first left behind is asked again as the second starts,
 * and what it then holds of the first's frames is not said.
 */
export function carried(first: OwedList[], second: OwedList[]): OwedList[] {
  const was = new Map(first.map(l => [l.key, l]))
  return second.map(l => {
    const before = was.get(l.key)
    if (!before || l.fresh) return l
    const unsaid = (why: string) => ({ ...l, rows: null, all: null, also: null, mayLag: true, again: true, why })
    if (before.all == null || before.again) return unsaid('an operation not waited for left it behind')
    return { ...l, mayLag: l.mayLag || before.mayLag }
  })
}

// ─── which lists are held when ───────────────────────────────────────────────

type Plan  = { i: number; fresh: Held | null; load: 'answered' | 'refused' | 'unsaid' | null; again: string[] }
type State = { lists: Map<string, Held>; plan: Plan | null }

const STATE = new WeakMap<object, State>()

function loadOf(asked: { rows?: unknown; errs?: unknown }): Plan['load'] {
  if (asked.rows) return 'answered'
  return asked.errs ? 'refused' : 'unsaid'
}

const take = (lists: Map<string, Held>, plan: Plan) => {
  if (!plan.fresh) return
  if (plan.load === 'answered') lists.set(plan.fresh.key, plan.fresh)
  else lists.delete(plan.fresh.key)
}

/**
 * The lists held once operation `i` has run, and the load it makes. The model
 * predicts a case in order and once more per rule switched off, so the lists of
 * the operations before `i` are kept beside the model and move when a later
 * operation is first asked about. A load the documents do not answer for holds
 * nothing, and lets go of the list it would have replaced.
 */
export function heldAt(model: any, op: any, i: number, set: Settings): { lists: Map<string, Held>; plan: Plan } {
  const page  = set.page
  const first = () => new Map(opening(model.spec, set).filter(o => o.load === 'answered').map(o => [o.held.key, o.held]))
  const state = STATE.get(model) ?? { lists: first(), plan: null }
  STATE.set(model, state)
  if (state.plan && state.plan.i < i) { take(state.lists, state.plan); state.plan = null }
  if (!state.plan) {
    const fresh = heldBy(op, i, page)
    state.plan  = { i, fresh, load: fresh && loadOf(matched(model.spec, model.tables, fresh, i, null)), again: [] }
  }
  const lists = new Map(state.lists)
  take(lists, state.plan)
  return { lists, plan: state.plan }
}

/** The load operation `i` makes, as `heldAt` last planned it. */
export const planAt = (model: any, i: number): Plan | null => {
  const plan = STATE.get(model)?.plan
  return plan?.i === i ? plan : null
}

// ─── the clients ─────────────────────────────────────────────────────────────

const FIELDS: Record<string, { type: string }> = {
  id: { type: 'integer' }, boxId: { type: 'integer' }, org: { type: 'integer' }, owner: { type: 'integer' }, n: { type: 'integer' },
  ver: { type: 'integer' }, madeBy: { type: 'integer' }, editBy: { type: 'integer' },
  title: { type: 'string' }, code: { type: 'string' }, status: { type: 'string' }, secret: { type: 'string' }, note: { type: 'string' },
  isTemplate: { type: 'boolean' },
}

const turn   = () => new Promise<void>(resolve => setImmediate(resolve))
const timer0 = () => new Promise<void>(resolve => setTimeout(resolve, 0))

// `raced` is a list asked again as the operation started, whose answer and frames crossed.
export type Seen = { rows: any[]; stale: number; total: number | null; raced: boolean; heard: string[] }

/** The clients, one per principal as it first asks, and the lists they hold. */
export function openLists(o: { port: number; createJunctionClient: (opts: object) => any; tokenOf: (as: unknown) => string }) {
  type Seat = { client: any; mark: number; pending: Set<Promise<unknown>>; watched: Set<string>; heard: string[]; woke: boolean }
  const seats = new Map<number, Seat>()
  const lists = new Map<string, { held: Held; resource: any }>()
  const raced = new Set<string>()

  async function seatOf(who: number): Promise<Seat> {
    const had = seats.get(who)
    if (had) return had
    const as     = PEOPLE[who]
    const client = o.createJunctionClient({ url: `http://127.0.0.1:${o.port}`, ...(as == null ? {} : { token: o.tokenOf(as) }) })
    const seat: Seat = { client, mark: 0, pending: new Set(), watched: new Set(), heard: [], woke: false }
    let connected = false
    client.on('connect', () => { connected = true })
    client.on('event', (name: string, data: any) => {
      if (name === `${MARK_SERVICE} updated`) seat.mark = Math.max(seat.mark, data?.n ?? 0)
      else { seat.heard.push(`${name} ${stable(data)}`); seat.woke = true }
    })
    client.connect()
    for (let i = 0; i < 20000 && !connected; i++) await turn()
    if (!connected) throw new Error(`a client of ${JSON.stringify(as)} did not connect`)
    seats.set(who, seat)
    return seat
  }

  // Every find a list makes, so the barrier can wait for a reload to be answered.
  function watch(seat: Seat, m: string) {
    if (seat.watched.has(m)) return
    seat.watched.add(m)
    const service = seat.client.service(m)
    const find    = service.find.bind(service)
    service.find = (...args: unknown[]) => {
      const asked = find(...args)
      const done  = asked.then(() => {}, () => {})
      seat.pending.add(done)
      done.then(() => seat.pending.delete(done))
      return asked
    }
  }

  const ask = (resource: any, held: Held) => {
    const { where, ...window } = held.a
    return resource.load(wireWhere(where), window)
  }

  return {
    /** The principal's list of the model is let go. */
    drop(key: string) {
      lists.get(key)?.resource.dispose()
      lists.delete(key)
    },

    /** The principal asks: its last list of the model is let go, and this one loaded. False where the load is refused. */
    async hold(held: Held): Promise<boolean> {
      const seat = await seatOf(held.who)
      this.drop(held.key)
      watch(seat, held.m)
      const resource = seat.client.resource(held.m, { match: (record: object, query: object) => held.blind ? null : matchesQuery(FIELDS, record, query) })
      try { await ask(resource, held) }
      catch { resource.dispose(); return false }
      lists.set(held.key, { held, resource })
      return true
    },

    /** Every reload a frame has queued is out, which takes the timer that sends it and the turn that carries it. */
    async flown() {
      await timer0()
      await timer0()
    },

    /** Marker `mark` has reached every client, and no reload is waiting or out. `freed` lets a held answer go once the frames are in. */
    async settle(mark: number, freed: () => void = () => {}) {
      for (let i = 0; i < 20000; i++) {
        if ([...seats.values()].every(s => s.mark >= mark)) break
        await turn()
      }
      if ([...seats.values()].some(s => s.mark < mark)) throw new Error('the marker frame did not reach every client')
      freed()
      // Only a frame starts a reload, so a client told nothing has none to wait for.
      const woke = [...seats.values()].some(s => s.woke || s.pending.size)
      for (const seat of seats.values()) seat.woke = false
      // A reload is queued on a timer of no delay, which fires before one set after it.
      for (let quiet = woke ? 0 : 2; quiet < 2;) {
        await timer0()
        const out = [...seats.values()].flatMap(s => [...s.pending])
        if (out.length) { await Promise.all(out); quiet = 0 } else quiet++
      }
    },

    /** What every list holds. `crossed` says two operations' frames met in flight, as a restarted list's do. */
    read(crossed = false): Map<string, Seen> {
      const out = new Map<string, Seen>()
      for (const [key, { held, resource }] of lists) {
        out.set(key, { rows: plain(resource.tether.get()), stale: resource.stale.get(), total: resource.total(), raced: crossed || raced.has(key), heard: [...seats.get(held.who)!.heard] })
      }
      raced.clear()
      for (const seat of seats.values()) seat.heard.length = 0
      return out
    },

    /** The lists that say they are behind. */
    behind: () => [...lists].filter(([, { resource }]) => resource.stale.get() > 0).map(([key]) => key),

    /** Each of `keys` is asked again, as its screen would on refresh. */
    async refresh(keys: string[]) {
      // A refused reload leaves the list as it was, which the next comparison reads.
      for (const key of keys) if (lists.has(key)) await ask(lists.get(key)!.resource, lists.get(key)!.held).catch(() => {})
    },

    /** Each of `keys` is asked again and not waited for, so the next operation's frames arrive while the answer is out. */
    restart(keys: string[]) {
      for (const key of keys) raced.add(key)
      for (const key of keys) if (lists.has(key)) ask(lists.get(key)!.resource, lists.get(key)!.held).catch(() => {})
    },

    close() {
      for (const { resource } of lists.values()) resource.dispose()
      for (const seat of seats.values()) seat.client.disconnect()
    },
  }
}

// ─── the comparison ──────────────────────────────────────────────────────────

const ids = (rows: any[]) => `[${rows.map(r => r.id).join(',')}]`

// HELD_REPORT=1 prints how many lists were compared and why the rest were not.
const tally: Record<string, number> = {}
const count = (what: string) => { tally[what] = (tally[what] ?? 0) + 1 }
if (process.env.HELD_REPORT) process.on('exit', () => console.error('held lists:', JSON.stringify(tally)))

/** Null, or the first list that holds what its query does not answer. */
export function gradeLists(owed: OwedList[], seen: Map<string, Seen>, loaded: { due: string; ok: boolean } | null) {
  if (loaded && loaded.due !== 'unsaid' && (loaded.due === 'answered') !== loaded.ok) {
    return { kind: 'held', exp: `the list's load is ${loaded.due}`, act: `it was ${loaded.ok ? 'answered' : 'refused'}`, tag: `load ${loaded.due}` }
  }
  for (const list of owed) {
    const got = seen.get(list.key)
    const who = `the ${list.m} list of ${JSON.stringify(list.as)} over ${list.query}`
    const told = got?.heard.length ? `, told ${got.heard.join(' · ')}` : ', told nothing'
    if (!got) return { kind: 'held', exp: `${who} is held`, act: 'no list is held', tag: 'missing' }
    // A list cannot tell a removed row it never held from one of its query's, so its total may run
    // high; it is never low, and a load answers it exactly. A row whose push crossed an answer is
    // taken as counted where it falls past the window, and the list says it is behind.
    const crossed = got.raced && got.heard.some(h => h.startsWith(`${list.m} `) && !/^\S+ (removed|changed) /.test(h))
    const size = list.all?.length ?? 0
    if (list.all && got.total != null && !got.raced && (got.total < size || (list.fresh && got.total !== size))) {
      return { kind: 'held', exp: `${who} counts ${list.fresh ? '' : 'at least '}${size} row(s) in its query`, act: `it counts ${got.total}${told}`, tag: `${list.m}:total ${got.total < size ? 'low' : 'high at load'}` }
    }
    if (got.stale > 0) {
      if (list.mayLag || crossed) { count('said it is behind'); continue }
      return { kind: 'held', exp: `${who} holds ${stable(list.rows ?? list.all)} and says nothing is behind`, act: `it says ${got.stale} change(s) are behind, holding ${stable(got.rows)}${told}`, tag: `${list.m}:lag unowed` }
    }
    if (list.all == null) { count(`not compared: ${list.why}`); continue }
    count(got.heard.length ? 'compared after a frame' : 'compared, told nothing')
    if (list.rows) {
      if (stable(got.rows) === stable(list.rows) || (list.also && stable(got.rows) === stable(list.also))) continue
      return { kind: 'held', exp: `${who} holds ${stable(list.rows)}`, act: `it holds ${stable(got.rows)}${told}`, tag: `${list.m}:${ids(list.rows)}>${ids(got.rows)}` }
    }
    const rows = [...got.rows].sort(byId)
    const all  = new Map(list.all.map(r => [r.id, stable(r)]))
    const fits = rows.every(r => all.get(r.id) === stable(r)) && new Set(rows.map(r => r.id)).size === rows.length
    const held = Math.max(0, Math.min(list.all.length - list.offset, list.limit))
    if (fits && rows.length === held) continue
    return { kind: 'held', exp: `${who} holds ${held} of ${stable(list.all)}`, act: `it holds ${stable(rows)}${told}`, tag: `${list.m}:unordered ${ids(list.all)}>${ids(rows)}` }
  }
  return null
}
