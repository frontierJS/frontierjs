// The translation: an operation of the differential run as the request Junction
// takes, and the model's answer as the status, kind and body Junction owes.
//
// Pure. It holds only what JUNCTION adds on the way from a caller to the Data
// realm, one row of ROWS per sentence, each naming where the sentence is
// written. A Data rule appearing here is the signal to stop and move it to
// litestone's `differential/model.mjs` (`IDEAS/differential-above-data.md` § Risks).

import { encodeQueryString } from '../../toolbelt/src/query/query.js'
import { levelOf } from '../../litestone/differential/model.mjs'

// ─── the sentences ───────────────────────────────────────────────────────────
//
// `source` is a rule of `spec/` by its id, a ruling, or a file in the tree; the
// run refuses to start on one that does not resolve. `grade` says how far the
// sentence can be trusted: `spec` and `docs` are written down, `test` rests on
// an assertion alone, and `observed` is Junction's own answer with no document
// behind it, which a planted defect there is graded against.

export const ROWS: Record<string, { says: string; source: string[]; grade: 'spec' | 'docs' | 'test' | 'observed' }> = {
  window:        { grade: 'spec', says: 'a list read with no limit answers the service\'s declared default page',
                   source: ['directives.window.declared'] },
  list:          { grade: 'spec', says: 'a list read answers its envelope: the rows, the count of every row the filter matches, the window asked, and whether a row lies past it',
                   source: ['envelope.receive.default', 'envelope.member.window', 'envelope.window.total', 'envelope.window.limit', 'envelope.window.offset', 'envelope.window.hasMore'] },
  countAlone:    { grade: 'spec', says: 'a limit of 0 asks for the count alone: no rows, the limit it asked, and the count',
                   source: ['directives.window.countAlone', 'envelope.window.limit'] },
  countSkipped:  { grade: 'spec', says: '$total=false skips the count, total is null and hasMore still answers',
                   source: ['directives.window.totalFalse', 'envelope.window.countSkipped'] },
  wholeCount:    { grade: 'spec', says: 'a negative or fractional count is refused, 400',
                   source: ['directives.window.wholeCount', 'directives.refusal.body'] },
  maximum:       { grade: 'spec', says: 'a stated count above the service\'s maximum page is refused over a wire, with the value asked and the maximum beside the list',
                   source: ['directives.window.maximum', 'directives.refusal.beside', 'errors.list.beside'] },
  offsetPage:    { grade: 'spec', says: 'a page reached by an offset carries no cursor',
                   source: ['envelope.window.endCursor'] },
  first:         { grade: 'spec', says: '$first answers the first row a list read matches as a single, and no row is a refusal',
                   source: ['envelope.receive.first', 'envelope.receive.absent'] },
  single:        { grade: 'spec', says: 'a read or write of one answers the record, out of its envelope',
                   source: ['envelope.kind.one', 'envelope.receive.default'] },
  created:       { grade: 'spec', says: 'a create answers 201',
                   source: ['spec/envelope/vectors.json'] },
  absent:        { grade: 'spec', says: 'an absent record is refused as not found, never a single holding null',
                   source: ['envelope.receive.absent', 'errors.kind.ownAnswer'] },
  wroteMany:     { grade: 'spec', says: 'a write that answered rows answers a list of them, and total is the count written',
                   source: ['envelope.kind.wroteMany', 'envelope.many.total'] },
  refusedRow:    { grade: 'spec', says: 'each row a write of many could not write is one { data, error } pair, and none written is a 422 carrying the pairs',
                   source: ['envelope.many.refusedRow', 'envelope.many.noneWritten', 'errors.many.refusedRow', 'errors.many.noneWritten'] },
  bulkPerRow:    { grade: 'docs', says: 'a filtered patch or remove touches only the rows the caller can read, and writes each as it would by id, against the version selected with it',
                   source: ['packages/junction/docs/guide/writes/bulk.md'] },
  bulkRefused:   { grade: 'docs', says: 'a patch or remove with no id is refused unless the service sets allowBulk, and refused with no filter; which status is not said',
                   source: ['packages/junction/docs/guide/writes/bulk.md'] },
  bulkNarrowed:  { grade: 'docs', says: 'a $ parameter that names fewer rows is a 400 before anything is written',
                   source: ['FJS-D2615', 'packages/junction/docs/guide/writes/bulk.md'] },
  bulkBounds:    { grade: 'docs', says: 'more rows than bulkMax in one filtered write or one array create is a 400 before the first write, and so is a filtered patch carrying a @version',
                   source: ['packages/junction/docs/guide/writes/bulk.md', 'packages/junction/README.md'] },
  gateFirst:     { grade: 'docs', says: 'a caller with no principal is refused before the method runs; a caller below a gate level is refused by litestone, a row at a time',
                   source: ['FJS-D2632', 'packages/junction/docs/guide/writes/bulk.md'] },
  oneCommit:     { grade: 'docs', says: 'an array create is one transaction with a savepoint a row, so what a commit grades refuses the whole of it',
                   source: ['packages/junction/docs/guide/writes/bulk.md', 'packages/litestone/docs/schema.md'] },
  filters:       { grade: 'spec', says: 'a name with no $ is a filter, a repeated one a list, and $or, $and and $not are filters written with a $',
                   source: ['directives.bag.filter', 'directives.bag.repeated', 'directives.bag.combinator'] },
  directives:    { grade: 'spec', says: '$limit, $offset, $orderBy and $populate are the rows a host declares',
                   source: ['directives.row.limit', 'directives.row.offset', 'directives.row.orderBy', 'directives.row.populate'] },
  lifecycle:     { grade: 'docs', says: 'every read carries $withDeleted, and the four lifecycle flags are registered rows',
                   source: ['directives.row.registered', '.claude/skills/api-hazards/references/routes-query-and-headers.md'] },
  errorClass:    { grade: 'docs', says: 'each litestone error class becomes the status and kind its row states',
                   source: ['packages/junction/errors.snapshot.md', 'errors.kind.named'] },
  stranger:      { grade: 'docs', says: 'a gate refusing a caller with no principal answers 401',
                   source: ['FJS-D2632', 'packages/junction/test/gate-on-a-view-and-a-plural.test.ts'] },
  strangerElse:  { grade: 'observed', says: 'a stranger refused by anything other than a gate level (a row rule, a system-only model) answers 403',
                   source: [] },
  missOrRefused: { grade: 'docs', says: 'a write by id that matches no row is 403 when the caller can read the row and 404 when they cannot (FJS-1750)',
                   source: ['.claude/skills/api-hazards/references/ctx-and-the-call.md'] },
  assignedKey:   { grade: 'docs', says: 'an id named in a create is not the caller\'s to choose, so a create sends none and the row takes the next key (FJS-889)',
                   source: ['.claude/skills/api-hazards/references/ctx-and-the-call.md'] },
  guardedKey:    { grade: 'docs', says: 'a @guarded key in a body is refused by name, 400, like an unknown one (FJS-1970)',
                   source: ['.claude/skills/api-hazards/references/ctx-and-the-call.md', 'packages/junction/test/unknown-keys.test.ts'] },
  restoreById:   { grade: 'test', says: 'a restore by id answers the row, or 404 when nothing was restored',
                   source: ['packages/junction/test/real-litestone-client.test.ts'] },
  populateWrite: { grade: 'docs', says: 'a write takes $populate and answers the relation as the caller reads it, like a list read does; the frames of that write carry the row alone',
                   source: ['packages/junction/AGENTS.md', 'directives.row.populate'] },
  aggregate:     { grade: 'test', says: 'aggregate answers one row as a single, and `by` makes it a list, one row per group',
                   source: ['FJS-D226', 'packages/junction/test/aggregate-verb.test.ts'] },
}

// ─── what is left out, by the row that closes it ─────────────────────────────
//
// Each is an open disagreement between Junction and its documents. `direct`
// runs the operation on the client instead of sending it; `also` accepts the
// answer Junction gives today beside the one it owes.

export const EXCUSES: { id: string; says: string }[] = [
  { id: 'FJS-5135', says: 'a patch by id carrying $onlyDeleted writes a live row and misses a deleted one; run on the client' },
  { id: 'FJS-5137', says: 'aggregate refuses the four lifecycle flags (FJS-D2631 ruled, unbuilt); run on the client' },
  { id: 'FJS-5136', says: 'an anonymous restore answers 403 where the read level is open; either is taken' },
  { id: 'FJS-5138', says: 'a gated model named in $populate answers a stranger 403 (FJS-D2632 ruled, unbuilt); either is taken' },
  { id: 'FJS-5146', says: 'a restore by filter answers its list with no total; the count is not graded' },
  { id: 'FJS-5148', says: 'an array create that writes no row answers each refused row a 500 on a model with a protected column; the pairs are not graded there' },
  { id: 'FJS-5149', says: 'allowBulk off refuses an array create and a restore by filter, which the documents do not say; run on the client' },
  { id: 'FJS-5151', says: 'an array create above bulkMax is carried out when validation refuses enough of its rows first; run on the client where a row names a @guarded key' },
  { id: 'FJS-5150', says: 'a refused row comes back with defaults filled in and a @version or protected key gone; the keys both hold are compared' },
]

// ─── which operations have a route ───────────────────────────────────────────

export const BULK   = ['createMany', 'updateMany', 'removeMany']
export const ROUTED = ['findMany', 'findManyAndCount', 'findFirst', 'count', 'findUnique', 'aggregate', 'groupBy', 'create', 'update', 'remove', 'restore', ...BULK]

const LIFECYCLE = ['withDeleted', 'onlyDeleted', 'withTemplates', 'onlyTemplates']
const BY_ID     = ['findUnique', 'update', 'remove']
const FILTERED  = ['updateMany', 'removeMany']
const UNSAID    = ['withDeleted', 'withTemplates', 'onlyTemplates']
const LIMITED   = ['findMany', 'findManyAndCount']

const plainId = (a: any) => a?.where && Object.keys(a.where).length === 1 && typeof a.where.id === 'number'
const nests   = (data: any) => data != null && !Array.isArray(data) && Object.values(data).some(v => v !== null && typeof v === 'object')

/** Why `op` is run on the client and not sent, or null when it travels. */
export function staysHome(op: any, known: boolean, set: Pick<Settings, 'allowBulk' | 'bulkMax'> = { allowBulk: true, bulkMax: 1000 }): string | null {
  if (op.v === 'tx')    return 'a transaction has no request'
  if (op.as === 'sys')  return 'asSystem() is no caller'
  if (!ROUTED.includes(op.v)) return `${op.v} has no route`
  const a = op.a ?? {}
  if (BY_ID.includes(op.v) && !plainId(a)) return 'a route by id takes the id alone'
  if ([].concat(a.data ?? []).some(nests)) return 'a nested write has no request form'
  if (FILTERED.includes(op.v) && UNSAID.some(f => a[f])) return 'what a lifecycle flag other than $onlyDeleted does to a filtered write is not said'
  if (!known) return null
  if (!set.allowBulk && (op.v === 'createMany' || (op.v === 'restore' && !plainId(a)))) return 'FJS-5149'
  if (op.v === 'createMany' && a.data.length > set.bulkMax && a.data.some((row: any) => 'secret' in row)) return 'FJS-5151'
  if (op.v === 'update' && a.onlyDeleted) return 'FJS-5135'
  if ((op.v === 'aggregate' || op.v === 'groupBy') && LIFECYCLE.some(f => a[f])) return 'FJS-5137'
  return null
}

// ─── what only the wire can ask ──────────────────────────────────────────────
//
// `op.wire` holds what a request can say and the statement cannot. The model is
// asked the operation without it, and the answer owed is worked out from both.
// Only an operation that travels is dressed, so nothing here reaches the client.

type Rng = { chance(p: number): boolean; pick<T>(list: T[]): T }

const RELATED: Record<string, { name: string; model: string }> = { doc: { name: 'box', model: 'box' }, box: { name: 'docs', model: 'doc' } }
const BAD_COUNTS = [{ limit: -1 }, { offset: -1 }, { limit: 1.5 }]

/** A door's additions to one top-level operation, drawn from the case's own stream. */
export function dress(r: Rng, op: any, spec: any) {
  if (staysHome(op, true, settingsOf(spec))) return
  if (op.v === 'findMany') {
    if (r.chance(0.08)) op.wire = { total: false }
    else if (r.chance(0.05)) op.wire = { bad: r.pick(BAD_COUNTS) }
  }
  // A write asked for a relation too, by a caller the related model's gate lets read.
  if ((op.v === 'create' || op.v === 'update') && r.chance(0.12)) {
    const S = spec[RELATED[op.m].model]
    if ((S.gate || S.rules.length) && (!S.gate || levelOf(op.as) >= S.gate[0])) op.wire = { populate: RELATED[op.m].name }
  }
  if (FILTERED.includes(op.v)) {
    if (r.chance(0.1)) op.wire = { narrow: r.pick([{ limit: 1 }, { offset: 1 }]) }
    else if (op.v === 'updateMany' && spec[op.m].version && r.chance(0.15)) op.wire = { ver: 1 }
  }
}

/** Whether the request is refused as it is read, whatever the tables hold. */
export function refusedAsRead(op: any, page: Settings['page']) {
  return !!op.wire?.bad || (LIMITED.includes(op.v) && op.a?.limit > page.max)
}

// ─── operation to request ────────────────────────────────────────────────────

const COMBINATOR: Record<string, string> = { OR: '$or', AND: '$and', NOT: '$not' }

function wireWhere(where: any): any {
  if (Array.isArray(where)) return where.map(wireWhere)
  if (!where || typeof where !== 'object') return where
  return Object.fromEntries(Object.entries(where).map(([k, v]) => [COMBINATOR[k] ?? k, COMBINATOR[k] ? wireWhere(v) : v]))
}

function lifecycle(a: any) {
  const out: Record<string, boolean> = {}
  for (const f of LIFECYCLE) if (a[f]) out[`$${f}`] = true
  return out
}

function listQuery(a: any) {
  const q: any = { ...wireWhere(a.where ?? {}), ...lifecycle(a) }
  if (a.orderBy)        q.$orderBy  = a.orderBy
  if (a.limit != null)  q.$limit    = a.limit
  if (a.offset != null) q.$offset   = a.offset
  if (a.include)        q.$populate = Object.keys(a.include).join(',')
  return q
}

const counts = (c: any = {}) => ({ ...(c.limit != null ? { $limit: c.limit } : {}), ...(c.offset != null ? { $offset: c.offset } : {}) })

export type Wire = { method: string; path: string; body?: unknown; headers?: Record<string, string> }

const own = (method: string) => ({ 'x-service-method': method })

/** The request `op` is. Throws on a verb `staysHome` should have kept. */
export function requestOf(op: any): Wire {
  const a = op.a ?? {}, base = `/${op.m}`, wire = op.wire ?? {}
  const filter = () => ({ ...wireWhere(a.where ?? {}), ...lifecycle(a), ...counts(wire.narrow) })
  const also   = wire.populate ? { $populate: wire.populate } : {}
  const one    = `${base}/${a.where?.id}${encodeQueryString({ ...lifecycle(a), ...also })}`
  switch (op.v) {
    case 'findMany':
    case 'findManyAndCount': return { method: 'GET', path: base + encodeQueryString({ ...listQuery(a), ...counts(wire.bad), ...(wire.total === false ? { $total: false } : {}) }) }
    case 'findFirst':        return { method: 'GET', path: base + encodeQueryString({ ...listQuery(a), $first: true }) }
    case 'count':            return { method: 'GET', path: base + encodeQueryString({ ...filter(), $limit: 0 }) }
    case 'findUnique':       return { method: 'GET', path: one }
    case 'aggregate':
    case 'groupBy': {
      const { where, withDeleted, onlyDeleted, withTemplates, onlyTemplates, ...body } = a
      return { method: 'POST', path: base + encodeQueryString(filter()), body, headers: own('aggregate') }
    }
    case 'create':
    case 'createMany': return { method: 'POST',   path: base + encodeQueryString(also), body: a.data }
    case 'updateMany': return { method: 'PATCH',  path: base + encodeQueryString(filter()), body: wire.ver == null ? a.data : { ...a.data, ver: wire.ver } }
    case 'removeMany': return { method: 'DELETE', path: base + encodeQueryString(filter()) }
    case 'update':  return { method: 'PATCH',  path: one,  body: a.data }
    case 'remove':  return { method: 'DELETE', path: one }
    case 'restore': return plainId(a)
      ? { method: 'POST', path: `${base}/${a.where.id}`, body: {}, headers: own('restore') }
      : { method: 'POST', path: base + encodeQueryString(filter()), body: {}, headers: own('restore') }
  }
  throw new Error(`the translation has no request for ${op.v}`)
}

/** The read that says whether the caller can see the row a write by id names. */
export function readOf(op: any) {
  const { data, ...args } = op.a ?? {}
  return { m: op.m, v: 'findUnique', as: op.as, a: args }
}

/** The count of every row a list read's filter matches. */
export function countOf(op: any) {
  const { orderBy, limit, offset, include, ...args } = op.a ?? {}
  return { m: op.m, v: 'count', as: op.as, a: args }
}

// ─── a write of many, one row at a time ──────────────────────────────────────
//
// Litestone's createMany, updateMany and removeMany are one statement each, and
// Junction's are a loop of single writes. The prediction is the loop: the same
// model asked once per row, each answer taken before the next is asked.

/**
 * How the case's services are registered, read off the schema so a case
 * replays alike: one in six takes no filtered write, one in five bounds a
 * write of many at two rows, one in three pages at two rows.
 */
export function settingsOf(spec: unknown) {
  let h = 7
  for (const ch of JSON.stringify(spec)) h = (h * 31 + ch.charCodeAt(0)) % 1_000_003
  return {
    allowBulk: h % 6 !== 0,
    bulkMax:   h % 5 === 1 ? 2 : 1000,
    page:      h % 3 === 2 ? { default: 2, max: 2 } : { default: 100, max: 100 },
    // How a service says its writes are announced; read by the frames layer alone.
    announce:  h % 7 === 3 ? 'hook' as const : h % 4 === 1 ? 'function' as const : 'channel' as const,
  }
}
export type Settings = ReturnType<typeof settingsOf>

const SINGLE: Record<string, string> = { createMany: 'create', updateMany: 'update', removeMany: 'remove' }

// A caller below a gate's level is refused by litestone, a row at a time; only
// a caller with no principal is refused before the method runs.
const beforeTheMethod = (op: any) => (e: any) => op.as == null && e.required != null

// What refuses the whole of a filtered write, ahead of its rows. More than one
// may apply and which answers first is not said, so each is taken.
function refusedWhole(op: any, set: Settings, ask: (single: any) => any) {
  const a = op.a ?? {}
  const whole: any[] = []
  if (!set.allowBulk)                     whole.push({ name: 'BulkOff' })
  if (op.wire?.narrow)                    whole.push({ name: 'BulkNarrowed' })
  if (op.wire?.ver != null)               whole.push({ name: 'BulkBounds' })
  if (!Object.keys(a.where ?? {}).length) whole.push({ name: 'BulkUnfiltered' })
  if (a.onlyDeleted)                      whole.push({ name: 'BulkNarrowed' })
  if (a.data && 'secret' in a.data)       whole.push({ name: 'GuardedKey' })
  // A write naming no row meets the gate and the payload's own refusals and nothing else.
  const nobody = { where: { id: 0 }, ...(op.v === 'updateMany' ? { data: a.data } : {}) }
  const select = { where: a.where ?? {}, orderBy: { id: 'asc' } }
  for (const probe of [{ v: SINGLE[op.v], a: nobody }, { v: 'findMany', a: select }]) {
    const p = ask({ m: op.m, as: op.as, ...probe })
    if (p.skip) return { skip: p }
    // The select is one read, so litestone's refusal of it is the whole call's.
    if (p.out.errs) whole.push(...(probe.v === 'findMany' ? p.out.errs : p.out.errs.filter(beforeTheMethod(op))))
    if (probe.v !== 'findMany' || whole.length) continue
    if (p.out.ok.length > set.bulkMax) return { whole: [{ name: 'BulkBounds' }] }
    return { rows: p.out.ok }
  }
  return { whole }
}

/** What the docs say a write of many does: `{ written, refused }`, or the refusal of the whole call. */
export function predictBulk(model: any, op: any, i: number, off: string | null, set: Settings) {
  const a = op.a ?? {}
  const hits: any[] = []
  const ask = (single: any) => {
    const p = model.predict(single, i, off)
    if (!p.skip) hits.push(...p.hits)
    return p
  }
  const whole = (errs: any[]) => ({ out: { errs }, events: [], tables: model.tables, hits })
  let sent: { data: any; a: any }[]
  if (op.v === 'createMany') {
    const gate = model.atGate(op.m, GATE_OF[op.v], op.as, off)
    const first = [...(gate.errs?.filter(beforeTheMethod(op)) ?? []), ...(a.data.length > set.bulkMax ? [{ name: 'BulkBounds' }] : [])]
    if (first.length) return whole(first)
    sent = a.data.map((item: any) => ({ data: item, a: { data: item } }))
  } else {
    const first = refusedWhole(op, set, ask)
    if (first.skip)  return first.skip
    if (first.whole) return whole(first.whole)
    const stored  = (id: number) => model.tables[op.m].find((r: any) => r.id === id)
    const version = (id: number) => model.spec[op.m].version ? { ver: stored(id).ver } : {}
    sent = first.rows.map((row: any) => ({
      data: { id: row.id },
      a:    op.v === 'updateMany' ? { where: { id: row.id }, data: { ...a.data, ...version(row.id) } } : { where: { id: row.id } },
    }))
  }
  const each = model.predictEach(sent.map(row => ({ m: op.m, v: SINGLE[op.v], as: op.as, a: row.a })), i, { off, oneCommit: op.v === 'createMany' })
  if (each.skip) return each
  hits.push(...each.hits)
  if (each.out) return { ...each, hits }
  const written: any[] = [], refused: any[] = []
  each.rows.forEach((row: any, k: number) => {
    if (row.errs)             refused.push({ data: sent[k].data, errs: row.errs })
    else if (row.ok === null) refused.push({ data: sent[k].data, errs: [{ name: 'RowRefused' }] })
    else                      written.push(row.ok)
  })
  return { out: { ok: { written, refused } }, events: each.events, tables: each.tables, hits }
}

// ─── the model's answer to what Junction owes ────────────────────────────────

type Pair   = { data: unknown; any: Answer[] }
type Answer = { status: number | '4xx'; kind?: string; body?: unknown; pairs?: Pair[]; beside?: { value: number; max: number }; some?: { take: number; of: unknown[] }; row: string }

const CLASS: Record<string, [number, string]> = {
  AccessDeniedError:      [403, 'forbidden'],
  ValidationError:        [400, 'invalid_request'],
  VersionRequiredError:   [400, 'invalid_request'],
  VersionConflictError:   [409, 'contended'],
  ForeignKeyError:        [422, 'invalid_request'],
  UniqueConflictError:    [409, 'duplicate'],
  SoftDeletedUniqueError: [409, 'duplicate'],
}

// The translation's own refusals, by the row that states each.
const OWN: Record<string, Answer> = {
  BulkOff:        { status: '4xx', row: 'bulkRefused' },
  BulkUnfiltered: { status: '4xx', row: 'bulkRefused' },
  BulkNarrowed:   { status: 400, kind: 'invalid_request', row: 'bulkNarrowed' },
  RowRefused:     { status: 403, kind: 'forbidden', row: 'missOrRefused' },
  GuardedKey:     { status: 400, kind: 'invalid_request', row: 'guardedKey' },
  BulkBounds:     { status: 400, kind: 'invalid_request', row: 'bulkBounds' },
}

function refusal(err: any, op: any, known: boolean, facts: Facts = {}): Answer[] {
  if (Object.hasOwn(OWN, err.name)) return [OWN[err.name]]
  if (!Object.hasOwn(CLASS, err.name)) throw new Error(`the translation has no status for ${err.name}`)
  const [status, kind] = CLASS[err.name]
  if (err.name !== 'AccessDeniedError') return [{ status, kind, row: 'errorClass' }]
  const out: Answer[] = []
  // The validator names the key ahead of every other refusal; which answers first is not said.
  if (op.a?.data && 'secret' in op.a.data) out.push({ status: 400, kind: 'invalid_request', row: 'guardedKey' })
  if (op.as != null)        return [...out, { status, kind, row: 'errorClass' }]
  if (err.required == null && !facts.gated) return [...out, { status, kind, row: 'strangerElse' }]
  out.push({ status: 401, kind: 'unauthenticated', row: 'stranger' })
  if (known && (op.v === 'restore' || op.a?.include)) out.push({ status, kind, row: op.v === 'restore' ? 'FJS-5136' : 'FJS-5138' })
  return out
}

const byId     = (x: any, y: any) => x.id - y.id
const byStatus = (x: any, y: any) => String(x.status).localeCompare(String(y.status))
const plain    = (v: unknown) => JSON.parse(JSON.stringify(v ?? null))

// The order a relation's rows come in is not said, so both sides are sorted.
const withKids = (row: any) => Array.isArray(row?.docs) ? { ...row, docs: [...row.docs].sort(byId) } : row

function listOf(op: any, found: any[], total: number, page: Settings['page']): Answer {
  const a = op.a ?? {}
  const offset = a.offset ?? 0
  const rows   = a.limit == null ? found.slice(0, page.default) : found
  const body   = {
    kind: 'list', object: op.m, errors: [], data: plain(rows.map(withKids)),
    total: op.wire?.total === false ? null : total, limit: a.limit ?? page.default, offset, hasMore: offset + rows.length < total,
    ...(offset > 0 ? { endCursor: null } : {}),
  }
  return { status: 200, body, row: a.limit == null ? 'window' : 'list' }
}

function manyOf(op: any, ok: any, known: boolean): Answer {
  const single = { m: op.m, v: SINGLE[op.v], as: op.as }
  const sent   = (row: any) => op.v === 'createMany' ? row.data : op.a?.data
  const pairs  = ok.refused.map((row: any) => ({
    data: plain(row.data),
    any:  row.errs.flatMap((e: any) => refusal(e, { ...single, a: { data: sent(row) } }, known)),
  }))
  if (!ok.written.length && pairs.length) return { status: 422, kind: 'invalid_request', pairs, row: 'refusedRow' }
  const body = { kind: 'list', object: op.m, data: plain([...ok.written].sort(byId)), total: ok.written.length }
  return { status: op.v === 'createMany' ? 201 : 200, body, pairs, row: 'wroteMany' }
}

function value(op: any, ok: any, facts: Facts, known: boolean): Answer | Answer[] {
  switch (op.v) {
    case 'createMany':
    case 'updateMany':
    case 'removeMany':       return manyOf(op, ok, known)
    case 'findMany':         return listOf(op, ok, facts.total!, facts.page!)
    case 'findManyAndCount': return listOf(op, ok.rows, ok.total, facts.page!)
    case 'count':            return { status: 200, body: { kind: 'list', object: op.m, errors: [], data: [], total: ok, limit: 0, offset: 0, hasMore: ok > 0 }, row: 'countAlone' }
    case 'findFirst':        return ok === null ? { status: 404, kind: 'not_found', row: 'first' } : { status: 200, body: plain(ok), row: 'first' }
    case 'findUnique':       return ok === null ? { status: 404, kind: 'not_found', row: 'absent' } : { status: 200, body: plain(ok), row: 'single' }
    case 'aggregate':        return { status: 200, body: plain(ok), row: 'aggregate' }
    case 'groupBy': {
      // Which groups a page shorter than the list holds is not said: the count and that each is one of them are graded.
      const groups = plain([...ok].sort(byStatus)), page = facts.page!.default
      if (groups.length > page) return { status: 200, some: { take: page, of: groups }, row: 'aggregate' }
      return { status: 200, body: { kind: 'list', object: op.m, errors: [], data: groups }, row: 'aggregate' }
    }
    case 'create':           return { status: 201, body: plain(ok), row: 'created' }
    case 'update':
    case 'remove':
      if (ok !== null) return { status: 200, body: plain(ok), row: 'single' }
      return [
        ...(facts.canRead !== false ? [{ status: 403, kind: 'forbidden', row: 'missOrRefused' }] : []),
        ...(facts.canRead !== true  ? [{ status: 404, kind: 'not_found', row: 'missOrRefused' }] : []),
      ]
    case 'restore':
      if (!plainId(op.a)) return { status: 200, body: { kind: 'list', object: op.m, errors: [], data: plain([...ok].sort(byId)), ...(known ? {} : { total: ok.length }) }, row: 'wroteMany' }
      return ok.length ? { status: 200, body: plain(ok[0]), row: 'restoreById' } : { status: 404, kind: 'not_found', row: 'restoreById' }
  }
  throw new Error(`the translation has no answer for ${op.v}`)
}

/**
 * What the model must also be asked before `op` can be graded. `canRead` is
 * absent where the docs do not say whether the caller reads the row, and both
 * answers of a missed write are taken. `gated`: the method's gate refuses a
 * caller with no principal, which answers ahead of any other refusal.
 */
export type Facts = { canRead?: boolean; total?: number; gated?: boolean; page?: Settings['page'] }

/** The gate a verb's method passes: 0 read, 1 create, 2 update, 3 delete. */
export const GATE_OF: Record<string, number> = {
  findMany: 0, findManyAndCount: 0, findFirst: 0, count: 0, findUnique: 0, aggregate: 0, groupBy: 0,
  create: 1, createMany: 1, update: 2, updateMany: 2, restore: 2, remove: 3, removeMany: 3,
}

/** Every answer Junction may give `op`, from the model's prediction of it. */
export function owed(op: any, out: any, facts: Facts, known: boolean): Answer[] {
  // A count refused as the request is read; a caller the model refuses may be told that first.
  if (refusedAsRead(op, facts.page!)) {
    const first: Answer = op.wire?.bad
      ? { status: 400, kind: 'invalid_request', row: 'wholeCount' }
      : { status: 400, kind: 'invalid_request', beside: { value: op.a.limit, max: facts.page!.max }, row: 'maximum' }
    return [first, ...(out.errs ?? []).flatMap((e: any) => refusal(e, op, known, facts))]
  }
  if (out.errs) return out.errs.flatMap((e: any) => refusal(e, op, known, facts))
  return [value(op, out.ok, facts, known), ...(out.also ?? []).flatMap((e: any) => refusal(e, op, known, facts))].flat()
}

// ─── the response, read the same way ─────────────────────────────────────────

type Res = { status: number; json: any; text: string }

type SeenPair = { data: unknown; status: unknown; kind: unknown }
type Seen = { status: number; kind?: string; body?: unknown; pairs?: SeenPair[]; beside?: { value: unknown; max: unknown } }

function manySeen(res: Res): Seen {
  const j     = res.json
  const list  = res.status >= 400 ? j?.data?.errors : j?.errors
  // A pair's error is the refusal's body without `instance`; one that carries it fits no owed status.
  const pairs = Array.isArray(list) ? list.map((p: any) => ({ data: p?.data, status: p?.error && 'instance' in p.error ? 'instance' : p?.error?.status, kind: p?.error?.kind })) : undefined
  if (res.status >= 400) return { status: res.status, kind: j?.kind, pairs }
  const { errors, data, ...rest } = j ?? {}
  return { status: res.status, body: { ...rest, data: Array.isArray(data) ? [...data].sort(byId) : data }, pairs }
}

/** The part of a response the owed answer speaks of. */
export function seen(op: any, res: Res): Seen {
  const j = res.json
  if (BULK.includes(op.v)) return manySeen(res)
  if (res.status >= 400) return { status: res.status, kind: j?.kind, beside: { value: j?.value, max: j?.max } }
  switch (op.v) {
    case 'findMany':
    case 'findManyAndCount': {
      const { endCursor, data, ...rest } = j ?? {}
      const edge = rest.offset > 0 ? { endCursor: endCursor === undefined ? 'absent' : endCursor } : {}
      return { status: res.status, body: { ...rest, ...edge, data: Array.isArray(data) ? data.map(withKids) : data } }
    }
    case 'count': {
      const { endCursor, ...rest } = j ?? {}
      return { status: res.status, body: rest }
    }
    // A group list's window is the clamp aggregate-verb.test.ts holds; the run asks for none.
    case 'groupBy': return { status: res.status, body: { kind: j?.kind, object: j?.object, errors: j?.errors, data: Array.isArray(j?.data) ? [...j.data].sort(byStatus) : j?.data } }
    case 'restore': return { status: res.status, body: Array.isArray(j?.data) ? { ...j, data: [...j.data].sort(byId) } : j }
  }
  return { status: res.status, body: j }
}

function stable(v: any): string {
  if (v === undefined) return 'null'
  if (v === null || typeof v !== 'object') return typeof v === 'number' && !Number.isInteger(v) ? v.toFixed(9) : JSON.stringify(v)
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`
  return `{${Object.keys(v).filter(k => v[k] !== undefined).sort().map(k => `${k}:${stable(v[k])}`).join(',')}}`
}

function saidPairs(pairs: any[] | undefined) {
  if (!pairs?.length) return ''
  const each = pairs.map(p => `${stable(p.data)} ${p.any ? [...new Set(p.any.map((w: Answer) => `${w.status} ${w.kind}`))].join('|') : `${p.status} ${p.kind}`}`)
  return ` refusing ${each.join(', ')}`
}

const said = (a: { status: number | string; kind?: string; body?: unknown; pairs?: any[]; beside?: any; some?: any }) =>
  `${a.status}${a.kind ? ` ${a.kind}` : ''}${a.body !== undefined ? ` ${stable(a.body)}` : ''}${a.some ? ` ${a.some.take} of ${stable(a.some.of)}` : ''}${a.beside?.max !== undefined ? ` beside ${stable(a.beside)}` : ''}${saidPairs(a.pairs)}`

const sameStatus = (want: number | '4xx', got: number) => want === '4xx' ? got >= 400 && got < 500 : want === got

// FJS-5150: a refused row comes back with defaults filled in, a protected value redacted and some sent keys gone, so only the keys both hold are compared.
function sharedKeysAgree(sent: any, back: any) {
  if (!back || typeof back !== 'object') return false
  return Object.keys(sent).every(k => !(k in back) || back[k] === '[redacted]' || stable(sent[k]) === stable(back[k]))
}

// Which refused row comes first is not said, so each owed pair is matched to one answered pair, whatever the order.
function samePairs(want: Answer, got: Seen['pairs'], known: boolean) {
  const pairs = want.pairs!
  if (!Array.isArray(got) || got.length !== pairs.length) return false
  // FJS-5148: none written on a model with a protected column answers every pair a 500.
  const lost = (pair: SeenPair) => known && want.status === 422 && pair.status === 500
  const fits = (pair: Pair, back: SeenPair) =>
    (known ? sharedKeysAgree(pair.data, back.data) : stable(pair.data) === stable(back.data))
    && (lost(back) || pair.any.some(a => a.status === back.status && a.kind === back.kind))
  const place = (k: number, left: SeenPair[]): boolean =>
    k === pairs.length || left.some((back, at) => fits(pairs[k], back) && place(k + 1, left.filter((_, j) => j !== at)))
  return place(0, got)
}

function sameSome(some: NonNullable<Answer['some']>, data: unknown) {
  const all = new Set(some.of.map(stable))
  return Array.isArray(data) && data.length === some.take && new Set(data.map(stable)).size === some.take && data.every(row => all.has(stable(row)))
}

const same = (want: Answer, got: Seen, known: boolean) =>
  sameStatus(want.status, got.status)
  && (want.kind === undefined || want.kind === got.kind)
  && (want.body === undefined || stable(want.body) === stable(got.body))
  && (want.beside === undefined || stable(want.beside) === stable(got.beside))
  && (want.some === undefined || sameSome(want.some, (got.body as any)?.data))
  && (want.pairs === undefined || samePairs(want, got.pairs, known))

/** null when the response is one Junction owes, else what the harness prints. */
/**
 * A write asked for a relation answers the caller's own read of it: `want` is
 * the model's, after the write. Null where they agree.
 */
export function gradeRelation(op: any, want: unknown, res: Res) {
  if (res.status >= 400) return null
  const sorted = (v: unknown) => JSON.stringify(Array.isArray(v) ? [...v].sort(byId) : v ?? null, Object.keys(Object.assign({}, ...[].concat(v as any ?? []))).sort())
  const got = res.json?.[op.wire.populate]
  if (sorted(plain(want)) === sorted(got)) return null
  return { kind: 'answer', exp: `owes ${op.wire.populate}: ${sorted(plain(want))} [populateWrite]`, act: `answers ${op.wire.populate}: ${sorted(got)}`, tag: 'relation' }
}

export function grade(op: any, out: any, res: Res, facts: Facts, known: boolean) {
  const wants = owed(op, out, facts, known)
  // The relation a write was asked for is graded apart, by `gradeRelation`.
  if (op.wire?.populate && res.status < 400 && res.json && typeof res.json === 'object') {
    const { [op.wire.populate]: _, ...row } = res.json
    res = { ...res, json: row }
  }
  const got   = seen(op, res)
  if (wants.some(w => same(w, got, known))) return null
  const detail = res.status >= 400 ? `: ${String(res.json?.detail ?? res.text).replace(/\s+/g, ' ').slice(0, 160)}` : ''
  return {
    kind: 'answer',
    exp:  `owes ${[...new Set(wants.map(w => `${said(w)} [${w.row}]`))].join(' or ')}`,
    act:  `answers ${said(got)}${detail}`,
    tag:  `${[...new Set(wants.map(w => w.status))].join('|')}>${got.status}`,
  }
}
