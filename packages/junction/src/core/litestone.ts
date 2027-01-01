// core/litestone.ts
// Litestone adapter — Junction's base service implementation backed by
// @frontierjs/litestone. Translates Feathers-style query params to Litestone's
// query shape and builds an enhanced client per-request so @@allow policies
// enforce per-user.
//
// Design notes:
//
//   • Telemetry: Litestone exposes both a global `onQuery` (passed to
//     createClient) and a per-client `$tapQuery(fn)` that returns an unsub
//     function. We register a tap once per request (cached on ctx.locals),
//     enrich the event with telemetryId + isSystem, and emit on
//     app.telemetry. The unsub is queued on the call's cleanups for the
//     callService finally block.
//
//   • Soft delete: When a Litestone model declares `@@softDelete`, the
//     runtime filters deleted rows automatically and `remove()` does the soft
//     stamp. The adapter's `softDelete` option is a Junction-side override
//     for models whose schemas don't use @@softDelete (rare). Default: trust
//     the schema.
//
//   • Bulk return shapes: Litestone's createMany / updateMany / deleteMany
//     return `{ count: N }`. The adapter passes that shape through unchanged
//     — callers should be aware bulk operations don't return arrays of
//     records (use individual create() calls if you need echo of stamped
//     fields).

import { dataHook } from './hooks.ts'
import { createSchema } from './schema.ts'
import type { Schema, FieldDef } from './schema.ts'
import { serviceAccessor } from './service.ts'
import { NotFound, BadRequest, BadGateway, Unauthorized, Forbidden, FrameworkError } from './errors.ts'
import type { AppDb, MirrorForward } from './app.ts'
import { fieldError } from './field-errors.ts'
import { CRUD_METHODS } from './methods.ts'
import type { ServiceContext, QueryDirectives, CallDb } from './context.ts'
import { clampPagination, pageBounds, type PageBounds } from './directives.ts'
import { columnsUnmoved } from './write-narrowing.ts'
import { coveredWrite, whenAnnouncedTo, stripProtected, freezeUser, setPrincipal, requestMeta, currentCall, callDb, setCallDb, enterCall, reenterAs } from './context.ts'
import { toBulkFailure, partitionBulk, BULK_FAILURES, list, type BulkFailure } from './envelope.ts'
import { singularize } from '@frontierjs/toolbelt/inflect'
import { CALLER_TOKEN, COMBINATORS, parseDirectives, resolveCallerTokens } from '@frontierjs/toolbelt/directives'
import { gradeStanding, levelPasses } from '@frontierjs/toolbelt/gate'
import type { GradableUser } from '@frontierjs/toolbelt/gate'
import { delegateAsItself, delegateOf, isDelegated, standingsOf, withClaims } from '../auth/delegation.ts'
import { BEARER, type ResolvedBearer } from './bearer.ts'
import { normalizeOrderBy, normalizeSelect, parsePopulate, type SortParam, type SelectParam, type OrderBy, type IncludeTree } from '@frontierjs/toolbelt/query'

// Module augmentation: typing `$.db` without forcing a hard
// Litestone dependency on junction core. An app that augments `AppDb` (`litestone
// types --audience system --augment junction` writes it) reads its generated
// client here, the one `app.db` already reads; an app that augments nothing keeps
// the hand-written client below (`FJS-D877`).
declare module './context.ts' {
  interface CallDbType {
    db: keyof AppDb extends never ? LitestoneClient : AppDb
  }
}

// ─── Litestone client interface ──────────────────────────────────────────
// Minimal surface used by this adapter. The real type comes from
// @frontierjs/litestone but we avoid a hard import so the adapter compiles
// without Litestone installed.

interface LitestoneTable {
  findMany:         (args?: Record<string, unknown>) => Promise<unknown[]>
  findManyAndCount: (args?: Record<string, unknown>) => Promise<{ rows: unknown[]; total: number }>
  findFirst:        (args?: Record<string, unknown>) => Promise<unknown | null>
  findUnique:       (args:  Record<string, unknown>) => Promise<unknown | null>
  count:            (args?: Record<string, unknown>) => Promise<number>
  create:           (args:  Record<string, unknown>) => Promise<unknown>
  createMany:       (args:  Record<string, unknown>) => Promise<{ count: number }>
  update:           (args:  Record<string, unknown>) => Promise<unknown>
  updateMany:       (args:  Record<string, unknown>) => Promise<{ count: number }>
  remove:           (args:  Record<string, unknown>) => Promise<unknown>     // soft on @@softDelete, hard otherwise
  removeMany:       (args:  Record<string, unknown>) => Promise<{ count: number }>
  delete:           (args:  Record<string, unknown>) => Promise<unknown>     // always hard
  deleteMany:       (args:  Record<string, unknown>) => Promise<{ count: number }>
  upsert:           (args:  Record<string, unknown>) => Promise<unknown>
  restore:          (args:  Record<string, unknown>) => Promise<unknown>     // @@softDelete models only
  $declaredFields?: (args?: Record<string, unknown>) => Promise<unknown[]>   // @@extensible models only
  transition:       (id: number | string, name: string, opts?: { system?: boolean, where?: Record<string, unknown> }) => Promise<unknown>  // @@transitions models only
  search:           (query: string, args?: Record<string, unknown>) => Promise<unknown[]>  // @@fts models only — the ROWS, ranked
  // The two shapes the `aggregate` verb dispatches between (`FJS-D226`): with a
  // `by` it is a group-by and answers a row per group, without one it is a
  // single row of numbers.
  groupBy:          (args:  Record<string, unknown>) => Promise<Record<string, unknown>[]>
  aggregate:        (args:  Record<string, unknown>) => Promise<Record<string, unknown>>
  // The window (`FJS-D145`). Optional because a litestone that predates them
  // simply answers no cursor, and offset carries on as it always did.
  findManyCursor?:  (args?: Record<string, unknown>) =>
    Promise<{ items: unknown[]; nextCursor: string | null; hasMore: boolean }>
  cursorFor?:       (row: unknown, orderBy?: unknown) => string | null
  /** The caller's ordering plus whatever makes it total; `null` where no tie
   *  can be broken, which is a list that cannot carry a window. */
  orderTotal?:      (orderBy?: unknown) => unknown[] | null
  /** Each move legal from the row's state, graded as the caller; [] on a model with no `@@transitions`. */
  transitions?:     (row: Record<string, unknown>) => Promise<Array<{ name: string, allowed: boolean, refusedBy: string | null }>>
}

// Split into the client's own API and the table it answers per model, then
// intersected — because an interface's declared members must satisfy its index
// signature, and `asSystem(): LitestoneClient` is not a table. With one
// interface the signature had to be `[model: string]: unknown`, so an app got
// `asSystem()` typed and `$.db.post.findMany()` as `unknown` — which
// is every actual data call, and is why an app writes `dbOf(ctx): any` and
// takes the whole client's safety with it (FJS-370).
//
// `LitestoneTable | unknown` is not the fix and looks like it: a union with
// `unknown` collapses to `unknown` (FJS-034 found the same thing on
// `ServiceDefinition`).
//
// The cost is that any accessor name resolves, so `db.pots.findMany()`
// compiles. That trade is made knowing where the answer is: a Litestone client
// THROWS on an unknown property, so a typo is loud on the first call, and an
// app wanting it at compile time generates its own types (`litestone types`)
// and augments. Answering `unknown` here bought nothing for the typo and cost
// every correct call.

export interface LitestoneClientApi {
  asSystem(): LitestoneClient
  $setAuth(user: unknown): LitestoneClient
  $tapQuery(fn: (event: LitestoneQueryEvent) => void): () => void
  $transaction: <T>(fn: (tx: LitestoneClient) => Promise<T>) => Promise<T>
  $schema?: unknown
  $claimsFor?: (principal: unknown) => Promise<Record<string, unknown>>
  $checkWrite?: (accessor: string, op: 'create' | 'update' | 'delete', row: Record<string, unknown>, changes?: Record<string, unknown> | null) =>
    Promise<{ ok: boolean, message?: string, rule?: string }>
  $search?: (q: string, opts?: { models?: string[]; limit?: number; offset?: number; prefix?: boolean }) => Promise<Array<Record<string, unknown>>>
  $rawDbs?: Record<string, unknown>
  $close?: () => void
}

export type LitestoneClient = LitestoneClientApi & { [model: string]: LitestoneTable }

// `$.db` is the app's generated client where `AppDb` is augmented, and
// that type is not comparable to the one this adapter builds and reads. A cast
// at each site would hide which ones are the crossing, so both directions go
// through here.
function callClient(ctx: ServiceContext): LitestoneClient | undefined {
  return callDb(ctx) as unknown as LitestoneClient | undefined
}

function setCallClient(ctx: ServiceContext, client: LitestoneClient): void {
  setCallDb(ctx, client)
}

export interface LitestoneQueryEvent {
  model: string
  operation: string
  database: string
  actorId: string | number | null
  sql: string
  params: unknown[]
  duration: number
  rowCount: number
  args: Record<string, unknown>
  telemetryId?: string
  isSystem?: boolean
}

/**
 * What `$tapEvents` delivers — `onEvent`'s payload plus the event NAME, which a
 * subscriber needs because a `transition` carries no `operation`.
 */
export interface LitestoneWriteEvent {
  event:  'create' | 'update' | 'remove' | 'transition'
  model:  string
  result?: unknown
  /**
   * Whether this event is about ONE row or a filter's worth of them. Stated by
   * Litestone rather than inferred here, because `result: null` is not one fact:
   * a `select: false` write is row-scoped and has no row to hand over, and a
   * bulk statement never built the rows at all. Absent on a client predating
   * this, where every event was row-scoped and carried its row.
   */
  scope?:  'row' | 'collection'
  count?:  number
  /** The caller's filter, on a collection event. In-process only — see below. */
  where?:  unknown
  /** An `update` row event: the row as it stood before the write, shaped like
   *  `result`. In-process only, and absent when Litestone read none (a bulk
   *  write, a cross-process one) -- absent means unknown, never public. */
  before?: unknown
  /** Under row tenancy: each tenant the write's rows belong to, read along the
   *  parent for a model scoped through one. What a function channel routes a
   *  count by, and a row with no tenant column of its own (`FJS-1741`). */
  tenants?: unknown[]
  /** `transition` only: the move's own name (`pay`), which is what it
   *  announces under — the same name the service call would have used. */
  transition?: string
  /** `transition` only: the row after the move. `result` is the CRUD events'
   *  name for the same thing; they are two keys because Litestone builds the
   *  two payloads in two places and this side must not guess which it got. */
  record?: unknown
  [k: string]: unknown
}

const OPS: Record<string, string> = {
  $in:     'in',
  $nin:    'notIn',
  $lt:     'lt',
  $lte:    'lte',
  $gt:     'gt',
  $gte:    'gte',
  $ne:     'not',
  $like:   'contains',
  $start:  'startsWith',
  $end:    'endsWith',
}

export interface ParsedQuery {
  where: Record<string, unknown>
  orderBy?: OrderBy
  offset: number
  limit:  number
  after?: string    // $after — the window's far edge, opaque (`FJS-D145`)
  total?: false     // $total: false — skip the COUNT (`FJS-D1713`); unstated counts
  select?: Record<string, boolean>
  include?: IncludeTree
  search?:         string    // $search — FTS5 via table.search()
  withDeleted?:    boolean   // $withDeleted — include soft-deleted rows
  onlyDeleted?:    boolean   // $onlyDeleted — show only soft-deleted rows
  withTemplates?:  boolean   // $withTemplates — include @@hasTemplates rows
  onlyTemplates?:  boolean   // $onlyTemplates — show only @@hasTemplates rows
  asOf?:           string    // $asOf — the instant/day a window is read at
  withExpired?:    boolean   // $withExpired — no window filter at all
  onlyExpired?:    boolean   // $onlyExpired — only the rows NOT in force
  recursive?:      NonNullable<QueryDirectives['recursive']>   // $recursive — a tree read (`FJS-D1098`)
  can?:            true      // $can — each row answers `_can` (`FJS-D2283`)
}

/**
 * A `$recursive` beside a directive or a method that cannot walk a tree is
 * refused by name, as Litestone refuses `count({ recursive })`: the alternative
 * answers about the anchor row alone, or a flat page, with a 200.
 */
function refuseRecursive(recursive: unknown, beside: string, ctx: ServiceContext): void {
  if (recursiveOf(recursive) === undefined) return
  throw fieldError(
    [{ parameter: '$recursive', message: `does not combine with ${beside}` }],
    `$recursive does not combine with ${beside}${ctx.method === 'find' ? '' : ` on ${ctx.service}.${ctx.method}`}: ` +
    `only a list read walks a tree. Read the length of the tree read, or page the flat result.`,
  )
}

/**
 * `$recursive` → Litestone's `recursive` option. The shape is the Data
 * boundary's to grade (keys, direction, `limit` under `nested`); this only
 * refuses a value that is neither the flag nor a structure, which would
 * otherwise read as no tree at all and answer the flat list with a 200.
 */
function recursiveOf(v: unknown): ParsedQuery['recursive'] {
  if (v === undefined || v === null || v === false || v === 'false' || v === 0 || v === '0') return undefined
  if (v === true || v === 'true' || v === 1 || v === '1' || v === '') return true
  if (typeof v === 'object' && !Array.isArray(v)) return v as ParsedQuery['recursive']
  throw Object.assign(fieldError(
    [{ parameter: '$recursive', message: 'is true, or a structure' }],
    `$recursive is true, or a structure: $recursive[direction]=ancestors, $recursive[maxDepth]=3 ` +
    `(also nested, via). Got ${JSON.stringify(v)}.`,
  ), { extra: { value: v } })
}

const WHERE_COMBINATORS = new Set<string>(COMBINATORS)

/**
 * Filters + directives → a Litestone query.
 *
 * `query` is filters only; `directives` is the structured form of what arrived
 * on the wire as `$limit`/`$offset`/…. The two used to be one object, and the
 * bridge stripped exactly the four keys this function destructured — so
 * pagination, ordering and field selection were all inert over HTTP.
 *
 * Shape is read from `directives` alone. A `$` key still in `query` was put
 * there past the bridge, by a hook or an in-process caller; honoring it would
 * be a second `$` parser that answers differently from the bridge's table, and
 * keeping it would be a WHERE on a column nobody declared. It is refused by
 * name as the bridge refuses it (`FJS-D237`, `FJS-2442`). `$or`/`$and`/`$not`
 * are parseWhere's grammar, not directives.
 */
export function parseListQuery(
  query: Record<string, unknown>,
  defaultLimit = 20,
  maxLimit = 100,
  directives: QueryDirectives = {}
): ParsedQuery {
  const stray = Object.keys(query).filter(k => k.startsWith('$') && !WHERE_COMBINATORS.has(k))
  if (stray.length) {
    const named = stray.map(k => `'${k}'`).join(', ')
    throw fieldError(
      stray.map(k => ({ parameter: k, message: `'${k}' is not a filter` })),
      `${named} reached the query builder as a filter. A $ key is transport syntax the bridge ` +
      `parses into ctx.directives (Invariant 10) — a hook or in-process caller sets ctx.directives, never a $ key on ctx.query.`,
    )
  }

  const limitRaw   = directives.limit
  const offsetRaw  = directives.offset
  const afterRaw   = directives.after
  const orderByRaw = directives.orderBy
  const selectRaw  = directives.select
  const popRaw     = directives.populate
  const searchRaw  = directives.search
  const withDel    = directives.withDeleted
  const onlyDel    = directives.onlyDeleted
  const withTmpl   = directives.withTemplates
  const onlyTmpl   = directives.onlyTemplates
  const asOfRaw    = directives.asOf
  const withExp    = directives.withExpired
  const onlyExp    = directives.onlyExpired

  // What a limit and an offset mean is `clampPagination`'s answer, not this
  // function's — the `paginate()` hook needs the same one and had its own.
  const { limit, offset } = clampPagination(
    { limit: limitRaw as number, offset: offsetRaw as number },
    defaultLimit, maxLimit,
  )

  // `?$select=` names no column, and Litestone reads `{}` as "select nothing":
  // a 200 of rows with no fields. An empty value is absent, as `$search=` is.
  const select = selectRaw != null ? parseSelect(selectRaw as SelectParam) : undefined

  return {
    where:        scoped(parseWhere(query), directives.scope),
    orderBy:      orderByRaw != null ? parseSort(orderByRaw as SortParam) : undefined,
    offset,
    limit,
    after:        typeof afterRaw === 'string' && afterRaw !== '' ? afterRaw : undefined,
    total:        directives.total === false ? false : undefined,
    select:      select && Object.keys(select).length ? select : undefined,
    include:      withCounts(popRaw != null ? parsePopulate(popRaw as PopulateParam) : undefined, directives.count),
    search:       typeof searchRaw === 'string' ? searchRaw : undefined,
    withDeleted:   withDel  === true || undefined,
    onlyDeleted:   onlyDel  === true || undefined,
    withTemplates: withTmpl === true || undefined,
    onlyTemplates: onlyTmpl === true || undefined,
    // Passed through as it arrived. Grading it here would be a second answer
    // to a question only the schema can settle — a window is over instants or
    // over days per model — and this side has no schema.
    asOf:          typeof asOfRaw === 'string' && asOfRaw !== '' ? asOfRaw : undefined,
    withExpired:   withExp  === true || undefined,
    onlyExpired:   onlyExp  === true || undefined,
    recursive:     recursiveOf(directives.recursive),
    can:           directives.can === true || undefined,
  }
}

/**
 * The `$scope` directive → Litestone's `where.$scope`, which validates each name
 * against the model's declared `@@scope`s and compiles it (`FJS-D63`). A scope
 * already on the where is kept beside it: the names AND either way.
 */
function scoped(where: Record<string, unknown>, scope: QueryDirectives['scope']): Record<string, unknown> {
  if (scope === undefined) return where
  const held = where.$scope
  const names = held === undefined ? scope : [...(Array.isArray(held) ? held : [held]), ...scope]
  return { ...where, $scope: names }
}

// ─── the aggregate request ────────────────────────────────────────────────────
//
// **An allow-list, never a pass-through** (`FJS-D226`). Litestone's aggregate
// surface is wider than what may be reached from a wire, and the two grammars
// that had never been graded were both found by asking this question:
// `having` and an aggregate `orderBy` named columns that reached no field
// ladder (`FJS-954`), and a request-shaped object forged a `sql`` ` fragment
// whose text went into the statement (`FJS-955`). A body handed to litestone
// whole re-opens that class every time the language grows a key.
//
// Two of litestone's own are deliberately absent. `_stringAgg` is
// GROUP_CONCAT — a dump wearing an aggregate's clothes — and a NAMED aggregate
// takes its `filter` as a `sql`` ` tag, which a wire cannot make and must not
// appear to. Both stay available to app code, where a developer writing SQL is
// not a caller.
const AGGREGATE_KEYS = new Set([
  'by', 'where', 'having', 'orderBy', 'limit', 'offset', 'interval', 'fillGaps', 'timeZone',
  '_count', '_sum', '_avg', '_min', '_max',
])

/**
 * The args for one aggregate call, off the body and the query string.
 *
 * **`ctx.query` is merged into the WHERE and that is not a convenience.** Every
 * hook that narrows a read writes there — a tenancy filter, an `autoFilter`, a
 * service's own scoping — so an aggregate reading only its body would answer
 * over rows the same caller's `find` cannot see. It is `find`'s twin or it is a
 * hole.
 */
export function parseAggregate(
  body:        unknown,
  query:       Record<string, unknown>,
  defaultLimit = 20,
  maxLimit     = 100,
  directives:  QueryDirectives = {},
): Record<string, unknown> {
  if (body != null && (typeof body !== 'object' || Array.isArray(body)))
    throw new BadRequest('aggregate expects an object body — { by, where, _count, _sum, … }')

  const spec = (body ?? {}) as Record<string, unknown>

  for (const key of Object.keys(spec)) {
    if (AGGREGATE_KEYS.has(key)) continue
    if (key === '_stringAgg') throw new BadRequest(
      'aggregate: _stringAgg is not available here — GROUP_CONCAT returns the column itself rather than a ' +
      'summary of it, so it is an app-code read and not a wire one.')
    if (key.startsWith('_')) throw new BadRequest(
      `aggregate: '${key}' looks like a named aggregate, which is not available here — its filter is a ` +
      'sql`` fragment, and a request cannot make one. Use _count, _sum, _avg, _min or _max.')
    throw new BadRequest(
      `aggregate: unknown key '${key}'. Takes: ${[...AGGREGATE_KEYS].join(', ')}.`)
  }

  // Dropped, either one answers a count of every row for the subset or the
  // groups that were asked for.
  if (spec.where != null && (typeof spec.where !== 'object' || Array.isArray(spec.where)))
    throw new BadRequest(`aggregate: 'where' is an object of filters. Got ${JSON.stringify(spec.where)}.`)
  if (spec.by != null && !Array.isArray(spec.by))
    throw new BadRequest(`aggregate: 'by' is a list of fields, as in by: ['status']. Got ${JSON.stringify(spec.by)}.`)

  // The caller's own filter, ANDed with everything a hook put on ctx.query.
  const fromQuery = parseWhere(query)
  const fromBody  = parseWhere((spec.where ?? {}) as Record<string, unknown>)
  // An `AND` and not a spread: a body naming the hook's own key, or its own
  // `$or`, would replace the narrowing rather than add to it.
  const both  = Object.keys(fromQuery).length > 0 && Object.keys(fromBody).length > 0
  const where = scoped(both ? { AND: [fromQuery, fromBody] } : { ...fromQuery, ...fromBody }, directives.scope)

  // The same clamp a page gets. A group count is data-dependent, so this bounds
  // what comes BACK rather than what is computed — and the work bound is the
  // where, exactly as it is for find.
  const { limit, offset } = clampPagination(
    { limit: spec.limit as number, offset: spec.offset as number },
    defaultLimit, maxLimit,
  )

  const args: Record<string, unknown> = { where, limit, offset }
  for (const key of ['by', 'having', 'orderBy', 'interval', 'fillGaps', 'timeZone',
                     '_count', '_sum', '_avg', '_min', '_max'])
    if (key in spec) args[key] = spec[key]

  // Nothing asked for: a caller who names no aggregate wants the row count,
  // which is what `_count` alone means everywhere else in this language.
  if (!['_count', '_sum', '_avg', '_min', '_max'].some(k => k in args)) args._count = true

  return args
}

/**
 * Does this WHERE hold a condition Litestone writes a clause for? An empty
 * combinator, an empty branch and `{ status: {} }` hold none, so a where made
 * only of them is every row. `notIn: []` is a condition (litestone's
 * filtering.md: "an empty list is a condition, not a missing one").
 */
function namesCondition(where: unknown): boolean {
  if (where === null || typeof where !== 'object' || Array.isArray(where)) return true
  return Object.entries(where).some(([key, val]) => {
    if (key === 'OR' || key === 'AND') return !Array.isArray(val) || val.some(namesCondition)
    if (key === 'NOT') return namesCondition(val)
    return val === null || typeof val !== 'object' || Array.isArray(val) || Object.keys(val).length > 0
  })
}

export function parseWhere(query: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {}

  // `$or` and `OR` (`$and`/`AND`, `$not`/`NOT`) land on one key, and a caller can
  // send the spelling a hook did not scope with. The second is ANDed, never
  // written over the first.
  const combine = (key: 'AND' | 'OR' | 'NOT', value: unknown) => {
    if (!Object.hasOwn(result, key)) { result[key] = value; return }
    result.AND = [result.AND ?? [], key === 'AND' ? value : { [key]: value }].flat()
  }

  for (const [key, val] of Object.entries(query)) {
    if (key === '$or' && Array.isArray(val)) {
      combine('OR', val.map((v) => parseWhere(filterMember(key, v))))
      continue
    }
    if (key === '$and' && Array.isArray(val)) {
      combine('AND', val.map((v) => parseWhere(filterMember(key, v))))
      continue
    }
    if (key === '$not' && typeof val === 'object' && val !== null) {
      combine('NOT', parseWhere(val as Record<string, unknown>))
      continue
    }
    if (key === 'AND' || key === 'OR' || key === 'NOT') {
      combine(key, val && typeof val === 'object' && !Array.isArray(val) ? parseWhere(val as Record<string, unknown>) : val)
      continue
    }

    if (typeof val === 'object' && val !== null && '$null' in (val as object)) {
      result[key] = (val as { $null: boolean }).$null ? null : { not: null }
      continue
    }

    if (typeof val === 'object' && val !== null && !Array.isArray(val)) {
      const ops = val as Record<string, unknown>
      const hasOps = Object.keys(ops).some((k) => k.startsWith('$'))
      if (hasOps) { result[key] = translateOps(ops); continue }
      result[key] = parseWhere(ops)
      continue
    }

    result[key] = val
  }

  return result
}

/** A member of `$or`/`$and` is a filter. Read as one, `5` and `''` hold no key and so match every row. */
function filterMember(key: string, member: unknown): Record<string, unknown> {
  if (member !== null && typeof member === 'object' && !Array.isArray(member)) return member as Record<string, unknown>
  throw fieldError(
    [{ parameter: key, message: 'holds a member that is not a filter' }],
    `${key} is a list of filters, such as ${key}[0][status]=open. Got a member of ${JSON.stringify(member)}.`,
  )
}

function translateOps(ops: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {}

  for (const [op, val] of Object.entries(ops)) {
    if (op === '$ilike') {
      result['contains'] = typeof val === 'string' ? val.toLowerCase() : val
      continue
    }
    // Put on ctx.query after the claims hook resolved it, or by a service with
    // no Data boundary: Litestone would call it an unknown operator.
    if (op === CALLER_TOKEN) throw fieldError(
      [{ parameter: CALLER_TOKEN, message: 'unresolved caller token' }],
      `${CALLER_TOKEN} reached the query builder unresolved. It is replaced from the caller's claims when the ` +
      `call is scoped to them; a hook that adds a filter after that sets the value.`,
    )
    const litestoneOp = OPS[op]
    if (!litestoneOp) { result[op] = val; continue }
    result[litestoneOp] = val
  }

  return result
}

// The spellings are `@frontierjs/toolbelt/query`'s, because two other ends ask the
// same question of the same value — the browser client places a pushed row in a
// list it cannot re-query, and Sierra's offline read asks SQLite directly — and
// two readings of `-createdAt` is two orders for one list.
const parseSort   = normalizeOrderBy
const parseSelect = normalizeSelect

// `$populate`'s path grammar is toolbelt's too, because Litestone's `select`
// list reads the same grammar and cannot import this package (`FJS-D2332`).
type PopulateParam = string | string[]

/**
 * `$count` → Litestone's `include._count` (`FJS-D945`), which answers
 * `row._count[relation]` graded by the target's read policy. The where is over
 * the TARGET's columns and goes through `parseWhere` as any filter does. An
 * in-process caller's value is read by the wire's own reader, so `'surveys'`
 * and a structure mean what they mean over HTTP, and an unreadable one is
 * refused by name rather than counting every related row.
 */
function withCounts(tree: IncludeTree | undefined, raw: QueryDirectives['count']): IncludeTree | undefined {
  if (raw == null) return tree
  const counts = parseDirectives({ $count: raw }).count as Record<string, true | { where: Record<string, unknown> }> | undefined
  if (!counts) throw fieldError(
    [{ parameter: '$count', message: 'not a relation count' }],
    `'$count' takes relation names ('surveys,notes') or { relation: true | { where } }.`,
  )
  const select = Object.fromEntries(Object.entries(counts).map(([rel, spec]) =>
    [rel, spec === true ? true : { where: parseWhere(spec.where) }]))
  return { ...tree, _count: { select } }
}

/**
 * A service name → the model it answers for. `postsService` and `posts` both
 * give `post`.
 *
 * The `Service` suffix and the camelCase are junction's business; the
 * inflection is not, and this used to carry its own copy of the rules —
 * `ies`/`ses` and no irregular table at all, so a `people` service resolved to
 * `people` and its model was never found. Litestone derives a table name with
 * the same rules run the other way (Invariant 2), which only holds while there
 * is one copy of them.
 */
export function deriveModelName(name: string): string {
  const clean = name.replace(/Service$/i, '')
  const camel = clean.charAt(0).toLowerCase() + clean.slice(1)
  return singularize(camel)
}

/**
 * Accessor spellings to try, in precedence order.
 *
 * A FrontierJS app names one model three ways: `model Post` in the .lite file,
 * `posts` for the service (from the filename, and the URL), and `db.post` for
 * the Litestone accessor. Three places resolve an accessor against a client —
 * getTable (the query), _gateLevels (@@gate auth) and resolveDefsKey (field
 * validation) — and all three used to match the literal string only.
 *
 * That is worse than a lookup miss. getTable throws, but the other two FAIL
 * OPEN: a service declaring `model: 'posts'` against `model Post` found no gate
 * and no schema, so `@@gate(4)` silently permitted anonymous requests and
 * validation silently did nothing. Normalizing in one place is what keeps the
 * three consistent.
 *
 * The literal spelling always wins, so `@@external` models mirroring a
 * genuinely-plural foreign table keep resolving to themselves.
 */
export function accessorCandidates(accessor: string): string[] {
  let candidates = candidateCache.get(accessor)
  if (candidates) return candidates
  const derived = deriveModelName(accessor)
  // A model's own name (`model: 'CustomerService'`) is asked as the accessor it
  // spells before anything is stripped off it.
  const own = accessor.charAt(0).toLowerCase() + accessor.slice(1)
  candidates = Object.freeze([...new Set([accessor, own, derived])]) as string[]
  // Every service call asks this several times and the inflector runs its rule
  // table each time (`FJS-2992`). A name can reach here from a caller, so the
  // cache is bounded rather than grown forever.
  if (candidateCache.size >= CANDIDATE_CACHE_MAX) candidateCache.clear()
  candidateCache.set(accessor, candidates)
  return candidates
}

const CANDIDATE_CACHE_MAX = 1024
const candidateCache = new Map<string, string[]>()

/**
 * The model an accessor names, asked spelling by spelling and never model by
 * model: two models may answer to two spellings of one name (`Media` and
 * `Medium`, `CustomerService` and `Customer`), and which is declared first in
 * the schema must not decide whose rules grade the other's rows.
 */
function modelNamedBy<M extends { name: string }>(models: readonly M[], accessor: string): M | undefined {
  for (const candidate of accessorCandidates(accessor)) {
    const model = models.find(m => m.name.charAt(0).toLowerCase() + m.name.slice(1) === candidate)
    if (model) return model
  }
  return undefined
}

/**
 * The one spelling of an accessor a Litestone client will actually judge.
 *
 * `getTable` and `_gateLevels` each walk `accessorCandidates` themselves, so
 * they resolve `'orders'` → `db.order` and always have. The two derived hooks
 * that ASK the client a question — `$checkWhere`, `$checkOrderBy` — passed the
 * name through untouched, and both answer `[]` for an accessor they do not
 * know. `[]` also means *no problems*, so the answer to "is this filter valid"
 * and the answer to "which model is that" were indistinguishable, and the hooks
 * read *I cannot judge this* as *this is fine*.
 *
 * Measured on `example`, whose services declare no `model:` and are therefore
 * named for the URL: `GET /api/orders?bogusColumn=7` answered **200 with an
 * empty list** where it documents a 400. The sort half was hidden behind
 * Litestone's own backstop — it THROWS on a bad `orderBy` where a bad `where`
 * only warns to stderr — so one of the two looked correct while neither was.
 *
 * Resolves off `$schema` rather than probing, because probing cannot work:
 * there is no query whose answer separates the two meanings of `[]`.
 */
export function resolveAccessor(client: unknown, accessor: string): string {
  return accessorIfModel(client, accessor) ?? accessor
}

/**
 * The same walk, answering `null` where `resolveAccessor` answers the input.
 *
 * Two callers want different things from one lookup. A validator wants a name
 * to pass on and a miss is harmless, so it takes the input back. Anything
 * deciding whether a rule is APPLICABLE cannot use that answer — an accessor
 * that named no model is indistinguishable from one that named itself, and
 * `$readGrading` answers `graded` for an unknown accessor by design, so a
 * `webhook:test` event would be refused as if a policy had judged it.
 */
export function accessorIfModel(client: unknown, accessor: string): string | null {
  let models: Array<{ name: string }> | undefined
  // Reading an unknown property off a Litestone client throws by design, so
  // even a plain field read is a guarded one here (see autoFilter).
  try {
    models = (client as { $schema?: { models?: Array<{ name: string }> } })?.$schema?.models
  } catch { return null }
  if (!Array.isArray(models)) return null

  // A client's model list is fixed once built, so the answer is per list; the
  // scan ran on every filtered read (`FJS-2992`).
  let answers = modelAccessorCache.get(models)
  if (!answers) modelAccessorCache.set(models, answers = new Map())
  const known = answers.get(accessor)
  if (known !== undefined) return known

  const model = modelNamedBy(models, accessor)
  const answer = model ? model.name.charAt(0).toLowerCase() + model.name.slice(1) : null
  if (answers.size >= CANDIDATE_CACHE_MAX) answers.clear()
  answers.set(accessor, answer)
  return answer
}

const modelAccessorCache = new WeakMap<object, Map<string, string | null>>()

type ParsedModel = { name: string; fields?: Array<{ name: string }>; attributes?: Array<{ kind: string; transitions?: Record<string, unknown> }> }

/**
 * The service methods a parsed schema owes a service over its model: one per
 * declared `@@transitions` move, named for the move (`FJS-1255`).
 *
 * The move and the method were two namespaces joined by an author remembering.
 * A screen draws its buttons from `@@transitions` and can only call
 * `invoke(move.name, id)`, so a model whose service wrote no method of that
 * name answered every button with a 405 — which is every generated service,
 * because a generated service is one line.
 *
 * Each one is `transition(id, move)` on `$.db`, the CALLER's client:
 * the gate, the row policy and the move's own `@gate(n)` are graded
 * at the Data boundary exactly as for the hand-written
 * `return $.db.order.transition($.id, 'ship')`. Nothing here decides access.
 *
 * A `@system` move is not served. It says the APPLICATION makes the move
 * (`FJS-D150`), and the only thing that can say so is a method that lifts it
 * with `{ system: true }`, a decision this derivation has no way to hold. On
 * the caller's client it is refused for every caller at every level, so
 * serving it listed a method no standing could use, and /mcp offered it from
 * the model's update level (`FJS-1925`). An app that wants a person to request
 * one writes the method; a written method of that name is served as always.
 *
 * `{}` for a schema that names no such model or a model with no machine.
 */
export function declaredTransitionMethods(
  schema:      unknown,
  accessor:    string,
  serviceName: string,
  idField:     string,
): Record<string, (ctx: ServiceContext) => Promise<unknown>> {
  const resolved = accessorIfModel({ $schema: schema }, accessor)
  if (!resolved) return {}
  const models = (schema as { models: ParsedModel[] }).models
  const model  = models.find(m => m.name.charAt(0).toLowerCase() + m.name.slice(1) === resolved)
  // The move addresses a row as get and patch do. The default `id` on a model
  // with no such column names nothing, so the move keeps the primary key there.
  const by = model?.fields?.some(f => f.name === idField) ? idField : undefined
  const out: Record<string, (ctx: ServiceContext) => Promise<unknown>> = {}
  for (const attr of model?.attributes ?? []) {
    if (attr.kind !== 'transitions' || !attr.transitions) continue
    for (const [move, spec] of Object.entries(attr.transitions)) {
      if ((spec as { system?: boolean } | null)?.system) continue
      if (!out[move]) out[move] = transitionMethod(resolved, model!.name, move, serviceName, idField, by)
    }
  }
  return out
}

/**
 * Does the schema name this accessor's model and leave `@@softDelete` off it?
 * `restore` un-deletes, so on such a model it can only answer 400 from
 * Litestone; the service leaves it out of its method table instead. A schema
 * that does not name the model answers false, which keeps the verb.
 */
export function declaresNoSoftDelete(schema: unknown, accessor: string): boolean {
  const resolved = accessorIfModel({ $schema: schema }, accessor)
  if (!resolved) return false
  const model = (schema as { models: ParsedModel[] }).models
    .find(m => m.name.charAt(0).toLowerCase() + m.name.slice(1) === resolved)
  return !!model && !(model.attributes ?? []).some(a => a.kind === 'softDelete')
}

/**
 * A call's filters beside the key of the ONE row it names, for a declared move and
 * a write by id, as `get` does. In AND, so a filter on the key cannot replace the id.
 */
function andWhere(where: Record<string, unknown>): Record<string, unknown> {
  return Object.keys(where).length > 0 ? { AND: [where] } : {}
}

function transitionMethod(accessor: string, modelName: string, move: string, serviceName: string, idField: string, by?: string) {
  return markDeclaredTransition(async function declaredTransition(ctx: ServiceContext): Promise<unknown> {
    if (ctx.id == null || ctx.id === '')
      throw new BadRequest(`${serviceName}.${move} moves one ${modelName} — call it with that row's id`)
    const db = callDb(ctx) as Record<string, {
      transition: (id: unknown, name: string, opts: { by?: string, where?: Record<string, unknown> }) => Promise<unknown>
      findFirst:  (args: unknown) => Promise<unknown>
    }> | undefined
    const table = db?.[accessor]
    if (!table || typeof table.transition !== 'function')
      throw new Error(`${serviceName}.${move}: no request-scoped Litestone client on this call — ` +
        `the move is made on the caller's client, which createApp({ db }) installs`)

    // The filters narrow the move as they narrow `get` (`FJS-1585`): a row a
    // hook scoped out through `ctx.query` is a 404 here too, and is not moved.
    const { where: filter } = parseListQuery(ctx.query, 1, 1, ctx.directives)
    const row = await table.transition(ctx.id, move, Object.keys(filter).length > 0 ? { by, where: filter } : { by })
    if (row != null) return row

    // Litestone answers null rather than refusing, so a move is no existence
    // oracle (`FJS-1093`) — and passed through, that null was a 200 telling the
    // caller's screen the move happened when nothing moved (`FJS-1790`). A row
    // the caller cannot read is a 404, as `patch` answers. A row they CAN read
    // is refused by name: the refusal leaks nothing they could not already see,
    // and a 404 for a row on their screen is a lie in the other direction.
    const visible = await table.findFirst({ where: { ...andWhere(filter), [idField]: ctx.id } })
    if (visible == null) throw new NotFound(`${modelName} with ${idField}=${ctx.id} not found`)
    throw new Forbidden(`${serviceName}.${move}: this ${modelName} is not one you may move`)
  })
}

// A symbol, not the function's name: an author may write a method called
// `declaredTransition`, and a written method wins over the derived one by name.
const DECLARED_TRANSITION = Symbol.for('junction.declaredTransition')

function markDeclaredTransition<F extends object>(fn: F): F {
  Object.defineProperty(fn, DECLARED_TRANSITION, { value: true })
  return fn
}

/** Is this the method `declaredTransitionMethods` derived, rather than one an author wrote? */
export function isDeclaredTransition(fn: unknown): boolean {
  return typeof fn === 'function' && (fn as unknown as Record<symbol, unknown>)[DECLARED_TRANSITION] === true
}

export interface LitestoneServiceOptions {
  /**
   * Litestone accessor for the model — `'post'` for `model Post`.
   *
   * Optional. When omitted the accessor is resolved at call time from the
   * service name, which the autoloader derives from the filename. That makes
   * the minimal service file literally just the model:
   *
   *   // services/posts.service.ts
   *   export default createService({})   // → db.post, via 'posts'
   *
   * A plural spelling resolves too (see accessorCandidates), so `'posts'`,
   * `'post'` and an omitted value all reach `model Post`.
   */
  model?:      string
  idField?:    string
  paginate?:   PageBounds
  softDelete?: string
  allowBulk?:  boolean
  /**
   * How many rows one filtered bulk patch/remove may touch. Default 1000.
   *
   * A filtered bulk write runs one statement per row (see `bulkByRow`), so
   * without a bound a single request can hold the write lock for the length of
   * the table. Over it, the call is refused naming the count.
   */
  bulkMax?:    number
}

// ─── findWindow ───────────────────────────────────────────────────────────

/** The list envelope a windowed read answers. `total` is null on the keyset
 *  path, where no COUNT was run. */
export interface WindowResult {
  total:     number | null
  limit:     number
  offset:    number
  data:      unknown[]
  endCursor: string | null
  hasMore:   boolean
}

/**
 * Run a list read and answer the window's far edge with it (`FJS-D145`).
 *
 * The one owner of the two paths a list can take. `after` present is the
 * keyset path — no OFFSET, no COUNT, the edge minted by the scan; absent is an
 * ordinary page, and the edge is minted from the last row it already holds, so
 * every list carries one and a caller that never grows a window pays nothing.
 *
 * Exported because the derived find is not the only find. A service that
 * assembles its own query — one that forces a tenant column, or narrows to the
 * filters it means to expose — used to have no way to answer `$after` short of
 * restating both branches, and a restatement is how the tiebreaker, the absent
 * total and the `offset` rule end up with two answers.
 *
 * `args` is the query as the caller built it, `limit`/`offset` included.
 * `label` names the list in the refusal, since this cannot see a model.
 */
export async function findWindow(
  table: LitestoneTable,
  args:  Record<string, unknown>,
  after?: string,
  label = 'This list',
  count = true,
): Promise<WindowResult> {
  const limit  = (args.limit  as number) ?? 0
  const offset = (args.offset as number) ?? 0

  if (after) {
    // A cursor and an offset never combine, and the cursor wins: it is the more
    // specific request, and the two together name no position either one means.
    const scan: Record<string, unknown> = { ...args, cursor: after }
    delete scan.offset
    if (typeof table.findManyCursor !== 'function') throw new BadRequest(
      `${label} cannot answer $after — this Litestone client has no cursor paging. ` +
      `Use $offset.`)
    const page = await table.findManyCursor(scan)
    // `total` is deliberately absent rather than guessed: no COUNT ran, and
    // reporting the page length as the total is what makes a list claim to be
    // complete every time it is capped.
    return {
      total: null, limit, offset: 0, data: page.items,
      endCursor: page.nextCursor, hasMore: page.hasMore,
    }
  }

  // The ordinary page — and it is walked in the SAME order the keyset scan
  // would walk it. Two rows tying on every sort key otherwise leave the page
  // ending wherever SQLite happened to stop, while the edge minted off that row
  // names where the total order says it stopped: the rows between the two are
  // lost, once per tie, and only ever under real data. The tiebreaker is the
  // schema's and is asked for rather than derived here.
  // Duck-typed, so a litestone that predates either method answers no cursor
  // and offset carries on exactly as it did.
  const ordered = typeof table.orderTotal === 'function' ? table.orderTotal(args.orderBy) : null
  const scan    = ordered ? { ...args, orderBy: ordered } : args

  // `count` false is `$total: false` (`FJS-D1713`): no COUNT, so the page fetches
  // one row past itself and that row is the whole answer to `hasMore`.
  let rows: unknown[]
  let total: number | null
  let more: boolean
  if (count) {
    const counted = await table.findManyAndCount(scan)
    rows  = counted.rows
    total = counted.total
    more  = total > offset + rows.length
  } else if (args.limit == null) {
    rows  = await table.findMany(scan) as unknown[]
    total = null
    more  = false
  } else {
    const fetched = await table.findMany({ ...scan, limit: limit + 1 }) as unknown[]
    more  = fetched.length > limit
    rows  = more ? fetched.slice(0, limit) : fetched
    total = null
  }
  // No total order, no window: a list whose ties cannot be broken has no edge
  // to name, and offering one would be the same silent loss from the other end.
  const endCursor = (offset === 0 && rows.length > 0 && ordered && typeof table.cursorFor === 'function')
    ? table.cursorFor(rows[rows.length - 1], ordered)
    : null
  return {
    total, limit, offset, data: rows,
    endCursor, hasMore: more,
  }
}

// ─── A claimed mirror (`FJS-D1125`) ──────────────────────────────────────────

interface ClaimedMirror {
  forward:  MirrorForward
  accessor: string
  key:      string
}

/**
 * The forward for this call's model when a connector's claim holds it, else
 * null. Asked at call time because `app.conduit` is configured after
 * `createApp()`, and keyed by the column `@@mirror(key:)` names — never by a
 * column NAMED like a Provider id, since a model with `externalId` and no
 * `@@mirror` is an app's own row.
 */
export function mirrorClaimFor(ctx: ServiceContext, accessorOpt?: string): ClaimedMirror | null {
  const conduit = (ctx.app && 'conduit' in ctx.app ? ctx.app.conduit : undefined) as Partial<{ mirrored: unknown }> | undefined
  if (!conduit || typeof conduit.mirrored !== 'function') return null
  const db = callDb(ctx) as Record<string, unknown> | undefined
  if (!db) return null
  const accessor = accessorIfModel(db, accessorOpt ?? ctx.service)
  if (!accessor) return null
  const forward = (conduit.mirrored as (a: string) => MirrorForward | undefined)(accessor)
  if (!forward) return null
  let key: string | null = null
  try { key = '$mirrorKey' in db ? (db.$mirrorKey as (a: string) => string | null)(accessor) : null } catch { key = null }
  // Boot refuses a claim on a model that is not `@@mirror`, so this is a
  // client that cannot say; forwarding without the key would land nothing.
  if (!key) return null
  return { forward, accessor, key }
}

// The columns a Provider's row may fill: stored, scalar, and not derived here.
const UNWRITTEN_KINDS = new Set(['relation', 'implicitM2M', 'backRefOne'])
const UNWRITTEN_ATTRS = new Set(['computed', 'from', 'transient', 'generated', 'derived'])

function writableColumns(db: unknown, accessor: string): Set<string> | null {
  let models: Array<{ name: string; fields: Array<{ name: string; type: { kind?: string }; attributes: Array<{ kind: string }> }> }> | undefined
  try { models = (db as { $schema?: { models?: typeof models } }).$schema?.models } catch { return null }
  const model = models?.find(m => m.name.charAt(0).toLowerCase() + m.name.slice(1) === accessor)
  if (!model) return null
  return new Set(model.fields
    .filter(f => !UNWRITTEN_KINDS.has(f.type.kind ?? '') && !f.attributes.some(a => UNWRITTEN_ATTRS.has(a.kind)))
    .map(f => f.name))
}

/**
 * The row without the related rows a write loaded beside it (`$populate`, or an
 * `include` on a background write). They were read as the WRITER and a frame is
 * graded by the parent's rules alone, so nobody graded them for the reader. The
 * same object back when it carries none.
 */
export function withoutRelations<T>(db: unknown, accessor: string, row: T): T {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return row
  const name = accessorIfModel(db, accessor)
  if (name === null) return row
  const model = (db as { $schema: { models: Array<{ name: string; fields: Array<{ name: string; type: { kind?: string } }> }> } })
    .$schema.models.find(m => m.name.charAt(0).toLowerCase() + m.name.slice(1) === name)
  const loaded = (model?.fields ?? []).filter(f => UNWRITTEN_KINDS.has(f.type.kind ?? '') && f.name in row)
  if (!loaded.length) return row
  const own = { ...row } as Record<string, unknown>
  for (const f of loaded) delete own[f.name]
  return own as T
}

// The columns a `@@mirror` model keeps as the app's own (`@local`): every other
// column there is the Provider's and `@system`, so a forward writes these as
// the caller after the Provider's row lands, and nothing else.
function localColumns(db: unknown, accessor: string): Set<string> {
  let models: Array<{ name: string; fields: Array<{ name: string; attributes: Array<{ kind: string }> }> }> | undefined
  try { models = (db as { $schema?: { models?: typeof models } }).$schema?.models } catch { return new Set() }
  const model = models?.find(m => m.name.charAt(0).toLowerCase() + m.name.slice(1) === accessor)
  return new Set(model?.fields.filter(f => f.attributes.some(a => a.kind === 'local')).map(f => f.name) ?? [])
}

export function createLitestoneBase(opts: LitestoneServiceOptions) {
  const {
    model,
    idField    = 'id',
    paginate,
    softDelete,
    allowBulk  = true,
    bulkMax    = 1000,
  } = opts

  const pageOf = (ctx: ServiceContext) => {
    const { default: dflt, max } = pageBounds(paginate, ctx.app?.config?.paginate)
    return [dflt, max] as const
  }

  // Whether the app NAMED the column, as opposed to taking the default. The
  // tuple-key refusal below turns on it: `id` is what this layer assumed, and a
  // column the author wrote down is what they are willing to identify a row by.
  const declaredIdField = opts.idField

  // `model` is the DECLARED option and is undefined whenever a service relies on
  // the filename, which is the default the autoloader is built around — so every
  // 404 from a scaffolded service read `undefined with id=… not found`. The
  // fallback is the same one getTable resolves the accessor with.
  const modelLabel = (ctx: ServiceContext): string => model ?? ctx.service

  /**
   * The model's key columns, in key order, or [] where nothing can say.
   *
   * The accessor is resolved by PROBING, exactly as `getTable` does, because
   * `model` is optional and the spelling that resolves is the one the client
   * answers to. `$primaryKey` answers [] for an unknown accessor — the
   * `$check*` family's contract, where *I cannot judge this* is not *this is
   * wrong* — so the probe is safe and a client that predates it is a miss
   * rather than a throw.
   */
  // A schema fact, fixed for the client's life, and every flavor of a client
  // answers `$primaryKey` with the same function, so the function is the key.
  const _pkCache = new WeakMap<object, Map<string, string[]>>()
  function primaryKeyOf(ctx: ServiceContext): string[] {
    const db = callDb(ctx) as { $primaryKey?: (a: string) => string[] } | undefined
    if (typeof db?.$primaryKey !== 'function') return []
    const name = model ?? ctx.service
    let byName = _pkCache.get(db.$primaryKey)
    if (!byName) { byName = new Map(); _pkCache.set(db.$primaryKey, byName) }
    const hit = byName.get(name)
    if (hit) return hit
    let key: string[] = []
    for (const candidate of accessorCandidates(name)) {
      try {
        const found = db.$primaryKey(candidate)
        if (found.length) { key = found; break }
      } catch { /* not this spelling */ }
    }
    byName.set(name, key)
    return key
  }

  /**
   * A row this service can NAME with one value, or a refusal saying why not.
   *
   * `idField` is the whole of how a service addresses a row — get, update,
   * patch, remove, restore and every bulk write build their `where` from it —
   * so a column that does not identify a row is a FILTER wearing an identity's
   * name. On a tuple-keyed model that is a patch by one member writing every
   * row that shares it, answering the first and reporting one (`FJS-D238`).
   *
   * The escape is a column the app NAMED that is outside the key — a `@unique`
   * slug it addresses rows by — because that is the author saying what
   * identifies a row rather than this layer inferring it. The default `id` on a
   * model that has no `id` column is refused for the same reason a key member
   * is: neither one names a row.
   *
   * Reads that FILTER and creates are untouched. What is refused is naming.
   */
  function assertNameable(ctx: ServiceContext): void {
    const key = primaryKeyOf(ctx)
    if (key.length < 2) return
    if (declaredIdField !== undefined && !key.includes(declaredIdField)) return
    throw new BadRequest(
      `${modelLabel(ctx)} is keyed by (${key.join(', ')}), so one value cannot name a row. ` +
      `A read can filter — ?${key.map(k => `${k}=…`).join('&')} — and a write cannot: ` +
      `this service addresses a row by one column. Give the service a custom method that ` +
      `takes the whole key, or name a unique column of its own with idField.`)
  }

  function getTable(ctx: ServiceContext): LitestoneTable {
    const baseDb = callDb(ctx) as LitestoneClient | undefined

    if (!baseDb) {
      throw new Error(
        `No Litestone db client on this call ($.db) — ` +
        `ensure withLitestoneDb is in your app around hooks`
      )
    }

    const SCOPED_KEY = '__litestoneScopedDb'
    if (!ctx.locals[SCOPED_KEY]) {
      // Redundant when withLitestoneDb installed the scoping (which
      // createApp({ db }) now does automatically) — $setAuth on an already
      // scoped client returns an equivalent one. Kept so a hand-wired app that
      // seeds its own client still gets scoping.
      //
      // $setAuth is guarded so plain (non-litestone) clients — adapted by
      // the service base — pass through without per-user scoping.
      // `in` before `typeof`: a system client has no `$setAuth`, and a Litestone
      // client THROWS on a property it lacks, so a hook that put `asSystem()`
      // on `$.db` — having graded the caller itself — made every
      // derived CRUD verb a 500. Such a client is used as the hook left it.
      const scopedDb: LitestoneClient = ctx.user && '$setAuth' in baseDb && typeof baseDb.$setAuth === 'function'
        ? baseDb.$setAuth(toDataPrincipal(ctx.user))
        : baseDb

      // The query tap is NOT installed here. `$tapQuery` lives on the ROOT
      // client only, and reading it off a `$setAuth` proxy is not a miss — a
      // Litestone client THROWS on an unknown property, so
      // `typeof scopedDb.$tapQuery` was a throwing expression that turned every
      // AUTHENTICATED call into a 500 the moment anything registered a
      // telemetry listener, which the devtools console does four times
      // (`FJS-673`). Anonymous callers hold the root client and were fine, so
      // 1733 green tests never crossed the two. `installQueryTelemetry` taps
      // the root once and reads the call in scope for attribution.
      ctx.locals[SCOPED_KEY] = scopedDb
    }

    const scopedDb = ctx.locals[SCOPED_KEY] as LitestoneClient

    // Resolve the accessor against the client, literal spelling first.
    // `model` omitted → fall back to the service name, which the autoloader
    // derived from the filename ('posts.service.ts' → 'posts' → db.post).
    const candidates = accessorCandidates(model ?? ctx.service)
    // `in` first: a Litestone client's `has` trap answers a miss without the
    // Error its `get` trap builds, and the literal spelling misses on every
    // call to a service that names its model `Item` (`FJS-2992`). A client
    // whose `in` says no for everything still reaches the probe below.
    for (const candidate of candidates) {
      let present = false
      try { present = candidate in scopedDb } catch { break }
      if (!present) continue
      let table: LitestoneTable | undefined
      try { table = scopedDb[candidate] as LitestoneTable | undefined } catch { continue }
      if (table) return table
    }
    for (const candidate of candidates) {
      // Probing must not assume a miss is quiet. A real Litestone client is a
      // Proxy that THROWS on an unknown accessor ('"posts" is not a table in
      // this schema') rather than returning undefined, so reading the plural
      // candidate first would abort before the singular one was ever tried —
      // the resolution order would work against plain objects and fail against
      // every real client. Catch and continue to the next spelling.
      let table: LitestoneTable | undefined
      try {
        table = scopedDb[candidate] as LitestoneTable | undefined
      } catch {
        continue
      }
      if (table) return table
    }

    // Name every spelling tried and everything on offer — the old message
    // repeated the name the caller already wrote and named no alternative,
    // which is the least useful moment to be terse.
    //
    // The try/catch is still here, but no longer for Litestone: its client used
    // to be a Proxy whose ownKeys trap returned `$setAuth` and `$db` twice, so
    // Object.keys() threw about proxy internals and buried this diagnostic
    // (`FJS-014`, fixed 2026-08-06 — all five traps dedupe now, pinned by tests).
    // What remains is that `db` is whatever the app handed to createApp, and a
    // stand-in that refuses to enumerate must not turn "your model name is
    // wrong" into a stack trace.
    let available: string[] = []
    try {
      // Prefer the schema: it says which accessors are MODELS. Enumerating the
      // client and dropping `$` names was the old approach and it could not tell
      // `post` from `sql`, `query` or `asSystem` — a list that offers `asSystem`
      // as a model name is worse than no list. It never showed, because the
      // enumeration threw before anyone read it.
      const models = (scopedDb as { $schema?: { models?: { name: string }[] } })?.$schema?.models
      const declared = Array.isArray(models)
        ? new Set(models.map(m => m.name.charAt(0).toLowerCase() + m.name.slice(1)))
        : null
      available = Object.keys(scopedDb)
        .filter(k => !k.startsWith('$') && k !== 'constructor')
        // Keep a key only if it IS a declared model. Invariant 2 fixes the
        // accessor as the model name with a lowercase first letter, so this is
        // an exact test rather than a guess about which names look like tables.
        .filter(k => declared === null || declared.has(k))
        .sort()
    } catch { /* client won't enumerate — the rest of the message still helps */ }

    throw new Error(
      `Litestone model '${candidates.join("' / '")}' not found on db client` +
      (model ? '' : ` (derived from service '${ctx.service}')`) +
      (available.length ? `. Available: ${available.join(', ')}` : '') +
      `. Model names are PascalCase singular, so 'model Post' is reached as 'post'.`
    )
  }

  // The scoped client getTable cached, so the transaction runs as the caller.
  // A client with no $transaction (a plain adapter) writes as it did, row by row.
  function transactionOf(ctx: ServiceContext): <T>(fn: () => Promise<T>) => Promise<T> {
    const db = ctx.locals['__litestoneScopedDb'] as LitestoneClient | undefined
    return db && '$transaction' in db
      ? fn => db.$transaction(() => fn())
      : fn => fn()
  }

  async function restoreImpl(ctx: ServiceContext): Promise<unknown> {
    const table = getTable(ctx)
    const q     = parseListQuery(ctx.query,...pageOf(ctx), ctx.directives)

    // By id it answers the row or a 404, as remove does. Litestone answers an
    // array for any where, so a by-id restore used to hand back `[row]` where
    // the client types a row, and `[]` for an id that was never deleted — a
    // 200 for an Undo that brought nothing back (`FJS-1584`).
    if (ctx.id) {
      assertNameable(ctx)
      const where = { ...andWhere(q.where), [idField]: ctx.id }
      const [row] = await table.restore({ where }) as unknown[]
      if (!row) throw new NotFound(`${modelLabel(ctx)} with ${idField}=${ctx.id} is not deleted`)
      return row
    }

    ensureBulkAllowed('restore')
    // `restore` already takes a multi-row where and answers the rows, so this
    // needs no per-row loop — and unlike patch/remove there is nothing for the
    // loop to enforce. It called restoreMany, which a Litestone table does not
    // have: every filtered restore was a 500 naming the missing function, on
    // every service, since the method was written.
    return table.restore({ where: q.where })
  }

  // The custom fields this caller's workspace declared on an @@extensible model
  // (`FJS-D487`). It reads through the caller's own client, so the declaring
  // model's @@gate and policies grade it as they would a direct read, and the
  // scope to THIS model is litestone's — a plain find over the declaring table
  // answers another model's keys with nothing failing.
  async function declaredFieldsImpl(ctx: ServiceContext): Promise<unknown> {
    const table = getTable(ctx)
    if (typeof table.$declaredFields !== 'function')
      throw new NotFound(`${modelLabel(ctx)} declares no @@extensible fields`)
    try {
      return await table.$declaredFields()
    } catch (err) {
      // Litestone names a model with no @@extensible by a capability error,
      // which is a 500 to a caller who only asked the wrong model.
      if ((err as Error)?.name === 'CapabilityNotDeclaredError')
        throw new NotFound(`${modelLabel(ctx)} declares no @@extensible fields`)
      throw err
    }
  }

  function softDeleteFilter(): Record<string, unknown> {
    return softDelete ? { [softDelete]: null } : {}
  }

  /**
   * The `softDelete:` option's removal. It is a DELETE to the schema, so on a
   * Litestone client it goes through `remove`, which grades it at the delete
   * gate and `@@allow(delete)`; as an `update` it was graded as a patch, so a
   * caller the delete rules refuse removed the row (`FJS-D923`'s shape). A
   * plain client has no gate, and its `remove` is a hard delete.
   */
  function stampRemoved(
    ctx: ServiceContext, table: LitestoneTable, where: Record<string, unknown>, at: string,
    flags: Record<string, unknown> = {},
  ): Promise<unknown> {
    const db     = callClient(ctx)
    const stamp  = { [softDelete as string]: at }
    const graded = !!db && '$checkWrite' in db
    return graded
      ? table.remove({ where, stamp, ...flags })
      : table.update({ where, data: stamp, ...flags })
  }

  /**
   * The same filter, and the one directive that lifts it on a WRITE.
   *
   * Every read passes `$withDeleted` through and no write did, so the escape
   * hatch a `SoftDeletedUniqueError` points AT was unreachable through a
   * service (`FJS-523`). That 409 says a caller's value is held by a row they
   * cannot see, and litestone's documented way out is to move the value aside —
   * `update({ …, withDeleted: true })` — which is this.
   */
  function writeWhere(q: { withDeleted?: boolean }): Record<string, unknown> {
    return q.withDeleted ? {} : softDeleteFilter()
  }

  /**
   * `$withTemplates` / `$onlyTemplates` on a write BY ID. Litestone excludes a
   * template from writes as from reads and takes the same two flags to reach
   * one, so a by-id write that drops them answers 404 for a template the same
   * caller just read — a template screen could list its rows and save none.
   */
  function templateArgs(q: { withTemplates?: boolean, onlyTemplates?: boolean }): Record<string, unknown> {
    return {
      ...(q.withTemplates ? { withTemplates: true } : {}),
      ...(q.onlyTemplates ? { onlyTemplates: true } : {}),
    }
  }

  /**
   * What a write by id that matched no row answers.
   *
   * Litestone answers null for a row the row policy hides and for one it lets
   * the caller read and not change, so a no-existence-oracle null is all the
   * write has. A 404 for the second is a lie to a screen that is drawing the
   * row (`FJS-1750`). The caller's own read says which: a row they cannot read
   * is 404, and one they can is refused by name, which tells them nothing they
   * were not already looking at.
   */
  async function missOrRefused(
    ctx: ServiceContext, table: LitestoneTable, where: Record<string, unknown>,
    q: { withDeleted?: boolean, withTemplates?: boolean, onlyTemplates?: boolean },
    verb: string,
  ): Promise<never> {
    throw await writeRefusal(ctx, table, ctx.id, where, q, verb)
      ?? new NotFound(`${modelLabel(ctx)} with ${idField}=${ctx.id} not found`)
  }

  /** The 403 for a row the caller can read and not write, or null for one they cannot read. */
  async function writeRefusal(
    ctx: ServiceContext, table: LitestoneTable, id: unknown, where: Record<string, unknown>,
    q: { withDeleted?: boolean, withTemplates?: boolean, onlyTemplates?: boolean },
    verb: string,
  ): Promise<Forbidden | null> {
    const readable = await table.findFirst({
      where, ...(q.withDeleted ? { withDeleted: true } : {}), ...templateArgs(q),
    })
    if (readable == null) return null
    const authored = await authoredRefusal(ctx, readable as Record<string, unknown>, verb === 'remove' ? 'delete' : 'update')
    return new Forbidden(authored ?? `${modelLabel(ctx)} with ${idField}=${id} is not one you may ${verb}`)
  }

  /**
   * The sentence the schema wrote for the policy that refused this caller's
   * write to a row they can already read (`FJS-3129`). Litestone's update
   * answers a bare null for it, so the reason is asked of `$checkWrite` against
   * the stored row. Absent where the rule carries no message, where the verdict
   * is `ok` (the write was refused for another reason), or where the client
   * cannot answer — the caller then gets the generic refusal.
   */
  async function authoredRefusal(
    ctx: ServiceContext, row: Record<string, unknown>, op: 'update' | 'delete',
  ): Promise<string | undefined> {
    const db = ctx.locals['__litestoneScopedDb'] as LitestoneClientApi | undefined
    if (!db || !('$checkWrite' in db)) return undefined
    const accessor = accessorIfModel(db, model ?? ctx.service)
    if (!accessor) return undefined
    try {
      const v = await db.$checkWrite!(accessor, op, row, op === 'update' && ctx.data && !Array.isArray(ctx.data) ? ctx.data as Record<string, unknown> : null)
      return v.ok ? undefined : v.message
    } catch {
      return undefined
    }
  }

  /**
   * `$can` (`FJS-D2283`): each row the read returned answers `_can = { update,
   * remove, moves }`, graded as the caller by the Data boundary's own graders.
   * The browser holds the gate and not the row policy, so without it a screen
   * offers Edit on a row the PATCH refuses (`FJS-2997`).
   *
   * Graded against the STORED row: a `$select` that dropped a column a policy
   * reads would answer a refusal for a row the caller may change. Undecidable
   * is permissive, as `transitions()` is — hiding a button that works is the
   * worse failure, and the write is graded regardless.
   */
  async function withCan<T>(
    ctx: ServiceContext, table: LitestoneTable, q: ParsedQuery, answer: T, rows: unknown[],
  ): Promise<T> {
    if (!q.can) return answer
    const held = rows.filter((r): r is Record<string, unknown> =>
      r != null && typeof r === 'object' && (r as Record<string, unknown>)[idField] != null)
    if (!held.length) return answer

    const db       = ctx.locals['__litestoneScopedDb'] as LitestoneClientApi | undefined
    const accessor = db && '$checkWrite' in db ? accessorIfModel(db, model ?? ctx.service) : undefined
    const stored   = q.select ? await storedRows(table, q, held) : null

    const allows = async (op: 'update' | 'delete', row: Record<string, unknown>) => {
      if (!db || !accessor) return true
      try { return (await db.$checkWrite!(accessor, op, row, null)).ok }
      catch { return true }
    }
    for (const row of held) {
      const full = stored?.get(row[idField]) ?? row
      const moves: Record<string, { allowed: boolean, refusedBy: string | null }> = {}
      for (const m of await table.transitions?.(full) ?? []) moves[m.name] = { allowed: m.allowed, refusedBy: m.refusedBy }
      row._can = { update: await allows('update', full), remove: await allows('delete', full), moves }
    }
    return answer
  }

  // One read of the rows a narrowed read returned, whole, under the same
  // visibility flags, so a soft-deleted or templated row is found again.
  async function storedRows(
    table: LitestoneTable, q: ParsedQuery, rows: Record<string, unknown>[],
  ): Promise<Map<unknown, Record<string, unknown>>> {
    const args: Record<string, unknown> = { where: { [idField]: { in: rows.map(r => r[idField]) } } }
    if (q.withDeleted)   args.withDeleted   = true
    if (q.onlyDeleted)   args.onlyDeleted   = true
    if (q.withTemplates) args.withTemplates = true
    if (q.onlyTemplates) args.onlyTemplates = true
    if (q.withExpired)   args.withExpired   = true
    if (q.onlyExpired)   args.onlyExpired   = true
    if (q.asOf)          args.asOf          = q.asOf
    const full = await table.findMany(args) as Record<string, unknown>[]
    return new Map(full.map(r => [r[idField], r]))
  }

  /**
   * The `@system` columns a hook on this call said the APPLICATION is supplying.
   *
   * `ctx.system.add('slots')` in a hook; `system: [...]` on the litestone call,
   * which keeps the gate, the row policies, soft-delete and the audit actor
   * where `asSystem()` drops all four (`FJS-644`). Absent on a call that named
   * none, so nothing reaches the boundary that did not have to.
   *
   * One reader per write ARG — five of them, enumerated because the argument
   * objects are built differently. What is not enumerated is the rule.
   */
  function systemFields(ctx: ServiceContext): string[] | undefined {
    return ctx.system?.size ? [...ctx.system] : undefined
  }

  // ── A claimed mirror's writes ──────────────────────────────────────────
  //
  // The Provider is the system of record, so a write lands there first and
  // here second: the caller's gate and hooks have run, the forward sends as
  // the caller (a per-caller target spends their own credential), and the row
  // the Provider answers is upserted by the mirror key as the system — the
  // socket's echo of the same write then matches that row and changes nothing.
  // The answer is re-read through the caller's client, so they get the row as
  // they may read it.
  //
  // A write names one row: each is a call to the Provider, and a bulk patch of
  // a thousand rows is a thousand of them under one request.

  const providerOf = (m: ClaimedMirror) => `${m.forward.provider} ${m.forward.model}`

  // Only create reads an array body as rows. A patch or update carries ONE
  // payload, and an array handed to `table.update` has no column names in it:
  // it wrote nothing and answered 200, with validation's rejects left parked.
  function refuseArrayBody(ctx: ServiceContext, verb: 'update' | 'patch'): void {
    if (Array.isArray(ctx.data))
      throw new BadRequest(
        `${verb} takes one object of changes, not an array. Send the object itself` +
        `${verb === 'patch' ? '; a filtered patch applies it to every matched row' : ''}.`)
  }

  function refuseBulkMirror(ctx: ServiceContext, m: ClaimedMirror, verb: string): void {
    if (Array.isArray(ctx.data) || (verb !== 'create' && !ctx.id))
      throw new BadRequest(
        `${modelLabel(ctx)} is mirrored from ${m.forward.provider}, so a ${verb} names one row — ` +
        `each is a call to ${m.forward.provider}. Send one request per row.`)
  }

  // A `@local` column the caller named (a `starred` beside mirrored ones) is
  // the app's own and the Provider never saw it, so it is written here through
  // the caller's client, under their policies, rather than dropped with a 2xx.
  // The key leaves the update half: it is `@immutable`, and a row it already
  // matched has it.
  async function landMirrored(ctx: ServiceContext, m: ClaimedMirror, row: Record<string, unknown>): Promise<unknown> {
    const value = row[m.key]
    if (value === undefined || value === null)
      throw new BadGateway(`${providerOf(m)}: the Provider's answer parsed to a row with no ${m.key}`)
    const db = callClient(ctx) as Record<string, unknown>
    const sys = ('asSystem' in db ? (db.asSystem as () => Record<string, LitestoneTable>)() : db)[m.accessor] as LitestoneTable
const columns = writableColumns(db, m.accessor)
    const data = columns ? Object.fromEntries(Object.entries(row).filter(([k]) => columns.has(k))) : row
    const { [m.key]: _key, ...changed } = data
    await sys.upsert({ where: { [m.key]: value }, create: data, update: changed })
    const input = ctx.data && typeof ctx.data === 'object' ? ctx.data as Record<string, unknown> : {}
    const locals = localColumns(db, m.accessor)
    const local = Object.fromEntries(Object.entries(input).filter(([k]) => locals.has(k)))
    if (Object.keys(local).length) {
      const sysLocal = systemFields(ctx)
      await getTable(ctx).update({ where: { [m.key]: value }, data: local, ...(sysLocal ? { system: sysLocal } : {}) })
    }
    return getTable(ctx).findUnique({ where: { [m.key]: value } })
  }

  // The app's own write policies, asked before the send: the row lands as the
  // system, which grades none, so a Provider laxer than the schema would land
  // a write the schema refuses (`FJS-3147`). A refusal names the verb the way
  // `missOrRefused` does; the caller has already been shown the row.
  async function refuseUnwritable(
    ctx: ServiceContext, m: ClaimedMirror, op: 'create' | 'update' | 'delete',
    row: Record<string, unknown>, changes?: Record<string, unknown>,
  ): Promise<void> {
    // No guard: a client that answered `$mirrorKey` answers this.
    const v = await (callClient(ctx) as LitestoneClientApi).$checkWrite!(m.accessor, op, row, changes)
    if (v.ok) return
    throw new Forbidden(v.message ?? (op === 'create'
      ? `${modelLabel(ctx)}: this is not one you may create`
      : `${modelLabel(ctx)} with ${idField}=${ctx.id} is not one you may ${op === 'delete' ? 'remove' : 'update'}`))
  }

  async function currentMirrored(ctx: ServiceContext): Promise<Record<string, unknown>> {
    assertNameable(ctx)
    const row = await getTable(ctx).findUnique({ where: { [idField]: ctx.id } }) as Record<string, unknown> | null
    if (!row) throw new NotFound(`${modelLabel(ctx)} with ${idField}=${ctx.id} not found`)
    return row
  }

  async function forwardCreate(ctx: ServiceContext, m: ClaimedMirror): Promise<unknown> {
    refuseBulkMirror(ctx, m, 'create')
    await refuseUnwritable(ctx, m, 'create', ctx.data as Record<string, unknown>)
    const row = await m.forward.create!(ctx.data)
    if (!row) throw new BadGateway(`${providerOf(m)}: the Provider answered a create with nothing the claim reads as a row`)
    const landed = await landMirrored(ctx, m, row)
    if (landed != null) return landed
    // A read policy through a relation the sync fills later (a private channel
    // readable by its membership) hides the row just landed. The write
    // happened, so the answer is the key alone and the client re-reads once the
    // sync lands (FJS-D1305). The key alone is no row to announce; the system
    // write above announces the landed row, graded per recipient.
    ctx.statusCode = 202
    ctx.dispatch   = false
    return { [m.key]: row[m.key] }
  }

  async function forwardUpdate(ctx: ServiceContext, m: ClaimedMirror, verb: 'update' | 'patch'): Promise<unknown> {
    refuseBulkMirror(ctx, m, verb)
    const current = await currentMirrored(ctx)
    await refuseUnwritable(ctx, m, 'update', current, ctx.data as Record<string, unknown>)
    const row = await m.forward.update!(String(current[m.key]), ctx.data)
    // No row in the answer: the Provider took the write and the sync brings it.
    return row ? landMirrored(ctx, m, row) : current
  }

  async function forwardRemove(ctx: ServiceContext, m: ClaimedMirror): Promise<unknown> {
    refuseBulkMirror(ctx, m, 'remove')
    const current = await currentMirrored(ctx)
    await refuseUnwritable(ctx, m, 'delete', current)
    const row = await m.forward.remove!(String(current[m.key]))
    // A Provider that soft-deletes answers the row with its deletion stamped;
    // one answering a bare OK is gone there, so it goes here.
    if (row) await landMirrored(ctx, m, row)
    else {
      const db = callClient(ctx) as Record<string, unknown>
      const sys =('asSystem' in db ? (db.asSystem as () => Record<string, LitestoneTable>)() : db)[m.accessor] as LitestoneTable
      await sys.remove({ where: { [m.key]: current[m.key] } })
    }
    return current
  }

  /**
   * `remove` is the one write the directive does NOT lift, and it says so.
   *
   * Against an already-deleted row the only action left is to stop keeping it,
   * which is a hard delete — the one write that defeats `@@softDelete`. A
   * directive on the ordinary DELETE would hand that to every caller who may
   * remove a row, with no separate permission to grade and no way back, so
   * what a model declares recoverable would be recoverable until somebody put
   * six characters on a URL.
   *
   * It refused already; it refused by 404ing about a row that is plainly
   * there, which reads as the row being gone rather than as the directive
   * being declined. The refusal names the flag and the way out instead.
   *
   * Graded on the REQUEST and never on the row's state: the same call must not
   * succeed or refuse depending on whether the row happens to be deleted.
   */
  function refuseHardDelete(ctx: ServiceContext, q: { withDeleted?: boolean }): void {
    if (!q.withDeleted) return
    if (!softDelete && !modelSoftDeletes(callDb(ctx), model ?? ctx.service)) return
    throw new BadRequest(
      `$withDeleted is not honored on remove. Removing a row on a soft-deleting model ` +
      `stamps it; destroying one is not something a directive turns on. To free a @unique ` +
      `value a deleted row still holds, move the value aside with PATCH ?$withDeleted=true.`
    )
  }

  function ensureBulkAllowed(op: string): void {
    if (!allowBulk) {
      throw new BadRequest(
        `Bulk ${op} is disabled on this service (set allowBulk: true to enable)`
      )
    }
  }

  /**
   * A filtered write with nothing in the filter is the whole table.
   *
   * `DELETE /orders` and `PATCH /orders` are one query parameter away from
   * their scoped forms, and a filter that arrives empty — a client that built
   * its query string from a variable, a form that submitted nothing — is
   * indistinguishable from one nobody wrote. Litestone reads the empty `where`
   * as *every row, deliberately*, which is the right answer for `truncate` and
   * the wrong one for a request.
   *
   * Asked of `q.where` BEFORE `softDeleteFilter()` is merged in, or the
   * framework's own clause counts as the caller's filter and the guard never
   * fires on a `@@softDelete` model.
   *
   * `restore` is deliberately outside this: it un-deletes, the way back is to
   * remove again, and strictness follows what a mistake destroys.
   */
  function ensureFiltered(op: string, where: Record<string, unknown>): void {
    if (namesCondition(where)) return
    throw new BadRequest(
      `Bulk ${op} with no filter conditions is not allowed — an empty filter is every row ` +
      `in the table. Provide at least one query parameter to scope it` +
      (op === 'patch' ? `, or patch one row by id.` : `, or delete one row by id.`)
    )
  }

  // ─── Filtered bulk writes ─────────────────────────────────────────────────
  //
  // A bulk patch or remove selects its rows and then writes them ONE AT A TIME,
  // for the same reason bulk create does: partial success needs a per-row
  // outcome, and `updateMany`/`removeMany` answer `{ count }`.
  //
  // The rest of the reason is enforcement. Litestone does not run `@@transitions`
  // on `updateMany` — deliberately, as a power tool whose caller "takes
  // responsibility", and its own note says to loop `update()` where transition
  // safety matters. Junction is that caller and had not: `PATCH /orders/1` was
  // refused by the state machine and `PATCH /orders?status=draft` was not, for
  // the identical move (`FJS-044`). `@version` went the same way — bumped on a
  // bulk write, never required — so optimistic concurrency was off for exactly
  // the writes that touch the most rows. Both are properties of `update()`, so
  // both come back by calling it.
  //
  // Two consequences worth stating rather than discovering:
  //
  //   • **No atomicity.** Same trade as bulk create — a failure leaves earlier
  //     rows written. `transactional:` on the service is how a caller gets
  //     all-or-nothing back, at the cost of partial success.
  //   • **Only rows the caller can READ are touched.** Selecting the targets
  //     applies the read policy; the write then applies the update/delete one.
  //     A row updatable but unreadable was reached by `updateMany` and is not
  //     reached now.
  async function bulkByRow(
    ctx:   ServiceContext,
    op:    'patch' | 'remove',
    table: LitestoneTable,
    where: Record<string, unknown>,
    apply: (id: unknown, version: Record<string, unknown>) => Promise<unknown>
  ): Promise<unknown> {
    // A filtered write never names a row from outside, and it still reaches
    // one row at a time BY `idField` — so on a tuple-keyed model each apply()
    // writes every sibling sharing the column and the envelope reports the
    // rows it selected rather than the rows it wrote.
    assertNameable(ctx)

    const matched = await table.count({ where })
    if (matched > bulkMax) {
      throw new BadRequest(
        `Bulk ${op} matched ${matched} rows, above this service's limit of ${bulkMax}. ` +
        `A filtered bulk write runs one statement per row, so the limit is what stops one ` +
        `request holding the write lock for the length of the table. Narrow the filter, ` +
        `or raise bulkMax on the service.`
      )
    }
    // The count filed a refused read already, and a second read files a second.
    if (matched === 0) return { data: [], total: 0, errors: [] }

    const versionField = await modelVersionField(callDb(ctx), model ?? ctx.service)

    const select: Record<string, unknown> = { [idField]: true }
    if (versionField) select[versionField] = true

    const targets = await table.findMany({ where, select }) as Record<string, unknown>[]

    // Not seeded from ctx.locals[BULK_FAILURES]: a filtered write carries ONE
    // payload, so validation validates it once and throws rather than parking
    // anything. Only bulk create has rows to partition.
    const data:   unknown[]     = []
    const errors: BulkFailure[] = []

    for (const target of targets) {
      const id = target[idField]
      try {
        // The version travels from the row just selected, which is what makes
        // this a read-modify-write rather than a blind one: a row that moved
        // between the select and the update is a VersionConflictError in
        // `errors`, not a silent overwrite.
        const row = await apply(id, versionField ? { [versionField]: target[versionField] } : {})
        if (row) data.push(row)
        else {
          // Null for a row the write policy refused, which by id is a 403. A row
          // no longer readable is gone or written out of sight, not refused.
          const refused = await writeRefusal(ctx, table, id, { [idField]: id, ...softDeleteFilter() }, {}, op === 'remove' ? 'remove' : 'change')
          if (refused) errors.push(toBulkFailure({ [idField]: id }, refused))
        }
      } catch (err) {
        errors.push(toBulkFailure({ [idField]: id }, err))
      }
    }

    // Shape recognized by wrapResult → a list envelope carrying errors.
    return { data, total: data.length, errors }
  }

  return {
    async find(ctx: ServiceContext): Promise<unknown> {
      const table = getTable(ctx)
      const q     = parseListQuery(ctx.query,...pageOf(ctx), ctx.directives)
      const where = { ...q.where, ...softDeleteFilter() }

      // FTS5 search path — routes to table.search() when $search is present.
      // Only works on models with @@fts; below that a Litestone client refuses
      // by name with a 400 (CapabilityNotDeclaredError), naming the attribute.
      //
      // `search()` answers the ROWS, ranked — it has no count to give, and this
      // destructured `{ rows, total }` off the array, so a search that matched
      // answered `{"limit":20,"offset":0}`: no data, no total, 200. The same
      // shape as the `restoreMany` that never existed (FJS-245) — a declared
      // method type nothing executes. The envelope owes a total, so the count
      // is a second, id-only pass, skipped when the first page is short enough
      // to BE the total.
      if (q.search) {
        refuseRecursive(q.recursive, '$search', ctx)
        const args: Record<string, unknown> = {
          where,
          limit:  q.limit,
          offset: q.offset,
        }
        if (q.orderBy)       args.orderBy       = q.orderBy
        if (q.select)        args.select        = q.select
        if (q.include)       args.include       = q.include
        if (q.withDeleted)   args.withDeleted   = true
        if (q.onlyDeleted)   args.onlyDeleted   = true
        if (q.withTemplates) args.withTemplates = true
        if (q.onlyTemplates) args.onlyTemplates = true
        if (q.withExpired)   args.withExpired   = true
        if (q.onlyExpired)   args.onlyExpired   = true
        if (q.asOf)          args.asOf          = q.asOf

        if (q.total === false) {
          const fetched = await table.search(q.search, { ...args, limit: q.limit + 1 })
          const more    = fetched.length > q.limit
          const data    = more ? fetched.slice(0, q.limit) : fetched
          return withCan(ctx, table, q, { total: null, limit: q.limit, offset: q.offset, data, hasMore: more }, data)
        }

        const rows  = await table.search(q.search, args)
        const total = (!q.offset && rows.length < q.limit)
          ? rows.length
          : (await table.search(q.search, {
              ...args, limit: null, offset: 0, include: undefined,
              select: { [idField]: true },
            })).length

        return withCan(ctx, table, q, { total, limit: q.limit, offset: q.offset, data: rows }, rows)
      }

      const args: Record<string, unknown> = {
        where,
        limit:  q.limit,
        offset: q.offset,
      }
      if (q.orderBy)     args.orderBy     = q.orderBy
      if (q.select)      args.select      = q.select
      if (q.include)     args.include     = q.include
      if (q.withDeleted)   args.withDeleted   = true
      if (q.onlyDeleted)   args.onlyDeleted   = true
      if (q.withTemplates) args.withTemplates = true
      if (q.onlyTemplates) args.onlyTemplates = true
      if (q.withExpired)   args.withExpired   = true
      if (q.onlyExpired)   args.onlyExpired   = true
      if (q.asOf)          args.asOf          = q.asOf

      // A tree read has no default page: the page is `maxDepth`. A stated
      // `$limit`/`$offset` still reaches Litestone, which refuses it under
      // `nested`. The envelope answers `total = data.length`.
      if (q.recursive) {
        if (q.after) refuseRecursive(q.recursive, '$after', ctx)
        const stated = (ctx.directives ?? {}) as Record<string, unknown>
        if (stated.limit  == null) delete args.limit
        if (stated.offset == null) delete args.offset
        args.recursive = q.recursive
        const rows = await table.findMany(args) as unknown[]
        return withCan(ctx, table, q, { total: rows.length, data: rows }, rows)
      }

      // The window (`FJS-D145`) — a caller asking `$after` is growing a
      // window rather than stepping to a page. Both paths are `findWindow`'s,
      // because a service that assembles its own query answers the same two.
      const window = await findWindow(table, args, q.after, modelLabel(ctx), q.total !== false)
      return withCan(ctx, table, q, window, window.data)
    },

    /**
     * Counts, sums and groups — `find`'s twin (`FJS-D226`).
     *
     * One verb for both shapes, dispatching on `by` the way litestone's own
     * `query()` does. Every rule that guards a read guards this: the gate, the
     * row policy, soft-delete, templates and the global filter are all `on` for
     * `aggregate` and `groupBy` at the Data boundary, and `ctx.query` is merged
     * into the where by `parseAggregate`, so a hook that narrows a read narrows
     * this too.
     */
    async aggregate(ctx: ServiceContext): Promise<unknown> {
      const table = getTable(ctx)
      refuseRecursive(ctx.directives?.recursive, 'a count or an aggregate', ctx)
      const args  = parseAggregate(ctx.data, ctx.query, ...pageOf(ctx), ctx.directives)
      const by    = args.by as unknown[] | undefined

      args.where = { ...(args.where as Record<string, unknown>), ...softDeleteFilter() }

      // A page of groups says whether it was cut, as a page of rows does: a
      // screen that reads the first page as all of them prints a figure that is
      // wrong and ordinary (FJS-2051). One group past the page answers hasMore;
      // `total` stays absent because litestone has no count of groups, and
      // reporting the page length as one is what makes a capped list look whole.
      if (Array.isArray(by) && by.length) {
        const limit  = args.limit  as number
        const offset = args.offset as number
        const groups = await table.groupBy({ ...args, limit: limit + 1 })
        return list(ctx.service, groups.slice(0, limit), {
          limit, offset, hasMore: groups.length > limit,
        })
      }

      // An aggregate over the whole selection answers ONE row, so a limit and
      // an offset mean nothing to it and litestone refuses what it does not
      // take. `by` is what makes them meaningful.
      delete args.by
      delete args.limit
      delete args.offset
      delete args.having
      delete args.orderBy
      delete args.interval
      delete args.fillGaps
      delete args.timeZone
      return await table.aggregate(args)
    },

    async get(ctx: ServiceContext): Promise<unknown> {
      const table = getTable(ctx)
      const q     = parseListQuery(ctx.query,1, 1, ctx.directives)
      refuseRecursive(q.recursive, 'a read of one row', ctx)

      if (ctx.id) {
        // A URL segment is ONE value and this model's key is several. The list
        // works — litestone orders and pages a tuple-keyed model correctly as
        // of `FJS-694` — and naming one row does not: the failure it used to
        // give was the Data boundary's *Unknown field 'id' in where*, which
        // reads as the schema being wrong rather than as the request being
        // unanswerable.
        assertNameable(ctx)

        // The filters narrow the one row as they narrow the list, so a hook
        // that scopes reads through `ctx.query` scopes this read too and a
        // filter the row fails is a 404 (`FJS-1585`). Wrapped in AND so a
        // filter on the key itself cannot replace the id the URL named.
        const filtered = Object.keys(q.where).length > 0
        const where = filtered
          ? { AND: [q.where], [idField]: ctx.id, ...softDeleteFilter() }
          : { [idField]: ctx.id, ...softDeleteFilter() }
        const args: Record<string, unknown> = { where }
        if (q.select)      args.select      = q.select
        if (q.include)     args.include     = q.include
        if (q.withDeleted)   args.withDeleted   = true
        if (q.onlyDeleted)   args.onlyDeleted   = true
        if (q.withTemplates) args.withTemplates = true
        if (q.onlyTemplates) args.onlyTemplates = true
        if (q.withExpired)   args.withExpired   = true
        if (q.onlyExpired)   args.onlyExpired   = true
        if (q.asOf)          args.asOf          = q.asOf

        const record = await table.findUnique(args)
        if (!record) throw new NotFound(`${modelLabel(ctx)} with ${idField}=${ctx.id} not found`)
        return withCan(ctx, table, q, record, [record])
      }

      const args: Record<string, unknown> = {
        where: { ...q.where, ...softDeleteFilter() },
      }
      if (q.select)      args.select       = q.select
      if (q.include)     args.include      = q.include
      if (q.withDeleted)   args.withDeleted   = true
      if (q.onlyDeleted)   args.onlyDeleted   = true
      if (q.withTemplates) args.withTemplates = true
      if (q.onlyTemplates) args.onlyTemplates = true
      if (q.withExpired)   args.withExpired   = true
      if (q.onlyExpired)   args.onlyExpired   = true
      if (q.asOf)          args.asOf          = q.asOf

      // `$first` is `find` cut to one row, so what decides WHICH row comes first
      // is read as `find` reads it: the sort, the offset, the search, the cursor.
      if (q.orderBy) args.orderBy = q.orderBy
      let record: unknown
      if (q.search)      [record] = await table.search(q.search, { ...args, limit: 1, offset: q.offset })
      else if (q.after)  [record] = (await findWindow(table, { ...args, limit: 1 }, q.after, modelLabel(ctx))).data
      else if (q.offset) [record] = await table.findMany({ ...args, limit: 1, offset: q.offset }) as unknown[]
      else               record   = await table.findFirst(args)
      if (!record) throw new NotFound(`${modelLabel(ctx)} not found`)
      return withCan(ctx, table, q, record, [record])
    },

    async create(ctx: ServiceContext): Promise<unknown> {
      if (!ctx.data) throw new BadRequest('Request body is required')

      const mirrored = mirrorClaimFor(ctx, model)
      if (mirrored?.forward.create) return forwardCreate(ctx, mirrored)

      // Policy first, database second. This guard used to run after
      // getTable(), so a misconfigured db turned "bulk writes are disabled on
      // this service" — a 400 the caller can act on — into a 500 about a
      // missing client. Whether bulk is permitted has nothing to do with
      // whether a connection resolves.
      if (Array.isArray(ctx.data)) ensureBulkAllowed('create')

      const table = getTable(ctx)
      const q     = parseListQuery(ctx.query,1, 1, ctx.directives)

      if (Array.isArray(ctx.data)) {
        if (ctx.data.length > bulkMax) {
          throw new BadRequest(
            `Bulk create carried ${ctx.data.length} rows, above this service's limit of ${bulkMax}. ` +
            `A bulk create holds the write lock for the whole array, so the limit bounds how ` +
            `long one request keeps every other writer waiting. Send fewer rows per ` +
            `request, or raise bulkMax on the service.`
          )
        }

        // Partial success: ONE bad row does not reject the other forty-nine.
        // Successes land in `data`, failures in `errors` as { data, error }
        // pairs, so a caller can tell which row was rejected. Not
        // table.createMany(): it answers { count } with no records, so the
        // stamped fields (ids, defaults, @slug) could not be echoed.
        //
        // One transaction with a savepoint per row: a row that fails rolls
        // back alone, its held announcements with it, and the request pays
        // one WAL commit rather than one per row (FJS-D2193).
        // `transactional:` on the service makes any failure roll back the call.
        const sys = systemFields(ctx)
        const created:  unknown[] = []
        // Seeded with anything the validation hooks already rejected, so a
        // response reports EVERY failed row, not just the ones that reached
        // the database.
        const failures: BulkFailure[] =
          (ctx.locals[BULK_FAILURES] as BulkFailure[] | undefined) ?? []

        const inTransaction = transactionOf(ctx)
        await inTransaction(async () => {
          for (const row of ctx.data as unknown[]) {
            try {
              created.push(await inTransaction(() => table.create({
                data: row as Record<string, unknown>,
                ...(sys ? { system: sys } : {}),
              })))
            } catch (err) {
              failures.push(toBulkFailure(row, err))
            }
          }
        })

        // Shape recognized by wrapResult → a list envelope carrying errors.
        return { data: created, total: created.length, errors: failures }
      }

      const args: Record<string, unknown> = { data: ctx.data }
      if (q.select)  args.select  = q.select
      if (q.include) args.include = q.include
      const sysCreate = systemFields(ctx)
      if (sysCreate) args.system = sysCreate

      return table.create(args)
    },

    // update() — patch with an id REQUIRED, and no bulk path (`FJS-D179`).
    //
    // Not Feathers' full replace. The write is litestone's `table.update`, which
    // merges: a PUT stating only `title` leaves every column it did not name
    // where it was. What the id buys is that a REST client's PUT can never
    // become a bulk write, which patch's query path legitimately is.
    async update(ctx: ServiceContext): Promise<unknown> {
      if (!ctx.data) throw new BadRequest('Request body is required')
      if (!ctx.id)   throw new BadRequest('update() requires an id — use patch() for query-based writes')

      const mirrored = mirrorClaimFor(ctx, model)
      if (mirrored?.forward.update) return forwardUpdate(ctx, mirrored, 'update')
      refuseArrayBody(ctx, 'update')

      assertNameable(ctx)
      const table = getTable(ctx)
      const q     = parseListQuery(ctx.query,...pageOf(ctx), ctx.directives)

      if (softDelete && (ctx.data as Record<string, unknown>)[softDelete] !== undefined) {
        throw new BadRequest(`Cannot set ${softDelete} directly — use remove()`)
      }

      const where = { ...andWhere(q.where), [idField]: ctx.id, ...writeWhere(q) }

      // Single round trip: litestone's update() returns null when no row
      // matches — no need for a findUnique existence probe first (which
      // doubled the query count and was a TOCTOU race).
      const args: Record<string, unknown> = { where, data: ctx.data, ...templateArgs(q) }
      if (q.select)      args.select      = q.select
      if (q.include)     args.include     = q.include
      if (q.withDeleted) args.withDeleted = true
      if (q.withExpired) args.withExpired = true
      const sys = systemFields(ctx)
      if (sys) args.system = sys
      const updated = await table.update(args)
      if (!updated) return missOrRefused(ctx, table, where, q, 'change')
      return updated
    },

    async patch(ctx: ServiceContext): Promise<unknown> {
      if (!ctx.data) throw new BadRequest('Request body is required')

      const mirrored = mirrorClaimFor(ctx, model)
      if (mirrored?.forward.update) return forwardUpdate(ctx, mirrored, 'patch')
      refuseArrayBody(ctx, 'patch')

      const table = getTable(ctx)
      const q     = parseListQuery(ctx.query,...pageOf(ctx), ctx.directives)

      if (softDelete && (ctx.data as Record<string, unknown>)[softDelete] !== undefined) {
        throw new BadRequest(`Cannot set ${softDelete} directly — use remove()`)
      }

      if (ctx.id) {
        assertNameable(ctx)
        const where = { ...andWhere(q.where), [idField]: ctx.id, ...writeWhere(q) }

        // Single round trip — update() returns null when no row matches.
        const args: Record<string, unknown> = { where, data: ctx.data, ...templateArgs(q) }
        if (q.select)      args.select      = q.select
        if (q.include)     args.include     = q.include
        if (q.withDeleted) args.withDeleted = true
        if (q.withExpired) args.withExpired = true
        // The row the writer READ, for `@@sync(field)`'s per-column merge
        // (`FJS-D334`). Passed through untouched: it is untrusted input to a
        // comparison the Data boundary makes, never authority, and litestone
        // refuses it by name on a model that declares no `field` policy.
        if (ctx.base)      args.base        = ctx.base
        const sys = systemFields(ctx)
        if (sys) args.system = sys
        const updated = await table.update(args)
        if (!updated) return missOrRefused(ctx, table, where, q, 'change')
        return updated
      }

      ensureBulkAllowed('patch')

      // A base is ONE row, so it cannot be right for N of them — the same
      // reason a bulk patch refuses a stated `@version` just below, and it is
      // refused for the same reason rather than dropped: a merge that silently
      // did not happen reads exactly like one that found no conflict.
      if (ctx.base) throw new BadRequest(
        'A bulk patch cannot carry a base row — a base is the row ONE writer read, and it would ' +
        'describe every matched row but that one. Patch by id to merge, or drop it.')

      const versionField = await modelVersionField(callDb(ctx), model ?? ctx.service)
      if (versionField && versionField in (ctx.data as Record<string, unknown>)) {
        // One supplied version cannot be right for N rows: it would conflict on
        // every row but the one it was read from. bulkByRow reads each row's own.
        throw new BadRequest(
          `A bulk patch cannot carry ${versionField} — @version is per row, and one value ` +
          `would conflict on every row but one. Patch by id to use it, or drop it and let ` +
          `each row's own version be read.`
        )
      }

      // BY ID only, above. A bulk patch keeps the ordinary filter: `bulkByRow`
      // counts and selects its targets through `table.count`/`findMany`, which
      // apply litestone's own soft-delete filter, so widening the WHERE here
      // alone would match nothing and read as the directive being ignored.
      ensureFiltered('patch', q.where)

      const where = { ...q.where, ...softDeleteFilter() }
      const sysPatch = systemFields(ctx)
      return bulkByRow(ctx, 'patch', table, where, (id, version) =>
        table.update({
          where: { [idField]: id },
          data:  { ...(ctx.data as Record<string, unknown>), ...version },
          ...(sysPatch ? { system: sysPatch } : {}),
        })
      )
    },

    async remove(ctx: ServiceContext): Promise<unknown> {
      const mirrored = mirrorClaimFor(ctx, model)
      if (mirrored?.forward.remove) return forwardRemove(ctx, mirrored)

      const table = getTable(ctx)
      const q     = parseListQuery(ctx.query,...pageOf(ctx), ctx.directives)

      refuseHardDelete(ctx, q)

      if (ctx.id) {
        assertNameable(ctx)
        const where = { ...andWhere(q.where), [idField]: ctx.id, ...softDeleteFilter() }

        // Single round trip — update()/remove() return null when no row
        // matches, so the findUnique existence probe was pure overhead.
        if (softDelete) {
          const stamped = await stampRemoved(ctx, table, where, new Date().toISOString(), templateArgs(q))
          if (!stamped) return missOrRefused(ctx, table, where, q, 'remove')
          return stamped
        }

        const removed = await table.remove({ where, ...templateArgs(q) })
        if (!removed) return missOrRefused(ctx, table, where, q, 'remove')
        return removed
      }

      ensureBulkAllowed('remove')

      ensureFiltered('remove', q.where)

      const where = { ...q.where, ...softDeleteFilter() }

      if (softDelete) {
        // One stamp for the whole call, so a bulk soft-delete is one moment in
        // the data rather than a spread of them.
        const stamp = new Date().toISOString()
        return bulkByRow(ctx, 'remove', table, where, (id) =>
          stampRemoved(ctx, table, { [idField]: id }, stamp)
        )
      }

      return bulkByRow(ctx, 'remove', table, where, (id) =>
        table.remove({ where: { [idField]: id } })
      )
    },

    // restore() — complement to remove() for @@softDelete models.
    // Litestone's table.restore() unstamps the soft-delete column.
    // For Junction-side softDelete override models, this is a no-op
    // (those don't use Litestone's native restore).
    restore: restoreImpl,

    declaredFields: declaredFieldsImpl,
  }
}

// ─── Automatic schema validation ────────────────────────────────────────────
//
// A Litestone client carries its own parsed schema on `$schema`, so a service
// backed by one already knows its field rules — @length, @email, @gte and the
// rest. Making every service restate that by passing
// `schema: generateJsonSchema(db.$schema)` is boilerplate that silently loses
// validation when forgotten.
//
// This derives it instead. @frontierjs/litestone is a peer dependency, so the
// import is dynamic and its absence is tolerated — the same approach
// plugins/manifest already uses.

/**
 * Which document — litestone's property set is MODE-DEPENDENT, not just its
 * `required[]`. `create` omits `@id` and `@version`; `update` carries both.
 * Deriving one document and compiling every mode from it silently strips
 * whatever that mode was missing.
 */
type JsonSchemaMode = 'create' | 'update' | 'full'

// ─── What an adapter cache is keyed on ────────────────────────────────────
//
// Everything cached below is derived from the SCHEMA — the generated JSON
// Schema, the compiled validators, a model's column set, its `@version` column,
// its gate levels, whether it is row-scoped. None of it depends on who is
// asking.
//
// They were keyed on the CLIENT, and junction resolves a principal per request,
// so `$setAuth(user)` hands back a fresh proxy every time and every one of them
// missed on every call. Measured on the 188-model fixture: a create cost
// **7.38 ms** with a fresh principal and **0.49 ms** with one reused — 6.9 ms
// of rederivation per write, most of it `generateJsonSchema` (`FJS-777`).
//
// `$schema` is the parsed schema object and litestone shares it BY REFERENCE
// across every flavor — root, `$setAuth`, `asSystem`, `$scopedBy` all answer the
// same object — so it is the identity these caches always meant. Two clients
// over one schema share the entries, which is correct for exactly the same
// reason: what is cached is a fact about the schema.
//
// Falls back to the client itself where there is no `$schema` (a stand-in, a
// non-Litestone db), which is the behavior every one of these had before.
// Reading an unknown property off a Litestone client THROWS rather than
// answering undefined, so the probe is a throwing expression and is caught —
// the same trap `autoFilter` documents at its own `$checkWhere` probe.

// A non-object client cannot key a WeakMap at all, so it gets one shared entry
// rather than a crash. Nothing reaches here with one — every caller narrows
// first — and the alternative is a signature that lies about what it accepts.
const NO_CLIENT: object = Object.freeze({})

function schemaKey(client: unknown): object {
  if (!client || typeof client !== 'object') return NO_CLIENT
  let schema: unknown
  try { schema = (client as { $schema?: unknown }).$schema } catch { return client }
  return (schema && typeof schema === 'object') ? schema as object : client
}

const _jsonSchemaFor = new WeakMap<object, Map<JsonSchemaMode, Promise<LitestoneJsonSchema | null>>>()

let _warnedNoValidation = false
function _warnNoValidation(reason: string): void {
  if (_warnedNoValidation) return
  _warnedNoValidation = true
  console.warn(
    `[Junction] Schema validation is OFF. The database client carries a $schema, ` +
    `so field rules were expected to be derived from it — but @frontierjs/litestone ` +
    `could not be loaded: ${reason}. Services will accept unvalidated input. ` +
    `Install the peer dependency, or pass an explicit schema: to createService.`
  )
}

function _deriveJsonSchema(
  client: unknown,
  mode:   JsonSchemaMode = 'create',
): Promise<LitestoneJsonSchema | null> {
  const c = client as { $schema?: unknown } | null
  if (!c || typeof c !== 'object' || !c.$schema) return Promise.resolve(null)

  const key = schemaKey(c)
  let byMode = _jsonSchemaFor.get(key)
  if (!byMode) { byMode = new Map(); _jsonSchemaFor.set(key, byMode) }

  const cached = byMode.get(mode)
  if (cached) return cached

  const p = (async () => {
    try {
      // Asserted onto a one-property shape before, which is both a cast the
      // compiler refuses and a probe that could not fail: litestone really does
      // export this, so ask the real module and let the signature be checked.
      const mod = await import('@frontierjs/litestone')
      if (typeof mod.generateJsonSchema === 'function')
        return mod.generateJsonSchema(
          c.$schema as Parameters<typeof mod.generateJsonSchema>[0],
          { mode },
        ) as unknown as LitestoneJsonSchema
      _warnNoValidation('@frontierjs/litestone does not export generateJsonSchema')
      return null
    } catch (err) {
      // The client HAS a $schema, so it is a Litestone client and validation
      // was expected — swallowing this silently would drop field validation for
      // the whole app with no signal. Only reached when the peer dependency is
      // missing or broken.
      _warnNoValidation((err as Error)?.message ?? String(err))
      return null
    }
  })()

  byMode.set(mode, p)
  return p
}

/**
 * Map a Litestone ACCESSOR to its $defs key.
 *
 * generateJsonSchema keys $defs by model NAME ('Lead'), while services address
 * tables by accessor ('lead'). The old createLitestoneService used one value for both
 * lookups, so `{ name: 'leads', model: 'lead' }` matched neither and silently
 * skipped validation. Resolving through the schema's own model list fixes that
 * for every naming convention rather than guessing at plurals.
 */
export function resolveDefsKey(
  jsonSchema:   LitestoneJsonSchema,
  accessor:     string,
  parsedSchema?: unknown
): string | null {
  // Same normalization as _gateLevels — matching the literal accessor only
  // meant `model: 'posts'` resolved to no definition, and autoValidate read
  // that as "nothing to validate against" rather than as a misconfiguration.
  const candidates = accessorCandidates(accessor)
  const models = (parsedSchema as { models?: { name: string }[] } | null)?.models ?? []
  for (const candidate of candidates) {
    for (const m of models) {
      const acc = m.name.charAt(0).toLowerCase() + m.name.slice(1)
      if (acc === candidate) return m.name
    }
  }
  // Fall back to a direct hit, so an explicitly-keyed schema still works.
  for (const candidate of candidates) {
    if (jsonSchema.$defs[candidate]) return candidate
  }
  // …then the PascalCase form of the accessor. `$defs` is keyed by MODEL name
  // (`Lead`) while `model:` is the accessor (`lead`), so without this every
  // correctly-named model — PascalCase is mandatory — missed its own
  // definition and silently fell back to the db-derived schema. The models
  // loop above only covers the callers that pass `parsedSchema`; `createService`
  // does not.
  //
  // Guarded on `type: 'object'` because `$defs` is the whole definition table,
  // not a model list: an enum `Plan` sits beside model `Plan`, and resolving an
  // accessor to an enum is the same bug that made sierra's `createResource`
  // bind to one.
  for (const candidate of candidates) {
    const pascal = candidate.charAt(0).toUpperCase() + candidate.slice(1)
    const def    = jsonSchema.$defs[pascal] as { type?: string } | undefined
    if (def && def.type === 'object') return pascal
  }
  return null
}

/**
 * Every field name the model declares, read off the parsed schema.
 *
 * NOT the union of the generated documents: `createdAt` and `updatedAt` are in
 * no mode create/update/read emits, so a client echoing back a row it fetched
 * sends two keys the documents cannot vouch for. Derived from `$schema` so
 * nothing here restates what a model has.
 */
function modelFieldNames(schema: unknown, defsKey: string): Set<string> {
  // An `@edge` / `@scoped` field is a column of the join table: a payload
  // names its namespace (`mine`), never the field (`FJS-3571`).
  return new Set(fieldsOf(schema, defsKey).map(f => f?.edge?.as ?? f?.name).filter((n): n is string => typeof n === 'string'))
}

// An implicit many-to-many is its own kind, not a `relation`.
const RELATION_KINDS = new Set(['relation', 'implicitM2M'])

function relationFieldNames(schema: unknown, defsKey: string): string[] {
  return fieldsOf(schema, defsKey)
    .filter(f => RELATION_KINDS.has(f?.type?.kind ?? '') && typeof f.name === 'string')
    .map(f => f.name as string)
}

type SchemaField = { name?: string, type?: { kind?: string }, edge?: { as?: string } }

function fieldsOf(schema: unknown, defsKey: string): SchemaField[] {
  const models = (schema as { models?: Array<{ name?: string, fields?: SchemaField[] }> })?.models
  const model  = Array.isArray(models) ? models.find(m => m?.name === defsKey) : null
  return model?.fields ?? []
}

async function nestedWriteTest(): Promise<(value: unknown) => boolean> {
  const mod = await import('@frontierjs/litestone') as { isNestedWrite?: (value: unknown) => boolean }
  return typeof mod.isNestedWrite === 'function' ? mod.isNestedWrite : () => false
}

/**
 * The keys of `input` that name nothing the model declares.
 *
 * A dotted key is excluded here for `FJS-658`'s reason — `settings.commute`
 * names a field and the Data boundary answers it, in its own sentence.
 */
export function unknownKeys(input: unknown, fields: Set<string>): string[] {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return []
  return Object.keys(input as Record<string, unknown>).filter(k => {
    const dot = k.indexOf('.')
    return !fields.has(dot > 0 ? k.slice(0, dot) : k)
  })
}

const _toldAuthor = new WeakMap<object, Set<string>>()

/**
 * The way to accept a refused key, said to the app's author in the server log.
 *
 * It is advice for whoever can edit `db/schema.lite`, and the caller of a
 * public gate is a stranger who cannot — sent in the 400 it only advertises
 * the schema's seams (`FJS-2082`). Once per service, method and shape, so a
 * caller varying the key cannot write the log at request rate.
 */
function tellAuthor(
  ctx:     ServiceContext,
  what:    string,
  remedy:  string,
  refused: string = `a key that ${what} does not declare`,
): void {
  const client = callDb(ctx) as object | undefined
  const id     = `${ctx.service}.${String(ctx.method)}|${what}|${refused}`
  if (client) {
    let told = _toldAuthor.get(client)
    if (!told) { told = new Set(); _toldAuthor.set(client, told) }
    if (told.has(id)) return
    told.add(id)
  }
  console.warn(
    `[Junction] service '${ctx.service}': ${String(ctx.method)} refused ${refused}. ${remedy}`,
  )
}

/**
 * Refuse the keys of ONE row that name nothing the shape declares.
 *
 * Per row rather than over the whole payload, so a bulk write partitions the
 * way every other row error does — a wholesale throw would make partial success
 * unreachable for exactly the mistake most likely to appear in one row of a
 * hundred.
 *
 * There is no *did you mean*, and that is a refusal rather than an oversight:
 * litestone owns the typo hint (it is what `$checkWhere` carries back) and
 * exports neither of its two `editDistance` copies, so writing a third here
 * would be a new origin for the one thing this file must not invent. The
 * sentence names the key, the shape, and the way to accept it instead.
 */
export function checkUnknownKeys(
  ctx:    ServiceContext,
  row:    unknown,
  fields: Set<string>,
  what:   string,
  // biome-ignore lint/suspicious/noShadowRestrictedNames: a local helper; the global of this name is not used here
  escape: string,
  guarded: Set<string> = new Set(),
): void {
  // Fail OPEN on an empty set. A service over a view, an `@@external` model or
  // no model at all resolves to no fields, and refusing every key there would
  // turn a shape this cannot see into a shape nothing can call.
  if (!fields.size) return
  const bad = unknownKeys(row, fields)
  const locked = guarded.size && row && typeof row === 'object' && !Array.isArray(row)
    ? Object.keys(row).filter(k => guarded.has(k))
    : []
  if (!bad.length && !locked.length) return

  if (bad.length) tellAuthor(ctx, what, escape)
  throw fieldError([
    ...bad.map(field => ({
      path:    [field],
      message: `is not a field of ${what}.`,
    })),
    // The strip is for a column a client echoes back from a read. A @guarded
    // column is never read, so naming one is never an echo: dropping it would
    // answer 2xx for a value that was not stored (`FJS-1970`, `FJS-D427`).
    // A hook that named the column in `ctx.system` meant to write it, and
    // "leave it out" sends it to drop a value it was right to supply. The
    // client's schema has no such key until validation is over.
    ...locked.map(field => ({
      path:    [field],
      message: ctx.system?.has(field)
        ? `is @guarded on ${what}, a system-context column the client schema omits, so a before hook cannot add it. Add it in a \`validated:\` hook, which runs after this check.`
        : `is @guarded on ${what}, a system-context column no caller writes. Leave it out of the payload.`,
    })),
  ])
}

/** A create body missing a required column, said to the author with the way out. */
function tellMissing(ctx: ServiceContext, row: unknown, err: unknown, what: string): void {
  const src    = row && typeof row === 'object' && !Array.isArray(row) ? row as Record<string, unknown> : null
  const errors = (err as { errors?: unknown })?.errors
  if (!src || !Array.isArray(errors)) return
  const missing = errors
    .map(e => (e as { path?: unknown[] })?.path)
    .map(p => Array.isArray(p) && p.length === 1 ? p[0] : null)
    .filter((f): f is string => typeof f === 'string' && src[f] == null)
  if (!missing.length) return
  tellAuthor(ctx, what,
    `${missing.join(', ')}: if the method or a before hook computes it from the body, the body is not the row, so declare its type and list the verb as \`{ method: '${String(ctx.method)}', input: '<Type>' }\`, which replaces this check.`,
    `a body missing a column ${what} requires`,
  )
}

/**
 * The columns of a model the Data boundary refuses a caller's write of.
 * Asked of litestone (`$protectedFields`) rather than read off the attributes,
 * because `@secret` expands to a guarded column and only the client knows it.
 * A client without the method, or one that throws for the accessor, answers
 * none and the boundary underneath still refuses.
 */
function guardedFieldNames(client: unknown, accessor: string): Set<string> {
  try {
    const lookup = (client as { $protectedFields?: (a: string) => Record<string, string> }).$protectedFields
    if (typeof lookup !== 'function') return new Set()
    const out = lookup.call(client, accessor) ?? {}
    return new Set(Object.keys(out).filter(k => out[k] === 'guarded'))
  } catch { return new Set() }
}

/** Every column `$protectedFields` names for the accessor, whatever the reason. */
function protectedColumnNames(client: unknown, accessor: string): Set<string> {
  const out = new Set<string>()
  const lookup = (() => { try { return (client as { $protectedFields?: unknown }).$protectedFields } catch { return null } })()
  if (typeof lookup !== 'function') return out
  for (const candidate of accessorCandidates(accessor)) {
    try { for (const k of Object.keys(lookup.call(client, candidate) ?? {})) out.add(k) } catch { /* unknown accessor */ }
  }
  return out
}

const _compiledFor = new WeakMap<object, Map<string, {
  create:    import('./schema.ts').CompiledSchema
  patch:     import('./schema.ts').CompiledSchema
  /** The @transient fields this model declares — lifted off the payload after
   *  validation. Read off the generated schema at compile time, so a model with
   *  none pays one empty array for the life of the client. */
  transient: string[]
  /** Every field the MODEL declares, writable or not. The strip is right about
   *  a column a caller may not write — `id` on create, `createdAt`, a
   *  `@guarded` — and wrong about a word that is not a column at all, which can
   *  never come to mean anything. Only this set separates the two. */
  fields:    Set<string>
  /** The `@guarded` / `@secret` subset of `fields`: never read, so a write
   *  naming one is deliberate and is refused rather than stripped. */
  guarded:   Set<string>
  /** The relation fields, whose nested writes no generated document declares —
   *  parse() strips them, and a 200 then answers for a write never made. */
  relations: string[]
  /** Litestone's own test for an op object, so a relation key is carried
   *  exactly when the Data boundary would read it as a nested write and an
   *  echoed include is still dropped. */
  nested:    (value: unknown) => boolean
  /** The model's own name, for the sentence a refusal writes. */
  model:     string
} | null>>()

// Accessors already warned about, per client.
const _warnedUnvalidated = new WeakMap<object, Set<string>>()

/**
 * Does this accessor name a table on the client?
 *
 * A real Litestone client is a Proxy that THROWS on an unknown accessor, so
 * every candidate is probed inside a try — the same shape getTable uses.
 */
function _hasTable(client: Record<string, unknown>, accessor: string): boolean {
  for (const candidate of accessorCandidates(accessor)) {
    try {
      if (client[candidate]) return true
    } catch { /* not a table under this spelling — try the next */ }
  }
  return false
}

/**
 * A model-backed write reached no field rules. Say so, once.
 *
 * Silence here is the whole defect: a service whose $defs lookup misses accepts
 * unvalidated input and reports nothing, so a schema declaring @email, @length
 * and @gte enforces none of them and the first sign is bad data in the table.
 *
 * Only warned when the accessor DOES resolve to a table: a service with no
 * model at all is a supported shape (custom methods only, or its own create()),
 * and calling an unused CRUD method on one already fails with getTable's
 * diagnostic, which names every spelling tried.
 */
function _warnUnvalidated(
  client:   Record<string, unknown>,
  accessor: string,
  service:  string,
  reason:   string
): void {
  if (!_hasTable(client, accessor)) return

  const key = schemaKey(client)
  let seen = _warnedUnvalidated.get(key)
  if (!seen) { seen = new Set(); _warnedUnvalidated.set(key, seen) }
  if (seen.has(accessor)) return
  seen.add(accessor)

  console.warn(
    `[Junction] service '${service}': writes are NOT validated. The model '${accessor}' ` +
    `exists on the db client, but ${reason}, so @email/@length/@gte and every other ` +
    `field rule the schema declares are unenforced on create/update/patch. ` +
    `Model names are PascalCase singular, so 'model Post' is reached as 'post'.`
  )
}

// ─── Derived-hook marking ───────────────────────────────────────────────────
//
// The four hooks below are installed BY the framework, from the schema, and a
// service can pass through the merge twice: the autoloader spreads a built base
// back through createService, whose hooks map already carries this layer. The
// mark is what lets that second merge recognize its own work and skip it
// (`FJS-231`) — without it every autoloaded service graded its @@gate and ran
// its validator twice per request.
//
// A mark rather than the function's name: dedupe on name alone would let a USER
// hook that happens to be called `gateAuth` suppress the real one, which is
// fail-open on the thing that enforces access.

// A WeakSet rather than a property on the function: it adds nothing a spread,
// a serializer or an equality check can see, and membership follows the
// function itself — which is what survives being copied between hook maps.
const _derivedHooks = new WeakSet<Function>()

/** Tag a framework-derived hook, or a base method the unread watchers skip. */
export function markDerived<T extends Function>(fn: T): T {
  _derivedHooks.add(fn)
  return fn
}

/** Was this hook installed by the framework rather than by an app? */
export function isDerivedHook(fn: unknown): boolean {
  return typeof fn === 'function' && _derivedHooks.has(fn)
}

/**
 * before-hook that validates ctx.data against the model's schema.
 *
 * Everything is resolved at call time: the client is not known when the service
 * module is imported, and neither is the schema.
 */
export function autoValidate(accessorOpt: string | undefined, mode: 'create' | 'patch', own = false) {
  // Named for the same reason as gateAuth — see the note there.
  return async function autoValidate(ctx: ServiceContext): Promise<void> {
    // accessor omitted → resolve from the service name, as getTable does.
    const accessor = accessorOpt ?? ctx.service
    const client = callDb(ctx) as { $schema?: unknown } | undefined
    if (!client) return

    // A claimed mirror's payload is the claim's input, not a row: the row is
    // what the Provider answers, and its columns are the Provider's to fill.
    // The connector's verb refuses an input it cannot send (a 400), and the
    // answer still meets the Data boundary's own rules when it lands.
    const mirrored = mirrorClaimFor(ctx, accessor)
    if (mirrored && (mode === 'create' ? mirrored.forward.create : mirrored.forward.update)) return

    // Two documents, because litestone's PROPERTY SET differs by mode and not
    // only its `required[]`. `@version` is emitted for update and omitted for
    // create, so a patch validator compiled off the create document strips the
    // version the caller sent — and the Data boundary then refuses the write
    // for not carrying one. `@version` was unusable through a service until
    // this asked for both.
    const [jsonSchema, updateSchemaDoc] = await Promise.all([
      _deriveJsonSchema(client, 'create'),
      _deriveJsonSchema(client, 'update'),
    ])
    if (!jsonSchema || !updateSchemaDoc) return

    const key = schemaKey(client)
    let perModel = _compiledFor.get(key)
    if (!perModel) { perModel = new Map(); _compiledFor.set(key, perModel) }

    if (!perModel.has(accessor)) {
      const defsKey = resolveDefsKey(jsonSchema, accessor, client.$schema)
      if (!defsKey) {
        perModel.set(accessor, null)
        _warnUnvalidated(
          client as Record<string, unknown>, accessor, ctx.service,
          `no definition in the generated schema matches ` +
          `'${accessorCandidates(accessor).join("' / '")}'`
        )
      } else {
        try {
          const nested = await nestedWriteTest()
          // jsonSchemaToJunctionSchema returns a spec; createSchema compiles it.
          perModel.set(accessor, {
            create:    createSchema(jsonSchemaToJunctionSchema(defsKey, jsonSchema,      'create')),
            patch:     createSchema(jsonSchemaToJunctionSchema(
                         defsKey, withVersionProperty(jsonSchema, updateSchemaDoc, defsKey), 'update')),
            transient: transientFields(jsonSchema, defsKey),
            fields:    modelFieldNames(client.$schema, defsKey),
            // Resolved, as getTable is: a service named for its URL ('accounts')
            // asked `$protectedFields('accounts')`, which knows no such model,
            // and the empty answer let a guarded key be stripped with a 2xx.
            guarded:   guardedFieldNames(client, resolveAccessor(client, accessor)),
            relations: relationFieldNames(client.$schema, defsKey),
            nested,
            model:     defsKey,
          })
        } catch (err) {
          perModel.set(accessor, null)
          _warnUnvalidated(
            client as Record<string, unknown>, accessor, ctx.service,
            `its definition '${defsKey}' would not compile ` +
            `(${(err as Error)?.message ?? String(err)})`
          )
        }
      }
    }

    const compiled = perModel.get(accessor)
    if (!compiled) return

    if (!ctx.data) throw new BadRequest('Request body is required')

    const one = (row: unknown): Record<string, unknown> => {
      checkUnknownKeys(
        ctx, row, compiled.fields, compiled.model,
        'Declare it `@transient` on the model in db/schema.lite if a caller should be able to send it, ' +
        `or, when the body is not the row (a hook derives the row from it), declare its type and list the verb as \`{ method: '${String(ctx.method)}', input: '<Type>' }\`, which replaces this check.`,
        compiled.guarded,
      )
      let parsed: Record<string, unknown>
      try {
        parsed = compiled[mode].parse(row) as Record<string, unknown>
      } catch (err) {
        // The row check runs before a create the service wrote, so a handler
        // that computes a required column from the body never runs (FJS-4354).
        if (own && mode === 'create') tellMissing(ctx, row, err, compiled.model)
        throw err
      }
      // Carried unvalidated: the Data boundary grades a nested write — the
      // target's gate, its @guarded columns, its own field rules — and this
      // schema has no shape for one to check.
      const src = row as Record<string, unknown>
      for (const rel of compiled.relations)
        if (rel in src && compiled.nested(src[rel])) parsed[rel] = src[rel]
      return parsed
    }

    // Bulk: validate element-wise and PARTITION. parse() rejects an array
    // outright ("Expected an object"), so this hook used to 400 every bulk
    // create before the service saw it; throwing on the first bad row would
    // make partial success unreachable. Rejected rows are parked for the
    // service to report in errors[].
    ctx.data = Array.isArray(ctx.data)
      ? partitionBulk(ctx, ctx.data, one)
      : one(ctx.data)

    liftTransient(ctx, compiled.transient)
  }
}

// ─── A custom method's declared input ─────────────────────────────────────
//
// `autoValidate` derives from a MODEL and covers create/patch on a model
// service. Everything else a service answers — `pay`, `ship`, `prune` — took
// `ctx.data` unvalidated, which is the largest unguarded surface junction had:
// the interesting operations in an app are exactly the ones that are not CRUD.
//
// The declaration is `methods: [{ method: 'pay', input: 'PayOrder' }]` and
// `PayOrder` is a `type T { … }` in the app's own seed, so nothing new decides
// what a shape is. It reaches `$defs` alongside the models, and the same
// `jsonSchemaToJunctionSchema` → `createSchema` pair compiles it.
//
// A named type that is not there THROWS rather than warning. A missing MODEL
// definition is a config that used to work, so autoValidate warns and carries
// on; an `input:` is a statement the author made this morning, and failing open
// on it hands back the assurance it was written to provide.

const _compiledInputs = new WeakMap<object, Map<string, import('./schema.ts').CompiledSchema | Error>>()

/** The `$defs` keys that describe an object — what an `input:` may name. */
function _objectDefNames(jsonSchema: LitestoneJsonSchema): string[] {
  return Object.entries(jsonSchema.$defs ?? {})
    .filter(([, def]) => (def as { type?: string })?.type === 'object')
    .map(([name]) => name)
    .sort()
}

// ─── Keys a nested type does not declare ──────────────────────────────────
//
// A member typed by another `type` compiles to a bare `object`, so parse()
// passes its value through whole and checkUnknownKeys sees only the top level.
// Without this, `contact: { stage: 'won' }` reaches a method that spreads
// `...contact` into a Client, and a stranger sets a column the input type left
// out (FJS-2075). No Data boundary stands behind an `input:` to refuse it, so
// the refusal is here, walked off the same `$defs` the top level compiles from.

interface ClosedTypeDef {
  type?:                 string
  properties?:           Record<string, LiJsonProp>
  additionalProperties?: unknown
  'x-litestone-file'?:   boolean
}

/** The closed object type a property holds, through `?` and `[]`; null for anything else. */
function closedTypeOf(
  prop: LiJsonProp | undefined,
  defs: LitestoneJsonSchema['$defs'],
): { name: string; def: ClosedTypeDef; list: boolean } | null {
  const p    = prop?.anyOf ? prop.anyOf.find(x => x.type !== 'null') : prop
  const t    = Array.isArray(p?.type) ? p.type.find(x => x !== 'null') : p?.type
  const list = t === 'array'
  const ref  = (list ? p?.items : p)?.$ref
  if (!ref) return null
  const name = ref.replace(/^#\/\$defs\//, '')
  const def  = defs[name] as ClosedTypeDef | undefined
  // `additionalProperties: false` is how a type says it is closed; a def that
  // does not say so declares no set to refuse against.
  if (def?.type !== 'object' || def['x-litestone-file'] || def.additionalProperties !== false) return null
  return { name, def, list }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

/**
 * Every key below the top level of `row` that its nested type does not
 * declare, as the path a field error names: `['property', 'turfSqft']`,
 * `['stops', 1, 'x']`. A top-level key is checkUnknownKeys' to answer, except
 * a dotted one, which is followed into the type it names and reported as the
 * member the body holds.
 */
function undeclaredNestedKeys(
  row:  unknown,
  top:  ClosedTypeDef | undefined,
  defs: LitestoneJsonSchema['$defs'],
): { path: (string | number)[]; type: string }[] {
  const out: { path: (string | number)[]; type: string }[] = []
  if (!isPlainObject(row) || !top) return out

  const walk = (value: unknown, prop: LiJsonProp | undefined, path: (string | number)[]): void => {
    const held = closedTypeOf(prop, defs)
    if (!held) return
    if (held.list) {
      if (Array.isArray(value)) value.forEach((v, i) => inside(v, held.name, held.def, [...path, i]))
    } else {
      inside(value, held.name, held.def, path)
    }
  }
  const inside = (value: unknown, name: string, def: ClosedTypeDef, path: (string | number)[]): void => {
    if (!isPlainObject(value)) return
    for (const [key, v] of Object.entries(value)) {
      const prop = def.properties?.[key]
      if (!prop) out.push({ path: [...path, key], type: name })
      else walk(v, prop, [...path, key])
    }
  }

  for (const [key, v] of Object.entries(row)) {
    if (!key.includes('.')) { walk(v, top.properties?.[key], [key]); continue }
    const segs = key.split('.')
    let def  = top
    let name = ''
    for (let i = 0; i < segs.length; i++) {
      const prop = def.properties?.[segs[i]]
      if (!prop) {
        if (i > 0) out.push({ path: [key], type: name })
        break
      }
      const held = i < segs.length - 1 ? closedTypeOf(prop, defs) : null
      if (!held || held.list) break
      def  = held.def
      name = held.name
    }
  }
  return out
}

/**
 * before-hook that validates ctx.data against a `type` declared in the seed.
 *
 * Resolved at call time for the same reason autoValidate is: the client — and
 * therefore the schema — is not known when the service module is imported.
 */
export function validateInput(defsKey: string, serviceName: string, method: string) {
  // Named for the same reason as gateAuth — see the note there.
  return async function validateInput(ctx: ServiceContext): Promise<void> {
    const client = callDb(ctx) as { $schema?: unknown } | undefined
    if (!client) return

    const jsonSchema = await _deriveJsonSchema(client, 'create')
    if (!jsonSchema) return

    const ck = schemaKey(client)
    let perKey = _compiledInputs.get(ck)
    if (!perKey) { perKey = new Map(); _compiledInputs.set(ck, perKey) }

    let compiled = perKey.get(defsKey)
    if (!compiled) {
      const def = jsonSchema.$defs?.[defsKey] as { type?: string } | undefined
      if (!def || def.type !== 'object') {
        compiled = new Error(
          `[Junction] service '${serviceName}': ${method} declares ` +
          `input: '${defsKey}', which is not an object type in the schema. ` +
          `Declare \`type ${defsKey} { … }\` in the seed. ` +
          `Available: ${_objectDefNames(jsonSchema).join(', ') || '(none)'}`
        )
      } else {
        try {
          compiled = createSchema(jsonSchemaToJunctionSchema(defsKey, jsonSchema, 'input'))
        } catch (err) {
          compiled = new Error(
            `[Junction] service '${serviceName}': ${method}'s input type ` +
            `'${defsKey}' would not compile (${(err as Error)?.message ?? String(err)})`
          )
        }
      }
      perKey.set(defsKey, compiled)
    }

    if (compiled instanceof Error) throw compiled
    const schema = compiled

    if (!ctx.data) throw new BadRequest('Request body is required')

    // A declared `type` has no unwritable half: every property IS the surface,
    // so the compiled schema's own key set is the field set.
    const declared = new Set(Object.keys(schema._schema))
    const one = (row: unknown): Record<string, unknown> => {
      checkUnknownKeys(
        ctx, row, declared, `type ${defsKey}`,
        `Add it to \`type ${defsKey}\` in db/schema.lite if this method should accept it.`,
      )
      const nested = undeclaredNestedKeys(row, jsonSchema.$defs[defsKey] as ClosedTypeDef, jsonSchema.$defs)
      if (nested.length) {
        for (const type of new Set(nested.map(n => n.type))) {
          tellAuthor(ctx, `type ${type}`, `Add it to \`type ${type}\` in db/schema.lite if this method should accept it.`)
        }
        throw fieldError(nested.map(({ path, type }) => ({
          path,
          message: `is not a field of type ${type}.`,
        })))
      }
      return schema.parse(row) as Record<string, unknown>
    }

    // Element-wise for a bulk payload, exactly as autoValidate does — parse()
    // rejects an array outright, so a custom method taking a list would 400 on
    // every call.
    ctx.data = Array.isArray(ctx.data)
      ? partitionBulk(ctx, ctx.data, one)
      : one(ctx.data)
  }
}

/**
 * The create property set plus the `@version` column, and nothing else the
 * update document adds.
 *
 * `@version` is the one field a caller must be able to SEND that litestone
 * emits for update and not for create. The update document also carries `@id`,
 * which travels as `ctx.id` and must never reach `data`: litestone writes what
 * it is given, so `PATCH /docs/1 {"id":99}` would rewrite the primary key —
 * measured. Taking the whole update document would have opened exactly that.
 */
function withVersionProperty(
  createDoc: LitestoneJsonSchema,
  updateDoc: LitestoneJsonSchema,
  defsKey:   string,
): LitestoneJsonSchema {
  const cDef  = createDoc.$defs[defsKey] as LitestoneModelDef | undefined
  const uDef  = updateDoc.$defs[defsKey] as (LitestoneModelDef & { 'x-version'?: string }) | undefined
  const field = typeof uDef?.['x-version'] === 'string' ? uDef['x-version'] : null
  const prop  = field ? uDef?.properties?.[field] : null
  if (!cDef || !field || !prop) return createDoc

  return {
    ...createDoc,
    $defs: {
      ...createDoc.$defs,
      [defsKey]: { ...cDef, properties: { ...cDef.properties, [field]: prop } },
    },
  }
}

/** The @transient property names on a model's generated schema. */
function transientFields(jsonSchema: LitestoneJsonSchema, defsKey: string): string[] {
  const props = (jsonSchema.$defs?.[defsKey] as { properties?: Record<string, { 'x-litestone-kind'?: string }> })?.properties
  if (!props) return []
  return Object.entries(props)
    .filter(([, spec]) => spec?.['x-litestone-kind'] === 'transient')
    .map(([name]) => name)
}

/**
 * Move every @transient key from ctx.data to ctx.transients.
 *
 * It has to LEAVE the payload: the Data boundary refuses a transient key by
 * name — there is no column — so a service passing ctx.data on whole would fail
 * the write rather than the field. And it has to leave it AFTER validation, so
 * @length and @required are enforced on the value the caller actually sent.
 *
 * A BULK write carrying one is refused rather than lifted. The rows the service
 * receives are the ones that PASSED validation, so a per-row array of transient
 * values would be index-aligned with a list that has had rejects parked out of
 * it — a correlation bug that pairs one row's credential with another row. The
 * refusal is by name; nothing here is silent.
 */
function liftTransient(ctx: ServiceContext, fields: string[]): void {
  if (!fields.length || !ctx.data) return

  if (Array.isArray(ctx.data)) {
    const rows  = ctx.data as Record<string, unknown>[]
    const named = fields.filter(f => rows.some(row => row && typeof row === 'object' && f in row))
    if (named.length) throw new BadRequest(
      `A bulk write cannot carry ${named.map(f => `'${f}'`).join(', ')}: ` +
      `${named.length > 1 ? 'they are' : 'it is'} @transient, which is a value about ONE call — ` +
      `send the rows one at a time, or leave the field out`
    )
    return
  }

  const data = ctx.data as Record<string, unknown>
  // `??=` because a context built by hand — an app's own test helper — predates
  // this field, and a derived hook crashing on a shape it did not build is a
  // framework bug wearing an app's stack trace.
  const into = (ctx.transients ??= {})
  for (const f of fields) {
    if (!(f in data)) continue
    into[f] = data[f]
    delete data[f]
  }
}

// ─── An announcement is about a ROW ─────────────────────────────────────────
//
// A custom method may answer whatever it likes — but the same value is what
// gets announced, and a subscriber has nowhere to put anything that is not a
// row. The browser's store upserts BY ID and replaces wholesale, so:
//
//   { ok, server_id, status }   no id  → appended as a phantom row
//   { id, variables }           partial → replaces the row, losing the rest
//
// Both silent, in every open tab. Basecamp shipped four of them — `setVariable`,
// the deployment engine's five-field partial row, the server heartbeat and
// `jobs.trigger` — and each was found by looking at a screenshot, because a
// page doing the obvious thing (`environment = await …setVariable(…)`) rendered
// "undefined" as its heading with every other assertion still passing. *A
// partial row is indistinguishable from a full one until it breaks* (`FJS-020`,
// ruled by `FJS-D08`).
//
// So the announcement carries the row: the payload when it already is one,
// otherwise the row re-read by id. When there is no id to re-read by, nothing
// is announced — a phantom row in every subscriber is worse than silence — and
// the service is told once, by name, with both ways out.
//
// Only model services are subject to this. A service with no model has no row
// for its answer to be a partial version of, so its payload travels untouched.

const _announceWarned = new Set<string>()

/** Test seam — the warning is once per service.method for the life of the process. */
export function resetAnnouncementWarnings(): void { _announceWarned.clear() }

const _columnsFor = new WeakMap<object, Map<string, Set<string> | null>>()

/** The columns the model declares, or null when the model cannot be resolved. */
async function modelColumns(client: unknown, accessor: string): Promise<Set<string> | null> {
  const c = client as { $schema?: unknown } | null
  if (!c || typeof c !== 'object') return null

  const key = schemaKey(c)
  let perModel = _columnsFor.get(key)
  if (!perModel) { perModel = new Map(); _columnsFor.set(key, perModel) }
  if (perModel.has(accessor)) return perModel.get(accessor)!

  const jsonSchema = await _deriveJsonSchema(client)
  const defsKey    = jsonSchema ? resolveDefsKey(jsonSchema, accessor, c.$schema) : null
  const def        = defsKey ? jsonSchema!.$defs[defsKey] as { properties?: Record<string, unknown> } : null
  const cols       = def?.properties ? new Set(Object.keys(def.properties)) : null
  // An edge namespace is per viewer, so a write's row never carries it.
  if (cols && defsKey) for (const f of fieldsOf(c.$schema, defsKey)) if (f.edge?.as) cols.delete(f.edge.as)

  perModel.set(accessor, cols)
  return cols
}

const _versionFor = new WeakMap<object, Map<string, string | null>>()

/**
 * The `@version` column this model declares, or null.
 *
 * `x-version` is the declared bridge for this and the browser client already
 * reads it — asking the generated schema rather than walking `$schema` keeps
 * one definition of *which column is the version*.
 */
async function modelVersionField(client: unknown, accessor: string): Promise<string | null> {
  const c = client as { $schema?: unknown } | null
  if (!c || typeof c !== 'object') return null

  const key = schemaKey(c)
  let perModel = _versionFor.get(key)
  if (!perModel) { perModel = new Map(); _versionFor.set(key, perModel) }
  if (perModel.has(accessor)) return perModel.get(accessor)!

  const jsonSchema = await _deriveJsonSchema(client)
  const defsKey    = jsonSchema ? resolveDefsKey(jsonSchema, accessor, c.$schema) : null
  const def        = defsKey ? jsonSchema!.$defs[defsKey] as { 'x-version'?: string } : null
  const field      = typeof def?.['x-version'] === 'string' ? def['x-version'] : null

  perModel.set(accessor, field)
  return field
}

/**
 * Does this model hide a removed row rather than destroying it?
 *
 * Asked of Litestone (`db.$softDelete`) rather than derived, for the reason
 * every other crossing here is asked: a second reading of `@@softDelete` is a
 * second answer, and the two drift.
 *
 * `in` rather than a bare read, and not only because a Litestone client throws
 * on an unknown property — a client older than the capability answers `false`,
 * which degrades to the behavior this refusal replaced instead of exploding.
 *
 * The map is keyed by MODEL name and a service names an accessor, so the
 * candidates are walked the way every other name crossing this boundary is.
 *
 * Not memoized, deliberately: `$.db` is a fresh scoped client per
 * request, so a cache keyed on it would never hit — and the only caller runs
 * when a request actually carried the directive.
 */
function modelSoftDeletes(client: unknown, accessor: string): boolean {
  const c = client as { $softDelete?: Record<string, boolean> } | null
  if (!c || typeof c !== 'object' || !('$softDelete' in c)) return false

  const soft  = c.$softDelete ?? {}
  const model = modelNamedBy(Object.keys(soft).map(name => ({ name })), accessor)
  return model ? Boolean(soft[model.name]) : false
}

/** The accessor's table on this client, without tripping the throw-on-unknown proxy. */
function tableFor(client: unknown, accessor: string): { findFirst?: Function } | null {
  const c = client as Record<string, unknown> | null
  if (!c) return null
  for (const candidate of accessorCandidates(accessor)) {
    // `in` rather than a read: a Litestone client THROWS on an unknown property
    // rather than answering undefined, so probing by reading is an explosion.
    if (candidate in c) return c[candidate] as { findFirst?: Function }
  }
  return null
}

const isOwnKey = Object.prototype.propertyIsEnumerable

const _announcedFor = new WeakMap<object, Map<string, { visible: string[], hidden: Set<string> } | null>>()

/**
 * The columns an announced row must carry, and the ones it never can.
 *
 * A column the caller can never read (@encrypted/@secret/@guarded) is withheld
 * from every answer, so counting it as missing warned 'answered 15 of 13
 * columns -- missing pw' about a row that was whole (FJS-2258, FJS-1158).
 * Both are facts of the schema, so a bulk write does not rebuild them per row.
 */
async function announcedColumns(client: unknown, accessor: string): Promise<{ visible: string[], hidden: Set<string> } | null> {
  const key = schemaKey(client)
  let perModel = _announcedFor.get(key)
  if (!perModel) { perModel = new Map(); _announcedFor.set(key, perModel) }
  if (perModel.has(accessor)) return perModel.get(accessor)!

  const all     = await modelColumns(client, accessor)
  const hidden  = protectedColumnNames(client, accessor)
  const visible = all ? [...all].filter(c => !hidden.has(c)) : []
  const facts   = visible.length > 0 ? { visible, hidden } : null

  perModel.set(accessor, facts)
  return facts
}

/**
 * What this call should announce — the row, or nothing.
 *
 * Returns the payload unchanged for anything this cannot judge (no model, no
 * client, an unresolvable accessor): *I cannot tell* is not *this is wrong*.
 */
export async function announcementPayload(
  ctx:      ServiceContext,
  payload:  unknown,
  accessor: string | undefined,
  idField:  string = 'id',
  answersDeclared = false
): Promise<unknown> {
  if (!accessor) return payload
  const client = callDb(ctx)
  if (!client) return payload

  const facts = await announcedColumns(client, accessor)
  if (!facts) return payload
  const { visible, hidden } = facts

  // Extra keys are fine — `{ ...job, queued: true }` is the whole row and a
  // flag, which is a row. Only an omission makes it a partial row.
  const isObject = payload !== null && typeof payload === 'object'
  let missing: string[] | null = null
  for (const c of visible) if (!isObject || !isOwnKey.call(payload, c)) (missing ??= []).push(c)
  if (!missing) return payload

  const keys = isObject ? Object.keys(payload).filter(k => !hidden.has(k)) : []

  const id = (payload as Record<string, unknown> | null)?.[idField] ?? ctx.id
  const named = `${ctx.service}.${ctx.method}`
  const shown = missing.slice(0, 6).join(', ') + (missing.length > 6 ? `, +${missing.length - 6} more` : '')
  // An undeclared custom method is held to the service's own model and treated
  // as a write, so one answering ANOTHER model's row and one that only READS both
  // trip this, and neither fix below is right for them. `answers` comes first: a
  // writer offered only `read: true` takes it, and loses its idempotency key.
  const custom = !(CRUD_METHODS as readonly string[]).includes(ctx.method as string)
  const answersHint = custom && !answersDeclared
    ? ` If it answers another model's row, name that model: methods: [{ method: '${ctx.method}', answers: '<Model>' }].`
    : ''
  const readHint = custom
    ? ` If it writes nothing, declare it a read: methods: [{ method: '${ctx.method}', read: true }].`
    : ''
  const declareHint = answersHint + readHint

  if (id != null) {
    try {
      const table = tableFor(client, accessor)
      const row   = await table?.findFirst?.({ where: { [idField]: id } })
      if (row) {
        stripProtected(ctx, row)
        warnOnce(named,
          `[Junction] ${named}() answered ${keys.length} of ${visible.length} columns — missing ${shown}. ` +
          `The announcement carries the row instead, re-read by ${idField}; the CALLER still gets the ` +
          `partial row, and a page assigning it over the record it renders loses those fields. Answer the ` +
          `whole row, or state the payload with ctx.dispatch.${declareHint}`)
        return row
      }
    } catch {
      // A refused or failed re-read is not worth taking the call down for —
      // fall through to the suppression below, which says so.
    }
  }

  // No row to be found, so the payload travels as the SIGNAL it is. Dropping it
  // was the first design and it was wrong: a method that changes many rows
  // (`volumes.report` — added, updated, forgotten) has no single row to carry,
  // and its subscribers use the event as a trigger to re-read rather than as a
  // record. Suppressing would have stopped a live screen updating with nothing
  // but a server-side line to say why — the same silent failure this exists to
  // remove. The phantom-row half is closed on the client instead, where
  // `Tether.upsert` refuses a record with no id.
  warnOnce(named,
    `[Junction] ${named}() announced something that is not a ${accessor} row — missing ${shown}` +
    `${id == null ? ', and carries no id to re-read one by' : ', and no row answered to that id'}. ` +
    `Subscribers can use it as a signal but cannot merge it into a record. Answer the row, or say what ` +
    `you mean with ctx.dispatch = <value> (which silences this), or ctx.dispatch = false to announce nothing.${declareHint}`)
  return payload
}

/**
 * The announced row with the columns its WRITER's field policies withheld put
 * back from the stored row, for grading it as somebody else.
 *
 * A row policy is about the stored row: handed the writer's copy,
 * `heldBy == null` admits every reader of a held row and `reviewerId ==
 * auth().id` refuses the reviewer. `restored` names the columns a recipient
 * whose own policy admits them is owed; anything else put back is for the
 * verdict alone. Null when nothing is missing or the payload names no row.
 *
 * `UNDECIDABLE` when the row the payload names is gone and the payload lacks
 * a column the read verdict reads: graded as it is, a rule over that column
 * sees NULL and admits every socket to a row it hid from all of them
 * (`FJS-5157`, `FJS-5158`). The fan-out tells such a removal as a count.
 */
export const UNDECIDABLE = Symbol('undecidable')
export async function storedForGrading(
  client: unknown, accessor: string, payload: Record<string, unknown>,
): Promise<{ row: Record<string, unknown>; restored: Set<string> } | typeof UNDECIDABLE | null> {
  try {
    const cols = await modelColumns(client, accessor)
    // The generated schema leaves a `@guarded` column out, and a policy may read one.
    if (!cols || [...cols, ...guardedFieldNames(client, accessor)].every(c => isOwnKey.call(payload, c))) return null

    const db = client as { $schema?: unknown }
    if (!keyWhere(client, accessor, payload)) return null
    const row = await storedRow(client, accessor, payload)
    if (!row) return verdictReadsMissing(client, accessor, payload) ? UNDECIDABLE : null

    const defsKey  = resolveDefsKey(await _deriveJsonSchema(client) as never, accessor, db.$schema)
    const restored = new Set<string>()
    for (const f of defsKey ? fieldsOf(db.$schema, defsKey) : []) {
      const attrs = (f as { attributes?: Array<{ kind: string; operations?: string[] }> }).attributes ?? []
      // A derived value is the reader's own, and this one was read as the system.
      if (attrs.some(a => a.kind === 'from')) continue
      if (f.name && attrs.some(a => a.kind === 'fieldAllow' && a.operations?.some(o => o === 'read' || o === 'all'))) restored.add(f.name)
    }
    return { row: { ...row, ...payload }, restored }
  } catch { return null }  // not a client that can be asked: the payload is graded as it is
}

/** The where naming the payload's row by its key, or null where the payload carries no whole key. */
function keyWhere(client: unknown, accessor: string, payload: Record<string, unknown>): Record<string, unknown> | null {
  const pk = (client as { $primaryKey: (a: string) => string[] }).$primaryKey(accessor)
  if (!pk.length || pk.some(k => payload[k] == null)) return null
  return Object.fromEntries(pk.map(k => [k, payload[k]]))
}

/**
 * The row a payload names, as stored, whatever a plain read leaves out: a
 * template, a soft-deleted row and an expired one are each announced by the
 * write that made them so. Null where the payload names no row, or it is gone.
 */
export async function storedRow(
  client: unknown, accessor: string, payload: Record<string, unknown>,
): Promise<Record<string, unknown> | null> {
  const where = keyWhere(client, accessor, payload)
  if (!where) return null
  return await Promise.resolve(tableFor((client as { asSystem: () => unknown }).asSystem(), accessor)?.findFirst?.({
    where, withDeleted: true, withTemplates: true, withExpired: true,
  })).catch(() => null) as Record<string, unknown> | null   // a re-read that throws found no row either, and is no reason to ask the copy instead
}

/** Whether a read verdict on this model reads a column of its own row the payload does not carry. */
function verdictReadsMissing(client: unknown, accessor: string, payload: Record<string, unknown>): boolean {
  const c = client as { $readColumns?: (a: string) => Record<string, string[]> } | null
  if (!c || !('$readColumns' in c) || typeof c.$readColumns !== 'function') return false
  const byModel = c.$readColumns(accessor)
  const own     = modelNamedBy(Object.keys(byModel).map(name => ({ name })), accessor)
  return !!own && byModel[own.name].some(col => !isOwnKey.call(payload, col))
}

function warnOnce(key: string, message: string): void {
  if (_announceWarned.has(key)) return
  _announceWarned.add(key)
  console.warn(message)
}

// ─── Filter keys derived from the model ─────────────────────────────────────
//
// `GET /products?bogusColumn=7` answered `200 {"data":[],"total":0}`. So did a
// misplaced directive (`?limit=100`, where limit belongs on `$limit`), and so
// did a genuinely empty table. Three different situations, one answer, no error
// — it cost an hour in `example/`'s prerendered catalog, which fetched,
// resolved, rendered "0 of 0 products" and reported nothing wrong (`FJS-109`).
//
// Litestone knew the whole time. It validates where-keys already, rejects them
// on writes, and on reads prints
//
//   [litestone] Unknown field 'bogusColumn' in where for Product.findManyAndCount.
//               Valid fields: id, name
//
// to the SERVER'S stderr — invisible to the caller who typed it. That split is
// right for the ORM (a typo'd filter on a write is a mis-scoped destructive
// operation; on a read it is merely empty) and wrong at a boundary that can
// answer 400.
//
// So this asks rather than re-deriving: `db.$checkWhere` keeps one definition of
// "is this a valid where key", including the typo hint and the AND/OR/NOT
// descent, and Junction contributes only the status code — the same division as
// gateAuth. A client without $checkWhere (a stand-in, a non-Litestone db)
// resolves to no problems and this no-ops.

interface WhereKeyProblem {
  key:         string
  suggestion:  string | null
  allowed:     string[]
  /** Where it sat — `customer.is.nope`. The bare key when it is top level. */
  path?:       string
  /** The model it was graded against, which is the TARGET through a relation. */
  model?:      string | null
  /** Why it was refused. `unknown` is a typo; anything else is a real field. */
  reason?:     string
  /** Litestone's own sentence, with `%MODEL%` still in it. */
  message?:    string
}

export function autoFilter(accessorOpt: string | undefined) {
  // Named for the same reason as gateAuth — see the note there.
  return function autoFilter(ctx: ServiceContext): void {
    const client = callDb(ctx) as {
      $checkWhere?: (a: string, w: unknown) => WhereKeyProblem[]
    } | undefined
    // Reading an unknown property off a Litestone client THROWS — the proxy
    // answers `"foo" is not a table in this schema` rather than `undefined`,
    // deliberately, so a typo'd accessor is loud. That makes the capability
    // probe itself a throwing expression, and it must be caught: when
    // `$checkWhere` was missing from the scoped proxies this line took down
    // every list read in both apps with a message about a table nobody named.
    let check: ((a: string, w: unknown) => WhereKeyProblem[]) | undefined
    try { check = client?.$checkWhere } catch { return }
    if (typeof check !== 'function') return
    if (!ctx.query || typeof ctx.query !== 'object') return

    // Resolved, never the literal — a service named for its URL is plural, and
    // an accessor the client does not know answers `[]`, which reads as "no
    // problems". See resolveAccessor.
    const accessor = resolveAccessor(client, accessorOpt ?? ctx.service)

    // parseWhere runs later and owns `$or`/`$and`/`$not`; the bridge has already
    // taken the `$` directives out (Invariant 10). What is left should be columns.
    const { $or: _o, $and: _a, $not: _n, ...plain } = ctx.query as Record<string, unknown>

    let problems: WhereKeyProblem[] = []
    try { problems = check.call(client, accessor, plain) ?? [] } catch { return }
    if (!problems.length) {
      admittedFilters.set(ctx, { model: accessor, keys: Object.keys(ctx.query) })
      return
    }

    // Name every bad key, not just the first — a caller fixing a filter one
    // round trip at a time is the thing the silent 200 already put them through.
    //
    // A key found through a RELATION reports its PATH and the model it was
    // graded against, because `allowed` is that model's column list: saying
    // *filterable fields on orders* while listing Customer's is a sentence that
    // sends the reader to the wrong schema (`FJS-776`).
    const where = (p: WhereKeyProblem) => p.path ?? p.key
    const named = (p: WhereKeyProblem) => p.message?.replace('%MODEL%', p.model ?? accessor) ?? ''

    // A key refused for a REASON is not an unknown key, and Litestone already
    // wrote the sentence. Saying *unknown filter key* about an `@encrypted`
    // column sends the caller to look for a typo in a name that is spelled
    // correctly — the reason is the whole answer, and this layer had been
    // throwing it away and re-deriving a worse one.
    const explained = problems.filter(p => p.reason && p.reason !== 'unknown')
    if (explained.length) {
      throw fieldError(
        explained.map(p => ({ parameter: where(p), message: named(p) })),
        explained.map(p => `${where(p)}: ${named(p)}`).join(' · '),
      )
    }

    const detail = problems.map(p =>
      `'${where(p)}'${p.suggestion ? ` — did you mean '${p.suggestion}'?` : ''}`).join(', ')
    const first = problems[0]
    const on    = first.model && first.model !== accessor ? first.model : accessor
    const valid = first.allowed.join(', ')
    throw fieldError(
      problems.map(p => ({ parameter: where(p), message: `Unknown filter key '${where(p)}'` })),
      `Unknown filter ${problems.length > 1 ? 'keys' : 'key'} ${detail}. ` +
      `Filterable fields on ${on}: ${valid}. ` +
      `Paging and sorting are directives, not filters — use $limit, $offset, $orderBy, $select.`,
    )
  }
}

// ─── Unread filters ─────────────────────────────────────────────────────────
//
// `autoFilter` admits a key because it names a column, and a hand-written `find`,
// `get` or `aggregate` then builds its own where out of the keys it names. A key admitted here and
// never read by the body matched every row: `?branch=nope` answered 200 with
// every release, and a FilterBar built off the schema filtered on two of the
// dozen columns it offered (`FJS-1577`). Admitting a key and applying it are one
// question, so the place that admits also checks that the body read it.
//
// Only the METHOD's reads count. A hook that spreads ctx.query touches every
// key and would hide the drop; a key a hook took OFF ctx.query before the body
// ran was that hook's to apply. A read is not proof of use — a body that reads
// a key and discards it passes — but a forgotten key is the failure seen.

const admittedFilters = new WeakMap<ServiceContext, { model: string, keys: string[] }>()

/**
 * Watch which admitted filter keys the method body reads off `ctx.query`.
 * Returns the check to run once the body has returned, which puts the original
 * object back and refuses every admitted key the body never read, by name.
 * `undefined` when `autoFilter` admitted nothing this call.
 */
export function watchFilterReads(ctx: ServiceContext): (() => void) | undefined {
  const admitted = admittedFilters.get(ctx)
  const target   = ctx.query as Record<string, unknown> | undefined
  if (!admitted || !target || typeof target !== 'object') return undefined

  const pending = new Set(admitted.keys.filter(k => Object.hasOwn(target, k)))
  if (!pending.size) return undefined

  const read = (k: string | symbol) => { if (typeof k === 'string') pending.delete(k) }
  // Enumeration reads every key — `parseWhere($.query)`, a spread and the base
  // find's parseListQuery all walk the object, and each applies all of it.
  ctx.query = new Proxy(target, {
    get(t, k, r)                   { read(k); return Reflect.get(t, k, r) },
    has(t, k)                      { read(k); return Reflect.has(t, k) },
    getOwnPropertyDescriptor(t, k) { read(k); return Reflect.getOwnPropertyDescriptor(t, k) },
    deleteProperty(t, k)           { read(k); return Reflect.deleteProperty(t, k) },
    ownKeys(t)                     { pending.clear(); return Reflect.ownKeys(t) },
  })

  return () => {
    ctx.query = target
    if (!pending.size) return
    const keys  = [...pending]
    const named = keys.map(k => `'${k}'`).join(', ')
    const verb  = `${ctx.service}.${ctx.method}`
    throw fieldError(
      keys.map(k => ({ parameter: k, message: `${verb} does not filter on '${k}'` })),
      `${verb} does not filter on ${named} — ${keys.length > 1 ? 'each is a column' : 'it is a column'} ` +
      `on ${admitted.model}, but the method never read ${keys.length > 1 ? 'them' : 'it'} off the query, ` +
      `so every row would have matched. A hand-written ${ctx.method} spreads parseWhere($.query) into its where.`,
    )
  }
}

// ─── Reserved query keys ────────────────────────────────────────────────────
//
// The third answer a service had no way to give. `$`-names are directives
// (Invariant 10) and everything else is graded against the model's columns, so
// a documented `?workspace_id=` fallback was refused by `autoFilter` with a 400
// naming it — before the app hook that reads it ever ran, and with no way for
// the app to fix it from its own side.
//
// A service declares `reservedQuery: ['workspace_id']` and the keys move to
// `ctx.reserved` in `callService`, BEFORE the pipeline: every hook then sees a
// query that is columns alone, whether it is one of ours or the app's, and a
// custom method is covered on the same terms as `find`. That is the query-side
// mirror of `liftTransient`, which does the same job for a payload key that is
// declared @transient and has no column.
//
// The difference is where the check can happen. A transient is declared IN THE
// SEED, so litestone knows it; a reservation is declared on the service, and
// the client is not known when a service module is imported. So a name that is
// also a column is caught on first use, once per service, and refused rather
// than resolved: a reservation that shadows a column silently stops that column
// filtering, which is the failure autoFilter exists to make loud.

const _reservedChecked = new Set<string>()

/** Test seam — a service rebuilt in one process must be re-checked. */
export function resetReservedQueryChecks(): void {
  _reservedChecked.clear()
}

export function liftReservedQuery(
  ctx: ServiceContext, service: string, keys: readonly string[] | undefined,
): void {
  if (!keys?.length) return

  const query = ctx.query as Record<string, unknown> | undefined
  const into  = (ctx.reserved ??= {})

  for (const k of keys) {
    if (!query || !(k in query)) continue
    into[k] = query[k]
    delete query[k]
  }

  if (_reservedChecked.has(service)) return
  _reservedChecked.add(service)

  // Reading an unknown property off a Litestone client THROWS, so the probe is
  // itself a throwing expression — see autoFilter.
  const client = callDb(ctx) as { $checkWhere?: (a: string, w: unknown) => WhereKeyProblem[] } | undefined
  let check: ((a: string, w: unknown) => WhereKeyProblem[]) | undefined
  try { check = client?.$checkWhere } catch { return }
  if (typeof check !== 'function') return

  const accessor = resolveAccessor(client, service)
  const probe    = Object.fromEntries(keys.map(k => [k, null]))
  let problems: WhereKeyProblem[] = []
  try { problems = check.call(client, accessor, probe) ?? [] } catch { return }

  // A key the model DID recognize is the collision: it came back with no
  // problem, so it is a real column and the reservation has taken it away.
  const bad = keys.filter(k => !problems.some(pr => pr.key === k))
  if (!bad.length) return

  throw new Error(
    `Service '${service}' reserves ${bad.map(k => `'${k}'`).join(', ')}, which ` +
    `${bad.length > 1 ? 'are columns' : 'is a column'} on ${accessor}. A reserved key is not a ` +
    `filter, so the reservation would stop that column filtering with nothing saying so. ` +
    `Rename the query key, or drop it from reservedQuery and let it filter.`)
}

// ─── Sort keys derived from the model ───────────────────────────────────────
//
// autoFilter's sibling, and the failure it closes is the quieter of the two.
// `GET /products?bogusColumn=7` at least answered an empty list; `?$orderBy=-
// bogusColumn` answered the RIGHT rows in the caller's original order and said
// nothing anywhere — no warning even on the server, because until litestone
// grew orderBy validation the key was simply quoted into SQL and resolved
// against the SELECT aliases, finding nothing. A caller cannot see a sort that
// did not happen, so page 2 of a "sorted" list is plausible and wrong.
//
// Same division as autoFilter: `db.$checkOrderBy` keeps the one definition of
// what is sortable — including the difference between a field that does not
// exist and a @computed field that cannot be sorted — and Junction contributes
// the status code. A client without $checkOrderBy no-ops.

interface OrderByKeyProblem {
  key: string
  reason: 'computed' | 'opaque' | 'unknown'
  suggestion: string | null
  sortable: string[]
  message: string
}

// Why a real, correctly spelled column is still not a sort key. Litestone owns
// the sentence (it is in `message`); this is the short form the summary line
// carries, so the two reasons a 400 has are not flattened into one.
const UNSORTABLE: Record<string, string> = {
  computed: ' (computed — not sortable)',
  opaque:   ' (stores a serialization — not sortable)',
}

export function autoSort(accessorOpt: string | undefined) {
  return function autoSort(ctx: ServiceContext): void {
    const client = callDb(ctx) as {
      $checkOrderBy?: (a: string, o: unknown, opts?: { recursive?: boolean }) => OrderByKeyProblem[]
    } | undefined
    // Probing a Litestone client for a property it does not have THROWS — see
    // the note in autoFilter, and `FJS-117` for what that cost the last time.
    let check: ((a: string, o: unknown, opts?: { recursive?: boolean }) => OrderByKeyProblem[]) | undefined
    try { check = client?.$checkOrderBy } catch { return }
    if (typeof check !== 'function') return

    const raw = ctx.directives?.orderBy
    if (raw == null) return

    // Same resolution as autoFilter, and it was broken here too — hidden only
    // because Litestone throws on a bad orderBy at execution where a bad where
    // merely warns. The hook exists to answer with a 400 that names the key.
    const accessor = resolveAccessor(client, accessorOpt ?? ctx.service)

    let problems: OrderByKeyProblem[] = []
    const recursive = recursiveOf(ctx.directives?.recursive) !== undefined
    try { problems = check.call(client, accessor, parseSort(raw as SortParam), { recursive }) ?? [] } catch { return }
    if (!problems.length) return

    const detail = problems.map(p =>
      `'${p.key}'${UNSORTABLE[p.reason] ?? ''}` +
      `${p.suggestion ? ` — did you mean '${p.suggestion}'?` : ''}`).join(', ')
    throw fieldError(
      problems.map(p => ({ parameter: '$orderBy', message: p.message })),
      `Unknown or unsortable $orderBy ${problems.length > 1 ? 'keys' : 'key'} ${detail}. ` +
      `Sortable fields on ${accessor}: ${problems[0].sortable.join(', ')}.`,
    )
  }
}

// ─── Authentication derived from @@gate ─────────────────────────────────────
//
// A model's @@gate already states the minimum level per operation:
//
//   @@gate(4)        read/create/update/delete all require USER
//   @@gate(0.4)      read is public; writes require USER
//   @@gate(2.4.4.5)  read 2, create 4, update 4, delete 5
//
// Restating that as `before: { find: [authenticate], get: [authenticate], … }`
// on every service is five lines saying what one line already said — and the
// per-operation form cannot be expressed that way at all, so a public-read
// model had to either drop the hooks entirely or reject anonymous reads.
//
// Junction's contribution is the status code. The Gate plugin enforces the
// level at the data layer, but an anonymous request that gets that far fails as
// a policy error, not a 401. This rejects it at the API boundary instead.
//
// For the CRUD verbs only the anonymous case is answered here: how far above
// `read` a caller stands is the data layer's, and re-deciding it would be a
// second reading of the model's own gate. A method that DECLARES a level is the
// one place a number is compared, and the number comes from the same mapping —
// `callerGateLevel` asks the client (`FJS-1161`).

const GATE_OPS = { read: 'read', create: 'create', update: 'update', delete: 'delete' } as const
export type GateOp = keyof typeof GATE_OPS

const _gateFor = new WeakMap<object, Map<string, Record<GateOp, number> | null>>()

function _gateLevels(
  client:   unknown,
  accessor: string
): Record<GateOp, number> | null {
  type Gated = { name: string; attributes?: { kind: string; value?: unknown }[] }
  const c = client as { $schema?: { models?: Gated[]; views?: Gated[] } } | null
  if (!c || typeof c !== 'object' || !c.$schema) return null

  const key = schemaKey(c)
  let perModel = _gateFor.get(key)
  if (!perModel) { perModel = new Map(); _gateFor.set(key, perModel) }
  if (perModel.has(accessor)) return perModel.get(accessor) ?? null

  // Match any accepted spelling of the accessor. Matching the literal string
  // only meant `model: 'posts'` found no model, returned null, and gateAuth
  // read that as "no @@gate declared" — i.e. unrestricted. A naming slip
  // silently disabled authentication.
  const found = modelNamedBy(c.$schema.models ?? [], accessor)
  // A view is in `models` as a stub that carries none of its attributes, so its
  // `@@gate` is read off the view's own declaration.
  const model = (c.$schema.views ?? []).find((v) => v.name === found?.name) ?? found
  const raw = model?.attributes?.find((a) => a.kind === 'gate')?.value

  if (raw == null) { perModel.set(accessor, null); return null }

  // Same grammar as litestone's parseGateString: dot-separated, each level
  // defaulting to the previous one.
  const parts = String(raw).split('.').map(Number)
  if (parts.some(Number.isNaN)) { perModel.set(accessor, null); return null }
  const [r, cr, u, d] = parts
  const read   = r  ?? 0
  const create = cr ?? read
  const update = u  ?? create
  const del    = d  ?? update

  const levels = { read, create, update, delete: del }
  perModel.set(accessor, levels)
  return levels
}

/**
 * The model's declared READ gate, or null where it declares none.
 *
 * The coarse half of who may see a row, and the only half that can be answered
 * about a payload that carries no row: a bulk write announces a COUNT
 * (`FJS-D34`), so there is nothing for `$readAs` to grade and a broadcast of
 * *something you cannot read changed* is still an existence oracle over a gated
 * model. Graded here rather than at the Data boundary because litestone exposes
 * no gate-only entry point; it is the same `@@gate` reading `gateAuth` already
 * runs, against `sessionGateLevel`, which is the hand copy the Bridge index
 * names — change one and ask whether the other needs it.
 */
export function readGateLevel(client: unknown, accessor: string): number | null {
  const declared = _gateLevels(client, accessor)?.read
  if (declared != null) return declared
  return declaresNoAccess(client, accessor) ? SYSTEM_LEVEL : null
}

/**
 * A model with no gate and no row policy, in a schema that declares access
 * rules: SYSTEM on every operation at the Data boundary (`FJS-D1212`). Read as
 * ungated, its count went to every socket while its rows reached nobody
 * (`FJS-5152`).
 */
function declaresNoAccess(client: unknown, accessor: string): boolean {
  type Ruled = { name: string; attributes?: { kind: string }[] }
  const c = client as { $schema?: { models?: Ruled[]; views?: Ruled[] }; $declaresAccessRules?: () => boolean } | null
  if (!c || typeof c !== 'object' || !c.$schema || !('$declaresAccessRules' in c)) return false
  if (typeof c.$declaresAccessRules !== 'function' || !c.$declaresAccessRules()) return false
  const found = modelNamedBy(c.$schema.models ?? [], accessor)
  const model = (c.$schema.views ?? []).find(v => v.name === found?.name) ?? found
  return !!model && !(model.attributes ?? []).some(a => a.kind === 'gate' || a.kind === 'allow' || a.kind === 'deny')
}

/**
 * before-hook rejecting anonymous requests when the model's @@gate requires a
 * level above STRANGER for this operation.
 *
 * Resolved at call time — the client is not known when a service module is
 * imported. A non-Litestone client, or a model with no @@gate, is unrestricted
 * and this no-ops.
 */
export function gateAuth(accessor: string | undefined, op: GateOp) {
  // Named, not anonymous: these are framework-derived hooks, and the dev-mode
  // "anonymous hook" warning exists to nag about USER hooks. Every model
  // service installs six of these, so an unnamed one meant six warnings per
  // service on every boot — the framework complaining about itself — and six
  // entries reading 'anonymous' in the telemetry waterfall.
  return function gateAuth(ctx: ServiceContext): void {
    // accessor omitted → same fallback as getTable, so a model-less
    // createService({}) is still gated by the model's @@gate.
    const levels = _gateLevels(callDb(ctx), accessor ?? ctx.service)
    if (!levels) return
    if (levels[op] > 0 && !ctx.user) {
      throw new Unauthorized('Authentication required')
    }
  }
}

/**
 * The standing a CUSTOM method requires, and where its floor comes from.
 *
 * A method the CRUD map does not name used to be gated by nothing here, which
 * is not the same as being unguarded — a body that writes is still refused at
 * the Data boundary by the model's own `@@gate`. What it cost is that the
 * refusal arrived AFTER the body had run: measured, an anonymous `POST` with
 * `X-Service-Method: refund` against a `@@gate(5.5.5.5)` model executed the
 * handler, charged the card, and only then took a 403 from the first write —
 * where every CRUD verb on the same service answered 401 having run nothing
 * (`FJS-826`).
 *
 * The floor is DERIVED and it is the model's READ gate: to call anything on a
 * service you must at least be able to see the model, which is exactly what
 * `find` already requires. Nothing else about a custom method is derivable —
 * `availability` and `refund` sit on one service over one model — so above the
 * floor it is declared, `methods: [{ method: 'refund', gate: 5 }]`.
 *
 * Deliberately NOT the strictest of the write gates, which was the first shape
 * tried: measured against this repo's own apps it would have shut the public
 * storefront's `ProductVariant.availability` and every verb of the guest
 * basket, both of which sit on read-gate-0 models on purpose.
 */
function customGateFloor(levels: Record<GateOp, number>): number {
  return levels.read
}

/**
 * What stands between a caller and one custom method, as `gateAuthAround`
 * decides it. `app.snapshot.md` renders this rather than restating the
 * rule, so the register and the refusal cannot disagree.
 *
 *   declared   a `methods: [{ method, gate }]` level — the caller's standing is
 *              GRADED against it
 *   floor      the model's read gate, and only a PRESENCE check: any signed-in
 *              caller passes whatever their standing, which is `find`'s rule.
 *              A method writing through `asSystem()` from here is reachable by
 *              every caller who can sign in, row policies included, because the
 *              Data boundary never sees who asked
 *   system     no declaration and no model, in a schema that grades access: only
 *              an internal call with no principal, the app acting for itself,
 *              reaches it; `gate: 0` says open (`FJS-D1212`)
 *   unchecked  no declaration, and the service's model declares no `@@gate`, or
 *              there is no model and the client grades no one (`FJS-D1212`) —
 *              nothing is checked at the API boundary
 *
 * A declaration is read before the model, because it needs nothing from one:
 * the caller's standing is graded against the number the author wrote. Reading
 * the model first made `gate: 5` on a modelless service a typed, reported,
 * inert declaration (`FJS-1087`).
 *
 * `levels` is what `methodGateBasis` answered: a record, `null` for no gate, or
 * `'system'`. `undefined` is a describer that holds no schema — `strategy
 * database` has no app-wide client — so the declared half is reported and the
 * floor's number is not, rather than guessing which of `floor` and `unchecked`
 * it is.
 */
export interface CustomMethodGrade {
  source: 'declared' | 'floor' | 'system' | 'unchecked'
  /** The level a caller must clear; `null` where the describer cannot read it. */
  level:  number | null
  /** Whether the caller's standing is compared to `level`, or only their presence. */
  graded: boolean
}

export function customMethodGrade(
  method:   string,
  declared: Record<string, number>,
  levels:   Record<GateOp, number> | 'system' | null | undefined,
): CustomMethodGrade {
  if (declared[method] !== undefined) return { source: 'declared', level: declared[method], graded: true }
  if (levels === 'system') return { source: 'system', level: SYSTEM_LEVEL, graded: true }
  if (levels === null) return { source: 'unchecked', level: null, graded: false }
  return { source: 'floor', level: levels ? customGateFloor(levels) : null, graded: false }
}

/** Litestone's `asSystem()` level; a session's standing is clamped to 0–7 and never reaches it. */
const SYSTEM_LEVEL = 8

/**
 * What an undeclared custom method is graded from: the model's `@@gate` as four
 * levels, `null` where nothing grades it, or `'system'` where the service is over
 * no model and the client grades access. That last is a method with no access
 * declaration in a schema that declares some, which `FJS-D1212` makes SYSTEM-only
 * as it does an undeclared model. `$declaresAccessRules` is the line `FJS-D1212`
 * draws; `$levelOf` answering is not, since a GatePlugin installed by hand on a
 * plain schema answers it too.
 */
export function methodGateBasis(client: unknown, accessor: string | null): Record<GateOp, number> | 'system' | null {
  if (accessor !== null && accessorIfModel(client, accessor)) return _gateLevels(client, accessor)
  return declaresAccessRules(client) ? 'system' : null
}

/** Whether the client's schema declares an access rule; `$levelOf` answering is not that. */
function declaresAccessRules(db: unknown): boolean {
  if (!db || typeof db !== 'object' || !('$declaresAccessRules' in db)) return false
  const fn = (db as Record<string, unknown>).$declaresAccessRules
  return typeof fn === 'function' && (fn as () => boolean).call(db) === true
}

// ─── Who the APP says this caller is ─────────────────────────────────────
//
// **The mapping is declared once and this asks it.** An app maps its own
// standing onto the 0–7 scale in `GatePlugin({ getLevel })`, and that is the
// mapping the Data boundary grades every read and write with. Grading a caller
// HERE with `sessionGateLevel` is a second answer to the same question, and the
// two disagree exactly where an app's standing is not a column on the session:
// measured on basecamp, whose level comes from a `WorkspaceMember` row, an
// `admin` of the workspace is ADMINISTRATOR(5) to the schema and CREATOR(3)
// here, so `flows.save` — a method gated at 4 — refused a caller every model in
// the app admits (`FJS-1161`).
//
// `sessionGateLevel` stays as the answer for a client that cannot grade: a
// schema declaring no `@@gate` installs no plugin, and a service over no
// Litestone client at all still declares method gates (`FJS-1087`). It is the
// same grader that client would have auto-installed, so nothing changes for an
// app that maps nothing of its own.
function askLevel(db: unknown, accessor: string | undefined, subject: unknown[]): number | null {
  // `in` rather than a property read: a Litestone client THROWS on an unknown
  // property, so the probe is itself a throwing expression (`FJS-673`).
  if (!db || typeof db !== 'object' || !('$levelOf' in db)) return null
  const fn = (db as Record<string, unknown>).$levelOf
  if (typeof fn !== 'function') return null
  // `$levelOf` knows a model by its accessor alone and grades any other name as
  // no model, so a service named by its plural is resolved here.
  const model = accessor === undefined ? undefined : resolveAccessor(db, accessor)
  return (fn as (...a: unknown[]) => number | null).call(db, model, ...subject) ?? null
}

/** What the app grades THIS call's caller at — the client is already scoped to them. */
export function callerGateLevel(db: unknown, accessor: string | undefined, session: unknown): number {
  return askLevel(db, accessor, []) ?? sessionGateLevel(session as GradableUser)
}

/**
 * The same question about somebody who is not this client's principal — a
 * broadcast recipient. `$readAs`'s asymmetry, for `$readAs`'s reason.
 */
export function principalGateLevel(
  db: unknown, accessor: string | undefined, principal: unknown, session: unknown,
): number {
  return askLevel(db, accessor, [principal]) ?? sessionGateLevel(session as GradableUser)
}

/** Whether a method name is one of the CRUD verbs `gateAuth` grades by operation. */
export function isCrudGatedMethod(method: string): boolean {
  return method in OP_FOR_METHOD
}

/**
 * A custom method's level refusal, in the shape litestone's `AccessDeniedError`
 * has. It is a plain Error rather than a `Forbidden` because an error mapper
 * only sees what is NOT already a FrameworkError, and an app that answers with
 * a ROLE has to read `required` and `got` to find one. Matched by name, as
 * litestone's is: junction cannot import the class (optional peer), and
 * `BY_NAME` turns it into a 403 when no mapper claims it. `status` is stated
 * because an in-process caller never meets the bridge and reads it off the
 * thrown value.
 */
function methodRefusal(service: string, method: string, required: number, got: number): Error {
  const err = new Error(`'${service}.${method}' requires level ${required}, caller has level ${got}`) as Error & Record<string, unknown>
  err.name      = 'AccessDeniedError'
  err.status    = 403
  err.model     = service
  err.operation = method
  err.required  = required
  err.got       = got
  return err
}

/** Said once per method, never per request — a refusal an attacker can repeat. */
const _floorWarned = new Set<string>()

function warnFloorRefusal(service: string, method: string, need: number): void {
  const key = `${service}.${method}`
  if (_floorWarned.has(key)) return
  _floorWarned.add(key)
  console.warn(
    `[Junction] ${key}() refused a caller with no session: it is a custom method, ` +
    `so it takes the model's read gate (${need}) as its floor. If this method is ` +
    `authenticated by something other than a session — a signed machine-to-machine ` +
    `call, a webhook — say so: methods: [{ method: '${method}', gate: 0 }].`
  )
}

/**
 * The same refusal, as an AROUND hook — which is the position it has to hold.
 *
 * A before hook cannot lead the chain: `resolvePipelines` runs `before.all`
 * ahead of `before.<method>`, so a service declaring `before: { all: [...] }`
 * still had its own rule execute for a stranger no matter where the derived
 * layer was spliced into the per-method list (`FJS-403`). An around hook wraps
 * every before hook there is, and a SERVICE-level one sits inside the app-level
 * `withLitestoneDb` that scopes the client this reads — so the gate is graded
 * with a client in hand and before anything an app wrote, at either scope.
 *
 * One hook rather than six: the operation is a property of the method, and a
 * method the map does not name is not gated here — which is what a custom
 * method has always got.
 */
const OP_FOR_METHOD: Record<string, GateOp> = {
  find: 'read', get: 'read', aggregate: 'read', create: 'create',
  patch: 'update', update: 'update', remove: 'delete',
  // Graded as the model's own read, which is how `FJS-D487` states it. The
  // custom fields it names are then read through the declaring model's gate.
  declaredFields: 'read',
}

export function gateAuthAround(
  /** `null` is a service over no model: only what `methods:` declares grades it. */
  accessor: string | null | undefined,
  /** Levels declared per method — `methods: [{ method, gate }]`. */
  declared: Record<string, number> = {},
  /** Claims declared per method — `methods: [{ method, claims }]` (`FJS-D514`). */
  claims:   Record<string, string[]> = {},
) {
  // Aliased before the returned function shadows the name. Keeping the name is
  // not cosmetic: DERIVED_HOOKS, the telemetry waterfall and every committed
  // app.snapshot.md read a hook by it.
  const make   = gateAuth
  const checks = new Map<GateOp, (ctx: ServiceContext) => void>()

  return async function gateAuth(ctx: ServiceContext, next: () => Promise<void>): Promise<void> {
    const method = ctx.method as string
    const op     = OP_FOR_METHOD[method]

    // A CRUD verb takes a declared gate only where no model can grade it
    // (`FJS-D408`). Over a model the verb is `@@gate`'s, and a second number
    // beside it would be a declaration that decides nothing — refused rather
    // than ignored, since ignoring it is the silent open this rule closes.
    const crudDeclared = op !== undefined && declared[method] !== undefined
    if (crudDeclared && accessor !== null && accessorIfModel(callDb(ctx), accessor ?? ctx.service))
      throw new Error(
        `[Junction] '${ctx.service}.${method}' declares gate ${declared[method]}, but ${method} on a ` +
        `service over a model is graded by the model's @@gate. Move the level into @@gate, or drop it from methods:.`)

    if (op && !crudDeclared) {
      // Over no model an undeclared verb has no gate to read; the projection
      // lists it `ungraded`, which is the boot warning's to name.
      if (accessor !== null) {
        let check = checks.get(op)
        if (!check) { check = make(accessor, op); checks.set(op, check) }
        check(ctx)
      }
    } else {
      const grade = customMethodGrade(method, declared,
        methodGateBasis(callDb(ctx), accessor === null ? null : accessor ?? ctx.service))
      const appItself = grade.source === 'system' && ctx.transport === 'internal' && !ctx.user
      if (grade.source !== 'unchecked' && !appItself) {
        const need = grade.level as number
        if (need > 0) {
          // A stranger and a caller who is merely too junior are different
          // answers and a client acts on them differently — a 401 is what a
          // browser client responds to by discarding its token. Same split the
          // webhooks plugin makes.
          if (!ctx.user) {
            // The 401 body stays generic — it is written for a caller, and
            // naming the declaration in it would hand an attacker the shape of
            // the fix. The actionable sentence goes to the OPERATOR's log
            // instead, once per method, because the case it covers is real and
            // otherwise reads as an unexplained break: a method authenticated
            // by something that is NOT a session — a signed machine-to-machine
            // call, an outpost heartbeat — has no principal by design and takes
            // the floor for a reason that does not apply to it.
            if (grade.source === 'floor') warnFloorRefusal(ctx.service, method, need)
            throw new Unauthorized('Authentication required')
          }
          // The LEVEL is only graded where it was declared. The floor is a
          // presence check, exactly as `find` is: how far above `read` a caller
          // stands is the Data boundary's to answer, and re-deciding it here
          // would be a second reading of the model's own gate.
          //
          // The level comes from the client the caller was scoped to, so the
          // number this refusal names is the number every read and write in the
          // call would have been graded with.
          if (grade.graded) {
            const has = callerGateLevel(callDb(ctx), accessor === null ? undefined : accessor ?? ctx.service, ctx.user)
            if (!levelPasses(need, has))
              throw methodRefusal(ctx.service, method, need, has)
          }
        }
      }
      const required = claims[method]
      if (required) {
        const both    = isDelegated(ctx.user) ? [HELD_CLAIMS, DELEGATE_CLAIMS] : [HELD_CLAIMS]
        const missing = required.filter(c => both.some(k => (ctx.locals?.[k] as PrincipalClaims | undefined)?.[c] == null))
        if (missing.length) {
          // A guest with no claim is a stranger to this method; a session
          // lacking one is known and not entitled, and must keep its token.
          if (!ctx.user) throw new Unauthorized('Authentication required')
          throw new Forbidden(`'${ctx.service}.${method}' requires a claim the caller does not hold`)
        }
      }
    }
    await next()
  }
}

// ─── Session → gate level ─────────────────────────────────────────────────

/**
 * The access-level scale.
 *
 * It was a local copy, on the reasoning that `@frontierjs/litestone` is an
 * optional peer here and junction's resolution of it is a different build from
 * the one an app passes in. Both halves of that were true and the conclusion
 * was a fourth copy of a ladder that had already drifted (`FJS-D197`). The kit
 * answers it: `@frontierjs/toolbelt/gate` is substrate below the dependency
 * graph, so this is the one litestone reads and not a mirror of it, and nothing
 * about the peer resolution changed.
 */
export { LEVELS } from '@frontierjs/toolbelt/gate'

/**
 * Grade a Junction session on Litestone's 0–7 scale.
 *
 * Pass to Litestone's GatePlugin so @@gate can authorize a Junction caller:
 *
 *   import { GatePlugin }        from '@frontierjs/litestone'
 *   import { sessionGateLevel }  from '@frontierjs/junction'
 *
 *   const db = await createClient({
 *     db, schema,
 *     plugins: [new GatePlugin({ getLevel: sessionGateLevel })],
 *   })
 *
 * ─── Why this exists ──────────────────────────────────────────────────────
 *
 * It is `@frontierjs/toolbelt/gate`'s `gradeStanding` under the name Junction
 * has always exported, and Litestone's `FrontierGateGetLevel` is the same
 * binding from the other side. It was written here because Litestone owns the
 * scale and cannot be imported the other way, so each realm graded its own
 * session shape — which made it a HAND COPY carrying a comment on both sides
 * saying *change one, change both*.
 *
 * They drifted. 8 of the 216 combinations of the fields a session carries
 * graded CREATOR(3) in Litestone and USER(4) here, all of them a signed-in
 * caller with no `role`, so one `@@gate(4)` read was a 403 or a 200 depending
 * on which resolver the app had installed — and which one that was is not
 * obvious, since a schema declaring any `@@gate` auto-installs Litestone's
 * rather than this (`FJS-520`, ruled `FJS-D197`). The kit is substrate, below
 * the dependency graph, so both realms import one definition and neither
 * imports the other.
 *
 * ─── The rule ─────────────────────────────────────────────────────────────
 *
 * Absence is not an objection. A field left `undefined` means the app does not
 * model that stage, so it cannot hold anyone back; `null` means the app models
 * it and this user has not reached it. An app with no verification flow is not
 * an app whose users are all unverified.
 *
 *   no session                     → STRANGER      (0)
 *   verifiedAt: null               → VISITOR       (1)
 *   activatedAt: null              → READER        (2)
 *   isSystemAdmin                  → SYSADMIN      (7)
 *   isOwner                        → OWNER         (6)
 *   isAdmin                        → ADMINISTRATOR (5)
 *   signed in, no role             → CREATOR       (3)
 *   anything else that authenticated → USER        (4)
 *
 * Role strings are NOT interpreted. 'admin' means whatever an app decides it
 * means, and guessing would hand out level 5 on a string match — so the column
 * is read for PRESENCE and nothing else, and a caller the app has given no role
 * may submit but not manage. Apps that grade by role wrap this:
 *
 *   getLevel: (u) => u?.role === 'staff' ? LEVELS.ADMINISTRATOR : sessionGateLevel(u)
 */
/**
 * What `sessionGateLevel()` reads — the kit's type, re-exported rather than
 * declared a second time.
 *
 * Structural on purpose, and that reasoning now lives beside the function it
 * describes: typing the parameter as `SessionContext` would not compose,
 * because Litestone types GatePlugin's `getLevel` as
 * `(user: LitestoneAuth | null, model: string) => number` and a
 * SessionContext-only signature is not assignable to it. The kit's shape is a
 * supertype of both.
 */
export type { GradableUser } from '@frontierjs/toolbelt/gate'

export const sessionGateLevel: (user?: GradableUser | null) => number = gradeStanding

/**
 * A Junction session as Litestone's `auth()` sees it.
 *
 * A session and a Litestone principal name the caller the same way, `id`
 * (`FJS-D1307`), so the only translation left is the KIND of caller: the audit
 * trail's `actorType` reads `type` and a session states `userType`. The app's
 * own principal (`createApp({ system })`) writing through its scoped client was
 * filed as a user on every entry without it (`FJS-2514`). Every kind but `user`
 * crosses — `service`, and auth's `bot` and `peer` (`FJS-D1196`) — and `user` is
 * what the trail already files for a principal with an id.
 *
 * Sibling of `sessionGateLevel()`: same boundary, same direction, one for the
 * ordinal gate and one for the policy predicate.
 */
export function toDataPrincipal(user: unknown): unknown {
  if (!user || typeof user !== 'object') return user
  const u = user as { type?: unknown; userType?: unknown }
  if (u.type == null && typeof u.userType === 'string' && u.userType !== 'user') return { ...user, type: u.userType }
  return user
}

// ─── Claims resolved per request ─────────────────────────────────────────────
//
// A tenant claim and a per-request standing are the same thing: values put on
// the PRINCIPAL for this call, one read by a tenancy predicate and one by the
// gate (`FJS-D361`). Row tenancy reads its claim off the principal, and until
// this seam existed the only way one got there was `sessionFields` — fixed at
// sign-in, which is one tenant per session. A person who belongs to several
// accounts and holds a different authority in each could not be expressed.
//
// It lives INSIDE `withLitestoneDb` rather than beside it, and that is the
// point. Three things have to happen in one order, each of which an app got
// wrong at least once before this existed:
//
//   1. resolve the claims, which needs the request
//   2. build a FRESH principal and assign `ctx.user` — not just the
//      client, because `getTable()` re-derives its own scoped copy from
//      `ctx.user`, so a standing living only on `$.db` is dropped
//      the moment a service touches a model
//   3. scope the client from that principal
//
// One hook means there is no order for an app to arrange, and nothing to
// compose in the wrong sequence.
//
// A fresh object is not a style choice: over WebSocket the session is resolved
// once at upgrade and the same object is handed to every frame, and the
// internal-call path freezes it. Mutating it either throws or leaks one call's
// tenant into the next call on that socket.

export type PrincipalClaims = Record<string, unknown>

/**
 * Resolve extra claims for this call. Hook tier (`FJS-D06`) — it may shape
 * what follows and may not refuse; refusal belongs to the guards.
 *
 * Runs for a GUEST as well as a session, with `user` null — a cart token or an
 * emailed link is the only standing a guest has, and this is the only thing
 * that can turn it into a claim a row policy reads. A guest's claims scope the
 * Data client and stop there: they never become `ctx.user`, because
 * minting a principal out of claims alone would turn *anonymous* into
 * *someone* — an object that satisfies `auth() != null` while carrying no
 * identity. A tenant for an anonymous caller is what `strategy database`
 * resolves by host.
 *
 * **The claim is the proof.** Under declared row tenancy, emitting the tenancy
 * claim without establishing that the caller belongs scopes them INTO that
 * tenant, and every read answers 200. Return `{}` when the caller has no
 * standing; `membershipClaim()` is the shipped resolver that cannot get this
 * wrong.
 */
export type PrincipalResolver = (
  ctx:  ServiceContext,
  user: ServiceContext['user'] | null,
) => PrincipalClaims | Promise<PrincipalClaims>

/**
 * Where the app parks its principal resolver, so a tool can read it back.
 *
 * A Symbol rather than a property: `app.principal()` is already a method (WHO is
 * in scope right now) and a resolver is a different noun wearing the same word.
 * Non-enumerable by construction, so a spread of the app does not carry it.
 */
export const PRINCIPAL_RESOLVER = Symbol.for('junction.principalResolver')

/** Where `createApp({ tenants })` parks the registry, for the same reason. Under
 *  that strategy there is no app-wide client to ask the declaration of. */
export const TENANT_REGISTRY = Symbol.for('junction.tenantRegistry')
/** Where `app.onTenantClient` keeps its observers, for the hook that opens a tenant's client. */
export const TENANT_CLIENT_OBSERVERS = Symbol.for('junction.tenantClientObservers')

/** Claims that would change WHO is calling rather than what they hold here. */
const IDENTITY_KEYS = ['id'] as const

// Whether a resolver ran for this call, and why it produced nothing.
//
// Three refusals wear the same empty principal and they are three different
// answers. Nothing in the app emits this claim at all — a developer's problem,
// and the only one where no resolver has run. The request named no tenant — a
// 400, because the request is incomplete rather than refused. The request named
// one this caller does not belong to — a 403.
//
// The resolver is the only thing that can tell the last two apart, so it says
// so; a resolver that states nothing falls to the refusal, which is the safe
// half.
const RESOLVED = 'principal.resolved'
// Every claim merged this request, guest or session: a guest's never reach
// `ctx.user`, and `gateAuth` grades a method's `claims:` against them.
const HELD_CLAIMS = 'principal.claims'
// The bot's own, where one is acting for the caller.
const DELEGATE_CLAIMS = 'principal.delegateClaims'
export const NO_CLAIM = 'principal.noClaim'

/**
 * The claims this request proved, guest or session, as `applyClaims` merged
 * them. A method that re-scopes one write (`$.db.$setAuth(heldClaims($))`)
 * reads them here: the key they are stored under is not an API.
 *
 * Refused where a bot is acting for the caller: these are the person's, and a
 * client scoped by them would drop the bot (`FJS-D2589`).
 */
export function heldClaims(ctx: ServiceContext): PrincipalClaims {
  if (isDelegated(ctx.user)) throw new Forbidden(
    'heldClaims() answers one caller, and a bot is acting for this one — what it returns ' +
    'would re-scope a client to the person alone. Read a claim off ctx.user, and keep $.db.')
  return { ...(ctx.locals?.[HELD_CLAIMS] as PrincipalClaims | undefined) }
}

/** Why a resolver produced no claim, and — where the request named no tenant —
 *  how one is named, which only the resolver knows. Set by the resolver, read
 *  by `tenantClaimGuard`. */
export interface NoClaim {
  reason:   'unnamed' | 'refused'
  namedBy?: string
}

/**
 * Merge claims onto the calling principal and re-scope the client from it.
 *
 * Exported because resolution is not always once per call: a service may
 * legitimately address a different tenant than the request named — the service
 * whose subject IS the tenant is the usual one — and re-resolving is what stops
 * a caller who is admin of A carrying that standing into a request against B.
 */
export function applyClaims(
  ctx:    ServiceContext,
  db:     unknown,
  claims: PrincipalClaims,
): void {
  // One set of claims cannot say what each side of a pair holds, and the bot
  // would keep the ones it had for the tenant this call just left.
  if (isDelegated(ctx.user)) throw new Forbidden(
    'applyClaims() names one caller\'s claims, and a bot is acting for this one. ' +
    'Resolve them in createApp({ principal }), which is asked for each side.')

  // Refused by name rather than stripped in silence. A resolver answering
  // `{ id: someoneElse }` is not a claim about what this caller holds, it
  // is a different caller — and a framework that quietly dropped the key would
  // leave an app believing it had switched identity.
  const identity = IDENTITY_KEYS.filter(k => k in claims)
  if (identity.length) throw new BadRequest(
    `A principal resolver may not set ${identity.map(k => `'${k}'`).join(' or ')} — ` +
    `claims say what this caller HOLDS for this request, not who they are. ` +
    `Use IAuth to establish identity.`,
  )

  ctx.locals[RESOLVED] = true
  mergeClaims(ctx, db, claims)
}

// The half of applyClaims that does not say a RESOLVER ran. Claims the schema
// reads off a row go through here alone, so a request whose only claims came
// from the schema still gets the tenant guard's *this session carries no
// claim* rather than *you do not belong to the tenant this request names*.
function mergeClaims(ctx: ServiceContext, db: unknown, claims: PrincipalClaims): void {
  const user   = ctx.user
  const client = db as LitestoneClient

  liftRowTenant(ctx, client, claims)
  ctx.locals[HELD_CLAIMS] = { ...(ctx.locals[HELD_CLAIMS] as PrincipalClaims ?? {}), ...claims }

  // ── A guest ───────────────────────────────────────────────────────────────
  //
  // A caller with no session may still hold a claim the REQUEST proves: a cart
  // token, an invitation token, an unsubscribe token. The claims reach the Data
  // boundary so `@@allow(read, token == auth().cartToken)` can scope rows to
  // the bearer, which is the only way a schema can own access for a population
  // that has no `auth().id`.
  //
  // **The claims must NOT become `ctx.user`, and this is the whole of the
  // care this path needs.** `sessionGateLevel` grades any object it is handed:
  // a claims-only principal sets none of `isSystemAdmin`/`isOwner`/`isAdmin`
  // and leaves `verifiedAt`/`activatedAt` undefined — which is SILENCE, not
  // `null` — so it falls through to CREATOR(3). Promoting a guest to a session
  // object would therefore grade every anonymous caller above a stranger in
  // every app that adopted a resolver, silently. `ctx.user` stays null, so
  // Junction's gate grades STRANGER(0) and the claim decides only WHICH ROWS.
  //
  // The Data boundary grades this object with the APP's `getLevel`, which sees
  // a non-null principal with no `id` — every session reaches it through
  // `toDataPrincipal`, which carries one. A `getLevel` that tests only `!user`
  // grades the guest past every `@@gate` inside a `gate: 0` method; the
  // scaffold's tests `id` (FJS-1447).
  if (!user) {
    if (!Object.keys(claims).length) return
    if (typeof client?.$setAuth === 'function')
      setCallClient(ctx, client.$setAuth({ ...claims }))
    return
  }

  const principal = freezeUser({ ...user, ...claims })
  setPrincipal(ctx, principal as typeof user)

  if (typeof client?.$setAuth === 'function')
    setCallClient(ctx, client.$setAuth(toDataPrincipal(principal)))
}

/**
 * Resolve this tenant's configuration before anything downstream reads it.
 *
 * `$.config` is a property read and a resolver that reads a row is async, so the
 * two can only meet where the tenant is ALREADY known — which is here, in the
 * hook that just established it, exactly as `applyClaims` resolves the principal
 * here rather than at the point a policy needs it.
 *
 * A failure is NOT swallowed: a tenant whose configuration could not be resolved
 * would otherwise silently serve the floor, which for a from-address or a bucket
 * means one tenant's mail going out under another's name.
 */
async function warmTenantConfig(ctx: ServiceContext): Promise<void> {
  const app = (ctx as { app?: { loadTenantConfig?: (id: string) => Promise<unknown>; tenantConfig?: unknown } }).app
  if (!app?.tenantConfig) return
  const id = ctx.locals?.tenantId
  if (id == null) return
  await app.loadTenantConfig?.(String(id))
}

// ─── Claims the schema reads off a row ──────────────────────────────────────
//
// `claim employeeId from Employee(userId)` — the value is on a row pointing at
// the caller, and the schema says which. Read per request, before the app's
// own resolver, so that resolver sees them on the principal it is handed.
//
// Per request and never at sign-in: a claim fixed on the session goes on
// answering for the life of the session after the row moved, and a manager
// moved to another site keeps reading the old one with nothing said.
//
// A resolver answering a claim the schema reads off a row is refused by name.
// Two origins for one value, and whichever ran second would win in silence.
async function applySchemaClaims(ctx: ServiceContext, db: unknown): Promise<void> {
  const user   = ctx.user
  const client = db as LitestoneClient
  if (!user || typeof client?.$claimsFor !== 'function') return
  const claims = await client.$claimsFor(toDataPrincipal(user))
  if (Object.keys(claims).length) mergeClaims(ctx, db, claims)
}

/**
 * Every claim this call's caller holds: the schema's, then the app's.
 *
 * Where a bot is acting for the caller (`FJS-D2589`), each side is asked as
 * itself and under its own id, so a membership or a `claim … from` row is the
 * one that side has. The bot is asked in a context of its own, since a resolver
 * writes to the one it is handed. The pair goes back on the call last, with
 * both sides' claims, and also when a resolver throws.
 */
async function establishClaims(ctx: ServiceContext, db: unknown, principal: PrincipalSetting | undefined): Promise<void> {
  const resolve = async (call: ServiceContext) => {
    await applySchemaClaims(call, db)
    if (principal) applyClaims(call, db, await resolveAppClaims(call, db, principal))
  }
  const pair = ctx.user
  const bot  = delegateAsItself(pair)
  if (!pair || !bot) return resolve(ctx)

  const scopeTo = (call: ServiceContext, user: NonNullable<ServiceContext['user']>) => {
    setPrincipal(call, user)
    const client = db as LitestoneClient
    if (typeof client?.$setAuth === 'function') setCallClient(call, client.$setAuth(toDataPrincipal(user)))
  }
  const person = freezeUser(standingsOf(pair)![0]) as unknown as typeof pair
  const own    = { ...ctx, user: null, locals: { ...ctx.locals } } as unknown as ServiceContext
  let whole    = pair
  try {
    scopeTo(ctx, person)
    await reenterAs(person, () => resolve(ctx))
    scopeTo(own, freezeUser(bot) as unknown as typeof pair)
    await reenterAs(own.user, () => enterCall(own, () => resolve(own)))
    whole = freezeUser(withClaims(pair, { ...ctx.user }, { ...own.user })) as unknown as typeof pair
    ctx.locals[DELEGATE_CLAIMS] = own.locals[HELD_CLAIMS]
  } finally {
    scopeTo(ctx, whole)
  }
}

/** What `createApp({ principal })` takes: one resolver, or a list run in order
 *  with the results merged (`FJS-D522`). */
export type PrincipalSetting = PrincipalResolver | PrincipalResolver[]

const resolverName = (fn: PrincipalResolver) => fn.name || 'anonymous'

async function resolveAppClaims(ctx: ServiceContext, db: unknown, principal: PrincipalSetting): Promise<PrincipalClaims> {
  const list   = Array.isArray(principal) ? principal : [principal]
  const claims: PrincipalClaims = {}
  const origin = new Map<string, string>()
  for (const resolver of list) {
    const got = await resolver(ctx, ctx.user ?? null)
    for (const [name, value] of Object.entries(got ?? {})) {
      // Refused rather than last-wins: a claim two sources both emit is a
      // precedence the app has to state, and silently taking the later one
      // hands the tenant claim to whichever resolver happened to be listed
      // second. A precedence is a plain function that applies it (`FJS-D694`);
      // the list is for sources whose claims are disjoint.
      if (origin.has(name)) throw new Error(
        `Two principal resolvers answered '${name}' on one request — ${origin.get(name)} and ` +
        `${resolverName(resolver)}. One claim, one origin: a precedence between them is a plain ` +
        `function that applies it and carries its own describe() (FJS-D694); the principal list is ` +
        `for sources whose claims are disjoint (FJS-D522).`)
      origin.set(name, resolverName(resolver))
      claims[name] = value
    }
  }
  const sources = ((db as LitestoneClient)?.$schema as { claimSources?: Record<string, { model: string }> } | undefined)?.claimSources ?? {}
  const clash   = Object.keys(claims ?? {}).filter(k => k in sources)
  if (clash.length) throw new Error(
    `The principal resolver answered ${clash.map(k => `'${k}'`).join(', ')}, which the schema reads off ` +
    `${clash.map(k => sources[k].model).join(', ')} (claim … from). One claim, one origin — ` +
    `drop it from the resolver, or drop the 'from' and let the resolver own it.`,
  )
  return claims
}

/**
 * What the app's resolver answers for a recipient of a pushed frame, against
 * the client the frame is graded on. A push has no request, so the resolver
 * sees no header and no query; without its answer a policy reading a field
 * only the resolver supplies refused on the socket what a fetch allowed
 * (`FJS-4395`). A throw travels out, for the caller to decide.
 */
export async function resolverClaimsFor(
  app:       unknown,
  db:        unknown,
  principal: PrincipalSetting,
  user:      ServiceContext['user'] | null,
): Promise<PrincipalClaims> {
  const client = db as LitestoneClient
  const ctx = {
    app, user: user ?? null, caller: { headers: {} }, route: {}, query: {}, reserved: {},
    directives: {}, locals: {}, data: null, id: null, result: null,
  } as unknown as ServiceContext
  setCallClient(ctx, user && typeof client?.$setAuth === 'function' ? client.$setAuth(toDataPrincipal(user)) : client)
  // Entered as a call, so a resolver reading `$.db` reads this client.
  let claims: PrincipalClaims = {}
  await enterCall(ctx, async () => { claims = await resolveAppClaims(ctx, db, principal) })
  return claims
}

/** The client verbs that write — what `read: true` refuses, and what a production `sys` asks `--force` for. */
export const WRITE_VERBS = new Set([
  'create', 'createMany', 'update', 'updateMany', 'upsert', 'upsertMany',
  'remove', 'removeMany', 'delete', 'deleteMany', 'restore', 'transition',
])

/**
 * The client a custom method declared `read: true` is handed (`FJS-D581`).
 * `read` turns off the idempotency cache and the announcement, so a write made
 * under it would spend twice on a signed-in retry and tell nobody; this throws
 * at the first one, before the statement, and the call's transaction rolls
 * back. Covers the handed-over client only: `asSystem()`, `$setAuth()` (the
 * one write Portal's spend owns, `FJS-D1054`), an imported root client and a
 * raw statement walk past it.
 */
function refuseWrites(client: unknown, service: string, method: string): unknown {
  if (!client || typeof client !== 'object') return client
  const guard = (model: string, accessor: object) => new Proxy(accessor, {
    get(target, verb) {
      const v = Reflect.get(target, verb, target)
      if (typeof verb !== 'string' || typeof v !== 'function') return v
      if (!WRITE_VERBS.has(verb)) return v.bind(target)
      return () => {
        throw new FrameworkError(
          `${service}.${method} is declared read: true and called ${model}.${verb}. ` +
          `A read keeps no idempotent answer and announces nothing, so a write under it would ` +
          `repeat on a retry and tell no one. Drop read: true from the method.`,
          { service, method, model, verb })
      }
    },
  })
  return new Proxy(client, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target)
      if (typeof prop !== 'string') return v
      // `$transaction` hands its callback the client under this proxy, so the
      // callback is given a guarded one: `transactional:` opens its scope here too.
      if (prop === '$transaction' && typeof v === 'function')
        return (fn: (tx: unknown) => unknown) => v.call(target, (tx: unknown) => fn(refuseWrites(tx, service, method)))
      if (typeof v === 'function') return v.bind(target)
      if (v && typeof v === 'object' && !prop.startsWith('$')) return guard(prop, v)
      return v
    },
  })
}

export function withLitestoneDb(
  db:         unknown,
  principal?: PrincipalSetting,
  system?:    { id?: string | number } | null,
): import('./hooks.ts').AroundHook {
  return dataHook(async (ctx, next) => {
    // Scope to the caller here, not in the service.
    //
    // This used to seed the ROOT client and leave $setAuth to
    // the service factory. A factory that never scoped ran unscoped — and a schema declaring
    // `@@allow(read, ownerId == auth().id)` then compared against a null
    // auth() and matched nothing. The service looked broken; the policy was
    // fine. Which factory you picked silently decided whether your row policies
    // worked.
    //
    // Doing it once here means both factories get a caller-scoped client, and
    // ctx.user is already populated by the transport bridge before
    // callService() runs.
    const client = db as LitestoneClient
    setCallClient(ctx,
      ctx.user && typeof client?.$setAuth === 'function'
        ? client.$setAuth(toDataPrincipal(ctx.user))
        : client)

    // Before the resolver, because most apps have no resolver: the claim came
    // from `sessionFields` at sign-in and is already on the principal.
    // `applyClaims` lifts it again afterwards, where a resolver moved it.
    liftRowTenant(ctx, db)

    // Before the resolver, so a resolver that finds no membership for the app
    // answers nothing over the top of it rather than taking it away.
    const stated = statedTenantClaim(ctx, db, system)
    if (stated) mergeClaims(ctx, db, stated)

    // After the scope above and before `next()`: the resolver may read through
    // `$.db`, and everything downstream must see the claims.
    //
    // Run for a GUEST as well as for a session. The resolver is the only thing
    // that can turn something the request carries — a cart token, an invitation
    // — into a claim a row policy can read, and the population that needs it
    // most is exactly the one with no `auth().id`. A resolver written before
    // this is now called with `null`, which is why `membershipClaim` refuses by
    // name rather than reading `userId` off nothing.
    await establishClaims(ctx, db, principal)
    if (ctx.locals.platformCall) dropTenantClaim(ctx, db)
    resolveCallerFilter(ctx)

    // After the claims, because under `strategy row` the tenant IS a claim and
    // is not known until they are merged.
    await warmTenantConfig(ctx)

    guardReadCall(ctx)
    await next()
  })
}

/** What a raw route is answered when it asks who its caller is. */
export interface RawRouteCaller {
  /** The client scoped to this caller, claims included, typed as `$.db` is. */
  db:     NonNullable<CallDb>
  /** Every claim the request proved, guest or session, as `heldClaims` reads them. */
  claims: PrincipalClaims
  /** The session with its claims merged, or `null` for a guest: a guest's
   *  claims scope `db` and never become a user (`FJS-D361`). */
  user:   import('../auth/types.ts').SessionContext | null
}

/**
 * Run the app's data hook for a raw route, against a service context built
 * from the request, and answer what it resolved.
 *
 * A raw route runs below the service pipeline, and the pipeline is the only
 * place `createApp({ principal })` runs — so without this a bearer on a stream
 * upload is neither read nor refused, and a dead key passes with a 200
 * (`FJS-3977`, `FJS-D1856`). A resolver's refusal travels out of here as
 * thrown, so a dead key is the same 401 a service answers.
 *
 * The hook's call stays open until the transport drains `route.__releases`,
 * because its `finally` is what releases a tenant client's pool lease, and a
 * pool at capacity closes an evicted client the moment no lease holds it — a
 * stream route reading its body after this returned lost `db` (`FJS-4325`).
 * A context with no `__releases` has no request end to wait for, so its lease
 * ends when this returns.
 */
export async function resolveRawCaller(
  around: import('./hooks.ts').AroundHook,
  app:    unknown,
  route:  { user?: unknown; headers?: unknown; ip?: unknown; route?: unknown; __releases?: Array<() => void> },
  opts:   { query?: Record<string, unknown>; reserved?: Record<string, unknown> } = {},
): Promise<RawRouteCaller> {
  const ctx = {
    app,
    user:       route.user ?? null,
    caller:     { headers: route.headers ?? {}, ip: route.ip },
    route:      route.route ?? {},
    query:      { ...opts.query },
    reserved:   { ...opts.reserved },
    directives: {},
    locals:     {},
    data:       null,
    id:         null,
    result:     null,
    raw:        route,
  } as unknown as ServiceContext
  let db: unknown = null
  let end!:     () => void
  let scoped!:  () => void
  const ended   = new Promise<void>(resolve => { end = resolve })
  const reached = new Promise<void>(resolve => { scoped = resolve })
  if (route.__releases) route.__releases.push(end)
  else end()
  // Entered as a call, so a resolver reading `$.db` reads this client. The
  // race answers at `next()`, or with the resolver's refusal before it.
  const call = enterCall(ctx, () => around(ctx, async () => { db = callDb(ctx); scoped(); await ended }))
  await Promise.race([reached, call])
  return {
    db:     db as RawRouteCaller['db'],
    claims: heldClaims(ctx),
    user:   (ctx.user ?? null) as RawRouteCaller['user'],
  }
}

// ─── The caller as a filter value (FJS-D1730) ───────────────────────────────
//
// After every claim is merged, since `{ $auth: 'employeeId' }` usually names
// one the schema reads off a row. Read off the principal the Data boundary
// grades, so the token is what `auth().<claim>` is in a policy; a guest's are
// the claims its request proved. Rewritten once, so a hook and the method both
// read the value rather than the token. Every where a caller writes is
// rewritten — `ctx.query`, an aggregate body's `where` and each `$count` where —
// since one left out reaches `translateOps` and is refused as unresolved.
function resolveCallerFilter(ctx: ServiceContext): void {
  const isBag = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
  const query = isBag(ctx.query) ? ctx.query : undefined
  const body  = ctx.method === 'aggregate' && isBag(ctx.data) ? ctx.data : undefined
  const count = ctx.directives?.count
  if (!query && !body && count == null) return
  const claims = ctx.user ? toDataPrincipal(ctx.user) as Record<string, unknown> : heldClaims(ctx)
  const out = resolveCallerTokens({ query, where: body?.where, count }, claims)
  if (!out.found) return
  if (out.malformed.length) throw fieldError(
    out.malformed.map(v => ({ parameter: CALLER_TOKEN, message: `not one claim name: ${v}` })),
    `${CALLER_TOKEN} names one claim: { ${CALLER_TOKEN}: 'employeeId' }, or ${CALLER_TOKEN}=employeeId on the wire. ` +
    `Got ${out.malformed.join(', ')}.`,
  )
  if (!ctx.user && !Object.keys(claims).length) throw fieldError(
    [{ parameter: CALLER_TOKEN, message: 'no caller to name' }],
    `A filter names the caller with ${CALLER_TOKEN}, and this request has no principal.`,
  )
  if (out.unknown.length) throw fieldError(
    out.unknown.map(n => ({ parameter: CALLER_TOKEN, message: `'${n}' is not a claim this caller holds` })),
    `${out.unknown.map(n => `'${n}'`).join(', ')}: the caller holds no such claim, so ${CALLER_TOKEN} has no value ` +
    `to stand for. A claim with no value (no row behind 'claim … from') is refused rather than matched against NULL.`,
  )
  const resolved = out.query as { query?: Record<string, unknown>; where?: unknown; count?: QueryDirectives['count'] }
  if (query) ctx.query = resolved.query!
  if (body && 'where' in body) ctx.data = { ...body, where: resolved.where }
  if (count != null) ctx.directives = { ...ctx.directives, count: resolved.count }
}

// Last, after every re-scope: a claim re-scopes from the ROOT client, so a
// guard set before it was dropped and every request a resolver answered for
// wrote through a `read: true` method unguarded (FJS-3832).
function guardReadCall(ctx: ServiceContext): void {
  if (ctx.locals.readCall) setCallClient(ctx, refuseWrites(callClient(ctx), ctx.service, ctx.method) as LitestoneClient)
}


// ─── membershipClaim ─────────────────────────────────────────────────────────
//
// The shipped resolver for the shape almost every B2B application has: a person
// belongs to several tenants through a membership row, picks one per request,
// and holds a standing that lives on that row.
//
// It is a BATTERY and not seed syntax, and the ruling says why (`FJS-D361`):
// `@@tenant(via:)` already means *scoped through this parent*, so a second
// spelling of `via` would be one word with two meanings inside one feature —
// and a declaration would hard-code that membership is one model with one
// subject column and one standing column, which is false for membership through
// a team, for a role that is a join, and for more than one role. An app whose
// membership does not fit writes the plain function and composes it; that is
// the escape hatch, and it is the same road rather than a worse one.
//
// What it buys over doing it by hand is the one line that matters: it cannot
// emit a claim it did not verify. Under declared row tenancy the version that
// forgets the membership check scopes a stranger INTO the tenant and every read
// answers 200 — no error, no empty list, nothing to notice.

/** Where a request names the tenant or the scope — a header, a param, a subdomain.
 *  Transport convention, so it is a function and never a declaration
 *  (Invariant 10). May answer a promise: a credential bound to one tenant names
 *  it only through a row the app has to read. */
type NamedByRequest = ((ctx: ServiceContext) => string | null | undefined | Promise<string | null | undefined>) & {
  /** Set by `header()`. Carried into `describe().headers`, so the CORS preflight
   *  and the socket frame allow-list pass the header on without a restatement
   *  in `http.callHeaders`. */
  readonly headerName?: string
}

/** The membership row is the caller's place in a TENANT, or in a SCOPE that is
 *  not one: a teacher in course A and a student in course B (`FJS-D1279`). */
export type MembershipClaimOptions = MembershipRow & (TenantMembership | ScopeMembership)

interface MembershipRow {
  /** The membership accessor — `workspaceMember` for `model WorkspaceMember`. */
  model:      string
  /** The column holding the caller: matched against the principal's `id`. */
  subject:    string
  /** The column holding the standing, if the row carries one. */
  standing?:  string
  /** What the standing is called on the principal. Default `<standing>`. */
  standingAs?: string
  /** The column holding this member's capability grants, if the row carries one.
   *  Emitted as `auth().capabilities` (`FJS-D151`), which is the name litestone's
   *  own grid reads — so it is not renameable the way a tenant claim is.
   *
   *  It is read HERE rather than off the session for the reason the standing is:
   *  a capability is always per membership (`FJS-D149`), and the same person holds
   *  a different set in each. Resolved per request from the row already in hand,
   *  cached nowhere. */
  capabilities?: string
  /** What the claim is called on the principal. Default `<tenant>` or `<scope>`. */
  as?:        string
  /** How a caller names the tenant or the scope, as the app words it —
   *  `'the X-Workspace-Id header or ?workspace_id='`. Quoted into the refusal
   *  when a request names no tenant: `tenantFrom` is the only thing that knows,
   *  and *this request names no workspace* is not actionable without it. */
  namedBy?:   string
}

interface TenantMembership {
  /** Where the tenant comes from. Work with no request behind it falls back to
   *  the tenant it was enqueued for. */
  tenantFrom: NamedByRequest
  /** The column holding the tenant. Also the CLAIM's name on the principal,
   *  unless `as` says otherwise — it has to agree with `tenancy { claim }`. */
  tenant:     string
  /** Standings that are admitted to the tenant without being members of it —
   *  `['guest']`. A row holding one emits the tenant under litestone's admission
   *  claim, so the schema's tenant deny passes it and `workspaceId ==
   *  auth().workspaceId` answers false until the app writes the guest a
   *  narrower rule (`FJS-D1100`). Needs `standing`, and `tenancy { strategy row }`. */
  guests?:    string[]
  /** Relations to read alongside the row — `['workspace']` puts the tenant's
   *  own row one join away rather than one query away, which is what a status
   *  check on it costs otherwise. */
  include?:   string[]
  scope?:     never
  scopeFrom?: never
}

interface ScopeMembership {
  /** Where the scope comes from. Nothing stands in for it: work with no request
   *  behind it holds no scope claim. */
  scopeFrom:   NamedByRequest
  /** The column holding the scope — `courseId`. Also the CLAIM's name on the
   *  principal, unless `as` says otherwise; the schema declares it bare,
   *  `claim courseId`. */
  scope:       string
  tenant?:     never
  tenantFrom?: never
  guests?:     never
  include?:    never
}

/** Where this call's resolved TENANT membership row is parked, so a caller can
 *  read the rest of it without a second query. A scope's row is not parked. */
export const MEMBERSHIP = 'membership'

/** A grant column reaches here as a JSON array, as `null`, or absent. All three
 *  mean *these are the capabilities this membership holds* and two of them mean
 *  none; anything else is a column that is not a grant, which is worth saying
 *  rather than coercing into an empty set that reads as a caller holding nothing. */
function asCapabilityList(v: unknown): string[] {
  if (v == null) return []
  if (Array.isArray(v)) return v.map(String)
  throw new Error(
    `membershipClaim: the capabilities column holds ${typeof v}, not a list. ` +
    `A grant column is declared \`Capability[]\` in the seed — this one is not, ` +
    `and emitting it as auth().capabilities would grade every capability check against it`)
}

export function membershipClaim(opts: MembershipClaimOptions): SelfDescribedResolver {
  // The types refuse each of these; a caller in plain JavaScript has none, and
  // every one would otherwise resolve to no claim or to the wrong row.
  if ((opts.tenant || opts.tenantFrom) && (opts.scope || opts.scopeFrom)) throw new Error(
    `membershipClaim: \`tenant\`/\`tenantFrom\` and \`scope\`/\`scopeFrom\` are two memberships, and one resolver ` +
    `reads one row. List two: createApp({ principal: [membershipClaim({ tenant, … }), membershipClaim({ scope, … })] }).`)
  const scoped = !!(opts.scope || opts.scopeFrom)
  const column = opts.scope ?? opts.tenant
  const from   = opts.scopeFrom ?? opts.tenantFrom
  if (!column || typeof from !== 'function') throw new Error(
    `membershipClaim: name the column and where a request names its value — \`tenant\` with \`tenantFrom\`, ` +
    `or \`scope\` with \`scopeFrom\` where the row is not a tenant's.`)
  const tenantOnly = (['guests', 'include'] as const).filter(k => opts[k]?.length)
  if (scoped && tenantOnly.length) throw new Error(
    `membershipClaim: ${tenantOnly.map(k => `\`${k}\``).join(' and ')} belongs to a tenant membership, and this one ` +
    `reads the scope '${column}'. Only a tenant admits a guest, and only a tenant's row is parked for a caller to read.`)

  const claimName    = opts.as ?? column
  const standingName = opts.standingAs ?? opts.standing

  // Read by `tenantClaimGuard` as the reason there is no TENANT. A scope
  // resolver writing it answered a stranger to the workspace with *name one
  // with the X-Course header*.
  const noClaim = (ctx: ServiceContext, why: NoClaim): PrincipalClaims => {
    if (!scoped) ctx.locals[NO_CLAIM] = why
    return {}
  }

  if (opts.guests?.length && !opts.standing) throw new Error(
    `membershipClaim: \`guests\` names standings and this resolver reads none — add \`standing: '<column>'\`. ` +
    `Without it no row could be a guest, and every one would be admitted as a member.`)

  const resolver = async function membershipClaim(ctx: ServiceContext, user: ServiceContext['user'] | null) {
    // A GUEST cannot hold a membership. The resolver runs for a caller with no
    // session now — that is what lets a bearer-token claim reach a row policy —
    // so this refuses by name rather than reading `userId` off nothing and
    // querying `where: { userId: undefined }`, which matches the first row with
    // a null column and would hand a stranger someone else's standing.
    if (!user) return noClaim(ctx, { reason: 'refused' })

    // A request names its tenant however the app says; work with no request
    // behind it named one when it was enqueued, and that is the fallback.
    //
    // Without it a job under row tenancy has no legal tenant at all —
    // `tenantFrom` reads a header a queue does not have — so every handler that
    // touches scoped rows reaches for `asSystem()`, which drops the gate, the
    // row policies and the audit actor together to relax exactly one of them
    // (`FJS-384`). The membership row is still READ HERE, for this actor and
    // this tenant, so a caller who lost the membership between asking and
    // running is refused rather than replayed.
    //
    // A tenant's id is not a scope's, so a scope has no fallback: a job queued
    // for workspace 1 would otherwise act in course 1.
    const named = (await from(ctx)) ?? (scoped ? null : requestMeta()?.tenant) ?? null

    // Not the same answer as the one below, and collapsing them produces a
    // refusal that names nothing: *you do not belong to the tenant this
    // request names*, to a request that named none.
    if (!named) return noClaim(ctx, { reason: 'unnamed', namedBy: opts.namedBy })

    // One value names one place. `?workspace_id[not]=9`, a repeated key or a
    // socket frame's object arrives here as a bag or a list, which the lookup
    // below reads as OPERATORS: it matches some membership of this caller's, and
    // the operator would then be emitted as the claim that row is said to prove.
    if (!['string', 'number', 'bigint'].includes(typeof named)) throw new BadRequest(
      `This request names '${column}' with ${Array.isArray(named) ? 'a list' : `a value of type ${typeof named}`}, and it takes one id` +
      (opts.namedBy ? ` — name one with ${opts.namedBy}.` : '.'))

    // asSystem(): membership is what DECIDES this caller's access, so it cannot
    // be read through a client already scoped by that access — and under a
    // declared `@@gate` the membership model is typically unreadable at the
    // level a caller with no standing yet holds.
    const db  = callDb(ctx) as LitestoneClient | undefined
    const sys = typeof db?.asSystem === 'function' ? db.asSystem() : db

    // Reading an unknown property off a Litestone client THROWS rather than
    // answering undefined, so the probe is itself a throwing expression — the
    // same shape `tenantClaimGuard` and `autoFilter` use. Its message names the
    // model and the schema, which is better than anything this function could
    // say, so it travels as it is; the refusal below is for a client that is
    // not Litestone's and simply has nothing there.
    const table = sys?.[opts.model] as { findFirst?: (a: Record<string, unknown>) => Promise<unknown> } | undefined

    if (typeof table?.findFirst !== 'function') throw new BadRequest(
      `membershipClaim: no accessor '${opts.model}' on the client. ` +
      `A model's accessor is its name with a lower first letter — ` +
      `\`model WorkspaceMember\` is \`workspaceMember\`.`,
    )

    const row = await table.findFirst({
      where: { [column]: named, [opts.subject]: (user as { id?: string }).id },
      ...(opts.include?.length
        ? { include: Object.fromEntries(opts.include.map(r => [r, true])) }
        : {}),
    }) as Record<string, unknown> | null

    // The whole of the safety. No row is no claim — a caller naming a tenant
    // they do not belong to comes out of here holding nothing, which is an
    // empty screen and a gate that grades them a stranger, rather than a full
    // one belonging to somebody else.
    if (!row) return noClaim(ctx, { reason: 'refused' })

    // One slot, and its readers ask it about the tenant.
    if (!scoped) ctx.locals[MEMBERSHIP] = row

    const guest = !!opts.standing && !!opts.guests?.includes(String(row[opts.standing]))
    let placeClaim = claimName
    if (guest) {
      const t = tenancyOf(sys)
      if (t?.strategy !== 'row' || t.claim !== claimName || !t.admission) throw new BadRequest(
        `membershipClaim: \`guests\` admits a standing to the tenant without making it a member, and that is ` +
        `a tenancy { strategy row } claim named '${claimName}'. This schema declares ` +
        (t?.strategy === 'row' ? `claim '${t.claim}'.` : 'no row tenancy.'))
      placeClaim = t.admission
    }

    return {
      [placeClaim]: named,
      ...(standingName && opts.standing ? { [standingName]: row[opts.standing] } : {}),
      // An absent column and an empty grant are the same answer and both are
      // legitimate — a membership that holds no capabilities is what a fresh
      // viewer is — so this normalizes rather than refusing. What it will not do
      // is emit a non-list: litestone throws by name on one, naming this
      // resolver, and a JSON column read back as `null` is the ordinary case.
      ...(opts.capabilities ? { capabilities: asCapabilityList(row[opts.capabilities]) } : {}),
    }
  }

  // What this resolver IS, for a tool that has to write it down.
  //
  // A resolver is a function, so the only thing a snapshot can otherwise say
  // about one is its name — and *the app has a resolver called membershipClaim*
  // is not the fact worth committing. Which model proves membership, which
  // column holds the caller, which holds the tenant and what the claims are
  // called are the four that decide who a request turns out to be, and all four
  // are in this closure.
  //
  // `tenantFrom`/`scopeFrom` is deliberately absent — a function, which a diff cannot grade;
  // only the header name `header()` stamps on it is carried, as `headers`.
  // `namedBy` is NOT: it is a constant the app wrote, and once a resolver is
  // installed it is the only static answer to *how does a request name its
  // tenant*, which the tenancy declaration's own `resolve` stops answering.
  // A hand-written resolver may carry a `describe` of its own; one that does not
  // is reported by name, which is honest and is what it is.
  const described = resolver as SelfDescribedResolver
  described.describe = () => ({
    kind:       'membership',
    model:      opts.model,
    subject:    opts.subject,
    tenant:     opts.tenant     ?? null,
    ...(scoped ? { scope: column } : {}),
    standing:   opts.standing   ?? null,
    standingClaim: (standingName && opts.standing) ? standingName : null,
    capabilities: opts.capabilities ?? null,
    claims:     [claimName,
                 ...(standingName && opts.standing ? [standingName] : []),
                 ...(opts.capabilities ? ['capabilities'] : [])],
    include:    opts.include    ?? [],
    namedBy:    opts.namedBy    ?? null,
    ...(opts.guests?.length ? { guests: opts.guests } : {}),
    ...(from.headerName ? { headers: [from.headerName] } : {}),
  })

  return described
}


/** A resolver that can say what it is — `junction principal` reads this, and an
 *  app writing its own may carry one. A plain function that applies a
 *  PRECEDENCE between two sources answers a LIST, one entry per source it
 *  composes (`FJS-D694`). */
export type DescribedResolver = PrincipalResolver & { describe: () => PrincipalDescription | PrincipalDescription[] }

/** A shipped resolver is ONE source and describes itself as one. */
export type SelfDescribedResolver = PrincipalResolver & { describe: () => PrincipalDescription }

/** Every description an installed principal carries: each element of a list,
 *  and each entry a plain function's own `describe()` answers. A function with
 *  none describes nothing, which is reported rather than invented. */
export function describedOf(principal: PrincipalSetting | undefined): Array<{ name: string; described: PrincipalDescription[] }> {
  if (!principal) return []
  return (Array.isArray(principal) ? principal : [principal]).map(fn => {
    const d = typeof (fn as Partial<DescribedResolver>).describe === 'function'
      ? (fn as DescribedResolver).describe() : null
    return { name: resolverName(fn), described: d == null ? [] : Array.isArray(d) ? d : [d] }
  })
}

/**
 * The static half of the list's one rule, graded at `createApp`: two elements
 * that DESCRIBE the same claim name will collide on the first request that
 * makes both emit it, so the boot says so rather than the request.
 */
export function checkPrincipalSetting(principal: PrincipalSetting | undefined): void {
  if (!principal) return
  const list = Array.isArray(principal) ? principal : [principal]
  for (const fn of list) if (typeof fn !== 'function') throw new Error(
    `createApp({ principal }) takes a resolver or a list of resolvers, and an element is ${typeof fn}.`)
  if (!Array.isArray(principal)) return
  // By position, not by name: two bearerClaims are both called bearerClaim.
  const origin = new Map<string, { at: number; name: string }>()
  for (const [at, { name, described }] of describedOf(principal).entries())
    for (const d of described) for (const claim of d.claims) {
      const seen = origin.get(claim)
      if (seen && seen.at !== at) throw new Error(
        `createApp({ principal: [...] }): '${claim}' is described by both #${seen.at + 1} ${seen.name} and ` +
        `#${at + 1} ${name}. A claim name emitted by two resolvers is refused on the request (FJS-D522); ` +
        `a precedence between them is a plain function that applies it and carries its own describe() ` +
        `list (FJS-D694).`)
      origin.set(claim, { at, name })
    }
}

/** What a principal resolver can say about itself to a tool that writes it down. */
export interface PrincipalDescription {
  /** `membership` reads a row the session points at; `bearer` reads a grant
   *  row the token digests to; `signature` verifies the request's own proof —
   *  a blind signature, a signed assertion — and reads no row at all. An
   *  app-written resolver may say any of the three, or its own word. */
  kind:     string
  model:    string | null
  subject:  string | null
  tenant:   string | null
  /** The column naming a scope that is not a tenant — `courseId` (`FJS-D1279`). */
  scope?:   string
  standing: string | null
  /** What the standing is CALLED on the principal. Stated rather than read off
   *  the end of `claims`, which was only the standing while a resolver emitted
   *  exactly two: the third claim took the label the moment one existed. */
  standingClaim?: string | null
  /** The column holding this membership's capability grants, where it has one.
   *  Emitted as `auth().capabilities`, the one claim name the framework fixes. */
  capabilities?: string | null
  /** The claim NAMES this resolver can emit. Never values — a value is a caller. */
  claims:   string[]
  include:  string[]
  /** How a caller names the tenant or the scope, as the app words it. Constant, so committable. */
  namedBy:  string | null
  /** The request headers a caller names this principal with. */
  headers?: string[]
  /** A bearer: what a request carrying a session as well is (`FJS-D832`) —
   *  refused, merged onto the person, or settled by where the token rides.
   *  Stated so the snapshot shows a `merge` where a reviewer reads it. */
  session?: 'refuse' | 'merge' | 'session-wins' | 'token-wins'
}

/**
 * The app's own per-call headers: `http.callHeaders` plus every header the
 * declared principal reads. Read by the CORS allow-list and the socket frame
 * allow-list, so a `header()` the resolver reads is never dropped by either.
 */
export function declaredCallHeaders(app: unknown, config?: { http?: unknown }): string[] {
  const listed = ((config ?? (app as { config?: { http?: unknown } })?.config)?.http as
    { callHeaders?: string[] } | undefined)?.callHeaders ?? []
  const installed = (app as Record<symbol, unknown> | null)?.[PRINCIPAL_RESOLVER] as PrincipalSetting | undefined
  const read = describedOf(installed).flatMap(r => r.described.flatMap(d => d.headers ?? []))
  const seen = new Set<string>()
  return [...listed, ...read].filter(h => !seen.has(h.toLowerCase()) && !!seen.add(h.toLowerCase()))
}

// ─── describePrincipalRealm ──────────────────────────────────────────────────
//
// Who a caller ARRIVES as, and who they BECOME before the Data boundary.
//
// `db/access.snapshot.md` commits the predicate — `workspaceId !=
// auth().workspaceId` — and the `snapshots` CI phase fails a stale one. Nothing
// commits its INPUT: who emits that claim, off which request, verified against
// which model. So a resolver that emits the wrong tenant leaves every artefact
// byte-identical and every read answering somebody else's rows (`FJS-514`).
//
// Read off a BUILT app for the same reason `junction app` is: a resolver is
// wired in application code and no file tree can answer which one an app ended
// up with.
//
// The one thing deliberately NOT derived is the value→level mapping. A standing
// is graded by `getLevel`, which is a function an app passes to `GatePlugin`,
// and a client exposes plugin NAMES rather than instances — so the values are
// reported from the schema's own enum and the mapping is named as app code. The
// check that executes it is litestone's `verifyGateLadder`; guessing it here
// would be a second answer to a question that already has an executed one.

/** The tenancy claim's own name and how a request names its tenant. */
export interface PrincipalRealm {
  tenancy:   { strategy: string; column: string | null; claim: string | null; resolve: string | null } | null
  /** One entry per installed resolver — a list's elements in order, or the one
   *  function — each with every description it answers. Null when none is
   *  installed; an entry with no descriptions is a hand-written resolver that
   *  describes nothing. */
  resolvers: Array<{ name: string; described: PrincipalDescription[] }> | null
  /** Models the schema exempts from tenancy by name. */
  exempt:    string[]
  /** Models scoped through a parent rather than a column of their own. */
  delegated: string[]
  /** Models carrying the tenant column. */
  scoped:    string[]
  /** Whether a schema was reachable at all — false under `strategy database`,
   *  where the client is per request and nothing app-wide holds one. */
  hasSchema: boolean
  /** The standing column's declared values, where it is an enum. */
  standing:  { column: string; claim: string; values: string[] } | null
  /** The config paths a tenant may override (`FJS-D126`), or null where the app
   *  installs no resolver. Empty is a resolver with an empty list, which is a
   *  different statement from no resolver at all. */
  tenantConfigKeys: string[] | null
}

export function describePrincipalRealm(app: unknown, db: unknown): PrincipalRealm | null {
  const installed = (app as Record<symbol, unknown>)?.[PRINCIPAL_RESOLVER] as PrincipalSetting | undefined

  // Two sources and they are not interchangeable. `createApp({ db })` has one
  // client and the declaration is on it; `createApp({ tenants })` has none — a
  // client is per request — so the registry is the only thing holding it, and
  // asking `app.db` there answers *no tenancy* about an app that is nothing but.
  const registry = (app as Record<symbol, unknown>)?.[TENANT_REGISTRY] as
    { tenancy?: ResolvedTenancy | null } | undefined
  const t = tenancyOf(db) ?? registry?.tenancy ?? null

  // The model breakdown needs a schema, and under `strategy database` there is
  // no app-wide client to read one off. Opening a tenant to get it would make a
  // description tool create a database file, so it is reported absent instead —
  // which is also the honest answer: that strategy scopes nothing by predicate,
  // so there is no per-model rule to break down.
  const schema = (db as { $schema?: { models?: ModelLike[]; enums?: EnumLike[] } })?.$schema ?? null
  if (!t && !installed) return null

  const resolvers = installed ? describedOf(installed) : null
  // The standing is one column on one row. Beside a scope's membership the
  // tenant's is the one reported, wherever it sits in the list.
  const standings = resolvers?.flatMap(r => r.described).filter(d => d.standing && d.model) ?? []
  const described = standings.find(d => !d.scope) ?? standings[0] ?? null

  const exempt: string[] = []
  const delegated: string[] = []
  const scoped: string[] = []

  for (const model of schema?.models ?? []) {
    const attrs = model.attributes ?? []
    if (attrs.some(a => a.kind === 'tenant' && a.mode === 'none')) { exempt.push(model.name); continue }
    if (!attrs.some(a => a.kind === 'deny' && a.generated === 'tenancy')) continue
    const column = t?.column
    if (column && model.fields?.some(f => f.name === column)) scoped.push(model.name)
    else delegated.push(model.name)
  }

  // The standing's VALUES where the column is an enum — which is the half a
  // diff can grade. A role added to the ladder and not to the app's `getLevel`
  // is a caller silently graded at whatever the default answers, and the enum
  // gaining a member is the visible edge of it.
  let standing: PrincipalRealm['standing'] = null
  if (described?.standing && described.model) {
    const owner = (schema?.models ?? []).find(m => modelAccessorMatches(m.name, described.model as string))
    const field = owner?.fields?.find(f => f.name === described.standing)
    const values = (schema?.enums ?? []).find(e => e.name === field?.type?.name)?.values ?? []
    standing = { column: `${owner?.name ?? described.model}.${described.standing}`,
                 claim: described.standingClaim ?? described.standing,
                 values: values.map(v => (typeof v === 'string' ? v : (v as { name: string }).name)) }
  }

  return {
    tenancy:  t ? { strategy: t.strategy, column: t.column ?? null, claim: t.claim ?? null,
                    resolve: t.resolve ? describeResolution(t.resolve) : null } : null,
    resolvers,
    hasSchema: !!schema,
    tenantConfigKeys: (app as { tenantConfig?: { keys?: string[] } | null })?.tenantConfig?.keys ?? null,
    exempt, delegated, scoped, standing,
  }
}

interface ModelLike { name: string; attributes?: Array<{ kind?: string; mode?: string; generated?: string }>; fields?: Array<{ name: string; type?: { name?: string } }> }
interface EnumLike  { name: string; values?: Array<string | { name: string }> }

// `workspaceMember` ⇄ `WorkspaceMember`, without importing the inflector for a
// comparison that is a case fold: an accessor is the model name with a lowered
// first letter, and `accessorCandidates` owns the plural direction that this is
// not asking about.
function modelAccessorMatches(modelName: string, accessor: string): boolean {
  return modelName === accessor ||
         modelName.charAt(0).toLowerCase() + modelName.slice(1) === accessor
}

// ─── A write nothing announced ───────────────────────────────────────────────
//
// `callService` is the single announcement point, so a mutation that never went
// through a service told nobody: a `db.asSystem()` write in a job, a raw route
// writing through the client directly, a Litestone plugin. Every open tab kept
// the stale row with a 200 (FJS-010). Litestone's own `onEvent` is fixed at
// `createClient`, which is before Junction exists — `$tapEvents` is the
// post-construction half it grew for this (FJS-D04).
//
// The tap fires for EVERY write, service writes included, so `insideServiceCall()`
// is what stops each mutation being broadcast twice. That check draws the line
// at *did a service announce this*, not *is a request in flight*.
//
// A write announces in one of two shapes, and which one is Litestone's to say
// (`scope`). One that read its row back is broadcast as `created`/`updated`/
// `removed` carrying that row. One that did not — every bulk statement, and a
// `select: false` write — is broadcast as `changed` carrying a count, because
// the only honest answer to *N rows you cannot see have changed* is to ask the
// query again (FJS-307).
//
// Two things it cannot do, both reported rather than guessed:
//
//   • A model no service is built over has nowhere to announce to. Silent by
//     design — an app is free to have tables its API does not expose.
//   • A FUNCTION `channel:` resolver takes `(rows, ctx)`, and an orphan write
//     has no ServiceContext to give it. The bus still fires; the socket
//     broadcast is skipped with one warning per service, because inventing a
//     ctx would hand the app's own resolver a principal nobody authenticated.
// ─── registerAuditMetrics ─────────────────────────────────────────────────
// Put *is the audit trail still being written* on /metrics.
//
// `fireLog` is fire-and-forget by design — the row is a side effect of a write
// that already succeeded and must never fail it — so a trail that has stopped
// recording produces one warning on stderr and then nothing at all, which is
// indistinguishable from an app doing no work. That is the same silence
// `FJS-327` and `FJS-328` were about, one realm over, and the answer there was
// the same: make the absence countable.
//
// Registered rather than polled, and SYNCHRONOUS because `registerMetricsSource`
// takes `fn()` directly — `$logStats()` reads a plain object, so the scrape
// costs nothing and cannot await inside a metrics response.
//
// Silent where the client is not a Litestone one or predates the counters:
// metrics must never be the reason an app does not boot.
export function registerAuditMetrics(app: unknown, db: unknown): void {
  const register = (app as { registerMetricsSource?: (n: string, f: () => unknown) => void })?.registerMetricsSource
  if (typeof register !== 'function') return

  let stats: (() => unknown) | undefined
  // Probed inside a try — a Litestone client throws on an unknown property.
  try { stats = (db as { $logStats?: () => unknown }).$logStats } catch { return }
  if (typeof stats !== 'function') return

  register.call(app, 'audit', () => stats())
}

// ─── installLogContext ────────────────────────────────────────────────────
// Tell the Data boundary WHERE a write came from, so an audit row can be
// joined to the request that caused it.
//
// The trail already recorded who (`actorId`) and what (`model`, `records`,
// `before`/`after`) and nothing at all about the request — no correlation id,
// no ip, no user agent, no tenant — so a log line and the audit row from the
// same request could not be joined by anything. Every audit package in the
// field records ip/user-agent/url; none of them records a correlation id,
// which is the one that makes the rest worth having.
//
// **The direction is forced and is the whole reason this is a closure.**
// Litestone cannot import junction (Invariant 1) and must not learn that a
// request exists; junction hands down a function over its OWN stores and
// litestone calls it when it builds an entry. Same shape as `createClient({
// now })`, and the same reason: the answer changes per call, so it is asked
// for rather than read once.
//
// `source` stands where laravel-auditing puts `url`. A URL is the wrong shape
// here — the same write arrives over HTTP, over a socket frame that has no URL,
// and from a job with no request at all, while `orders.pay` is one answer for
// all three, and `origin` beside it says which of the three it was.
//
// Silent where the client is not a Litestone one, or is too old to have the
// setter: this adds columns to a trail and must never be the reason an app
// does not boot.
// ─── installMadeAt ────────────────────────────────────────────────────────
// Tell the Data boundary WHEN the write in progress was made, where the request
// stated it (`FJS-D469`). A write held on a device and drained hours later
// otherwise stamps `@default(now())` and `@updatedAt` with the moment the
// network came back. Answers nothing on a live call, so the client's own clock
// — an injected one in a test — keeps stamping. Silent where the client has no
// setter, for `installLogContext`'s reason.
export function installMadeAt(db: unknown): (() => void) | null {
  let install: ((fn: unknown) => () => void) | undefined
  try { install = (db as { $madeAt?: (fn: unknown) => () => void }).$madeAt } catch { return null }
  if (typeof install !== 'function') return null
  return install(() => requestMeta()?.madeAt ?? null)
}

export function installLogContext(db: unknown): (() => void) | null {
  let install: ((fn: unknown) => () => void) | undefined
  // Probed inside a try — a Litestone client throws on an unknown property
  // rather than answering undefined.
  try { install = (db as { $logContext?: (fn: unknown) => () => void }).$logContext } catch { return null }
  if (typeof install !== 'function') return null

  return install(() => {
    const meta = requestMeta()
    const call = currentCall()
    // A write with no request behind it — a job, a seed, a migration — answers
    // nulls rather than nothing, so the columns are consistently present.
    return {
      correlationId: meta?.correlationId ?? null,
      source:        call?.service ? `${call.service}.${call.method ?? '?'}` : null,
      origin:        meta?.origin ?? null,
      ip:            meta?.caller?.ip ?? null,
      userAgent:     meta?.caller?.userAgent ?? null,
      // The call's resolved tenant first: `withTenantDb` puts it on locals, and
      // that is the one the rows were actually written under. `meta.tenant` is
      // the other direction — work that STATED its tenant with no request.
      tenant:        (call?.locals?.tenantId as string | undefined) ?? meta?.tenant ?? null,
      // Support mode. The session resolves to the SUBJECT, so nothing below
      // this line knows an operator exists — the trail would file every
      // impersonated write under the person it was done to, which is the
      // failure the feature exists to prevent.
      // An attester and a console's operator name themselves the same way;
      // `runAs` holds them apart, since one needs a person and the other none.
      // A bot acting for somebody is the actor on a write whose client carries
      // no principal too; where it does, litestone reads the bot off it.
      operatorId:    meta?.user?.support?.operatorId ?? delegateOf(meta?.user)?.id ?? meta?.attestedBy?.id ?? meta?.operator?.id ?? null,
      episodeId:     meta?.user?.support?.episodeId  ?? null,
      // An attester and a console name their kind; support mode is `support` to litestone.
      operatorType:  meta?.user?.support ? null : (delegateOf(meta?.user)?.type ?? meta?.attestedBy?.type ?? meta?.operator?.type ?? null),
      // A bearer. `ctx.user` is null for one — that is what keeps the gate
      // at STRANGER(0) — so the principal carries no id and the trail would
      // record the write as a caller with no name. The GRANT is the actor
      // (`FJS-D342`), because revoking one link has to be answerable by *which
      // link did this*, which the subject alone cannot say.
      bearerId:      (call?.locals?.[BEARER] as ResolvedBearer | undefined)?.id ?? null,
      bearerSubject: (call?.locals?.[BEARER] as ResolvedBearer | undefined)?.subject ?? null,
    }
  })
}

// ─── installQueryTelemetry ────────────────────────────────────────────────
//
// Every query the Data boundary runs, on the telemetry bus, attributed to the
// call it happened inside.
//
// **It is installed ONCE on the root client and never per request.** `$tapQuery`
// is a root-client member: a `$setAuth` proxy does not carry it, and a Litestone
// client THROWS on an unknown property rather than answering `undefined`
// (Invariant: `'x' in db`, never `typeof db.x`). The per-request version read
// `typeof scopedDb.$tapQuery` inside `getTable`, so registering ONE telemetry
// listener anywhere turned every AUTHENTICATED service call into a 500 while
// anonymous ones — which hold the root client — kept working (`FJS-673`). The
// devtools console registers four listeners, so opening it in dev killed the
// app for every signed-in user.
//
// Attribution comes from the call in scope rather than from a captured `ctx`,
// which is what makes one tap correct for every concurrent request: the ALS
// store is the only thing that knows which call a query belongs to, and a
// per-request tap on a shared client would have misattributed every one of them.
//
// Observer tier — a throw in a listener is the telemetry bus's problem and must
// never reach the query that was being measured.
export function installQueryTelemetry(
  app: { telemetry?: { emit: (event: string, data: unknown) => void; hasListeners?: () => boolean } },
  db:  unknown
): (() => void) | null {
  const telemetry = app?.telemetry
  if (!telemetry) return null

  let tap: ((fn: (e: LitestoneQueryEvent) => void) => () => void) | undefined
  try {
    const c = db as { $tapQuery?: unknown }
    if (c && typeof c === 'object' && '$tapQuery' in c && typeof c.$tapQuery === 'function')
      tap = c.$tapQuery as typeof tap
  } catch { /* not a Litestone client, or one predating $tapQuery */ }
  if (!tap) return null

  return tap((event: LitestoneQueryEvent) => {
    if (typeof telemetry.hasListeners === 'function' && !telemetry.hasListeners()) return
    const call = currentCall()
    telemetry.emit('litestone.query', {
      ...event,
      telemetryId: call?.telemetryId ?? null,
      isSystem:    !call?.user,
    })
  })
}

export function announceDataWrites(
  app: {
    services: { list: () => string[]; get: (n: string) => unknown; version?: number }
    events?:  { emit: (event: string, data: unknown) => void }
    channels?: unknown
  },
  db: unknown
): () => void {
  // Probed inside a try: a Litestone client THROWS on an unknown property
  // rather than answering undefined, so feature-detection is itself a throwing
  // expression. A client predating $tapEvents, or anything that is not one,
  // simply does not get this — the app runs exactly as it did before.
  let tap: ((fn: (e: LitestoneWriteEvent) => void) => () => void) | undefined
  try {
    const fn = (db as { $tapEvents?: unknown }).$tapEvents
    if (typeof fn === 'function') tap = fn as typeof tap
  } catch { /* not a Litestone client, or an older one */ }
  if (!tap) return () => {}

  const PAST: Record<string, string> = { create: 'created', update: 'updated', remove: 'removed' }

  // model name → EVERY service over it, rebuilt whenever the registry's version
  // moves. Services register during the start phases, after this installer, and
  // a write can arrive before them — a seed, a boot plugin — so an index built
  // on the first write and kept was empty for the life of the process, and every
  // background write after it announced nothing (`FJS-1739`).
  //
  // A SET and not one name (`FJS-765`). Keyed to a single service, whichever
  // claimed a spelling last owned the model and every other service over it was
  // silently unsubscribed from writes it did not make itself — measured on two
  // services over one `Order`: a write through the winner announced only the
  // winner, and an `asSystem()` write announced only the winner, so the loser's
  // subscribers held a stale row with nothing said. Which one won was
  // registration order, so it moved when a file was renamed.
  let index: Map<string, Set<string>> | null = null
  let indexedAt: number | undefined
  const warned = new Set<string>()

  const servicesFor = (model: string): string[] => {
    if (!index || indexedAt !== app.services.version) {
      index = new Map()
      indexedAt = app.services.version
      // ── Every spelling, not one ──────────────────────────────────────────
      //
      // This used to index a single key per service — `svc.model ?? singularize(name)`
      // — and compare it against Litestone's own model name. It never matched
      // for any conventionally named service, so the whole of this function's
      // reason to exist was dead: a write outside its own service announced
      // NOTHING, in every app, since FJS-010 (FJS-464).
      //
      // Two things defeat one key. `svc.model` is an ACCESSOR and may
      // legitimately be the plural — `createService({ model: 'posts' })`
      // is documented and supported — while Litestone announces `Post`. And
      // `singularize(name)` was unreachable, because `buildService` fills
      // `model` with the service NAME when a file declares none, so the `??`
      // never took its right-hand side.
      //
      // `accessorCandidates` is the one owner of the set of spellings a name
      // can take (Invariant 2, the same table `getTable` and `_gateLevels`
      // walk), so both are expanded through it rather than through a rule
      // written again here.
      const claim = (spelling: string | undefined, name: string) => {
        if (!spelling) return
        // The one model it resolves to where the schema can say. Claiming every
        // spelling announced a private `Customer` write as `customerService
        // created`, graded by CustomerService's rules, when both are models.
        const resolved = accessorIfModel(db, spelling)
        for (const candidate of resolved ? [resolved] : accessorCandidates(spelling)) {
          const key = candidate.toLowerCase()
          let set = index!.get(key)
          if (!set) index!.set(key, set = new Set())
          set.add(name)
        }
      }
      // A DECLARED `model:` is the only spelling that service claims; a service
      // that declares none is claimed by its own name. Two passes with the
      // declared one overriding was the old shape and it left the derived claim
      // standing, so a service named `orders` over `model: 'Invoice'` went on
      // receiving `Order` writes — harmless while one name won a key and an
      // extra wrong announcement now that every claimant gets one.
      // A service over no model claims nothing: its name reaching a model is
      // the coincidence `model: null` was written to refuse.
      for (const name of app.services.list()) {
        const svc = app.services.get(name) as { model?: string | null } | undefined
        claim(serviceAccessor({ name, model: svc?.model }) ?? undefined, name)
      }
    }
    const key = model.toLowerCase()
    // The singular fallback covers a model whose name pluralizes irregularly
    // in a way no service name reached — `singularize` and `accessorCandidates`
    // are the same table, so this is one more lookup and not a second rule.
    // Not where the singular is a model of its own: a `Media` write is no news
    // of a `Medium`.
    const single = singularize(model.charAt(0).toLowerCase() + model.slice(1))
    const hit = index.get(key) ?? (accessorIfModel(db, single) ? undefined : index.get(single.toLowerCase()))
    return hit ? [...hit] : []
  }

  // ── A background write is graded exactly as a published one is ──────────
  //
  // `announce()` grades every recipient against the schema (`FJS-D175`); this
  // path did not, so every write that went through no service call — a job, a
  // webhook, a cron, a bulk write, `asSystem()` anywhere — put whole rows on
  // every subscribed socket. Measured on a policied `Order`: the service path
  // reached 0 of 100 anonymous sockets and `asSystem().create` reached 100 of
  // 100 (`FJS-672`).
  //
  // The rule is not re-implemented here: the channel manager owns the fan-out
  // and the cohorts and litestone owns who may read. What this side has to
  // supply is the two facts a `ServiceContext` would have carried — the client
  // the rule lives on, and WHICH model the payload is a row of. The accessor is
  // the service's declared `model:` first and its name only as a fallback, so a
  // service whose name maps to no model still grades rather than refusing
  // everybody (`FJS-700`).
  //
  // A function `channel:` is called here too, with the row and `ctx` null:
  // there is no request, and a function that reads the target off the row --
  // `agency:<row.agencyId>` -- needs none. It used to be skipped, so under
  // row tenancy, where `FJS-D191` makes a per-tenant function channel the only
  // shape that grades, no job, webhook or `asSystem()` write on a tenanted
  // model reached a socket (`FJS-1741`). A write with no row is routed by the
  // tenants Litestone says it touched, each handed over as `{ [column]: id }`.
  type Target = string | { name?: string; send?: (event: string, data: unknown) => void }
  type ChannelFn = (data: unknown, ctx: null) => Target | Target[] | null | false | undefined
  // The column a model's tenant is read from: its own, or its parent's. The
  // block's column answers only for a service over no scoped model.
  const tenantColumn = (accessor: string | null | undefined): string | null => {
    try {
      const client = db as { $tenancy?: { column?: string } | null; $tenantPath?: (a: string) => string[] | null }
      if (accessor && typeof client.$tenantPath === 'function')
        for (const candidate of accessorCandidates(accessor)) {
          const path = client.$tenantPath(candidate)
          if (path) return path.at(-1) ?? null
        }
      return client.$tenancy?.column ?? null
    } catch { return null }
  }
  const warnOnce = (name: string, message: string): void => {
    if (warned.has(name)) return
    warned.add(name)
    console.warn(`[Junction] '${name}' ${message}`)
  }
  const sendToChannel = (
    name: string, event: string, payload: unknown,
    mode: 'row' | 'gate' = 'row', tenants: readonly unknown[] | null = null,
    narrowed: { before: object; removalsOnly?: boolean } | null = null,
  ): void => {
    const svc = app.services.get(name) as { channel?: unknown; model?: string | null; idField?: string } | undefined
    const manager = ('channels' in app ? app.channels : undefined) as {
      channel?:    (n: string) => { send?: (event: string, data: unknown) => void }
      sendGraded?: (
        targets: Target | Target[], event: string, payload: unknown,
        src: { db: unknown; accessor: string; label?: string; before?: object; removalsOnly?: boolean; tenants?: readonly unknown[] | null },
        mode?: 'row' | 'gate'
      ) => Promise<void>
      defaultAnnouncer?: unknown
    } | undefined
    // Resolved as `announceToChannels` resolves it: a declaration, else the
    // app's default, and `false` is the opt-out from both.
    const decl = svc?.channel === undefined ? manager?.defaultAnnouncer ?? undefined : svc.channel
    const send = (targets: Target[]): void => {
      if (typeof manager?.sendGraded === 'function') {
        // Duck-typed like every other reach into the manager here, so a channel
        // implementation predating grading still receives the announcement.
        manager.sendGraded(targets, `${name} ${event}`, payload, {
          db:       db,
          accessor: serviceAccessor({ name, model: svc?.model }) ?? '',
          label:    name,
          ...(mode === 'gate' ? { tenants } : {}),
          ...(narrowed ?? {}),
        }, mode).catch(() => { /* a dead socket is not a background job's problem */ })
        return
      }
      if (narrowed?.removalsOnly) return
      for (const t of targets) {
        const ch = typeof t === 'string' ? manager?.channel?.(t) : t
        if (!ch?.send) continue
        try { ch.send(`${name} ${event}`, payload) }
        catch { /* a dead socket is not a background job's problem */ }
      }
    }
    if (decl === undefined || decl === null || decl === false) {
      // A service announcing through announce() declares no channel, and the
      // removal an update owes is still this side's to send: to the channels
      // the hook resolved for the row (FJS-5156).
      const id = (payload as Record<string, unknown> | null)?.[svc?.idField ?? 'id']
      if (narrowed?.removalsOnly) whenAnnouncedTo(name, id, to => send(to as Target[]))
      return
    }

    let targets: Target[]
    if (typeof decl === 'string') targets = [decl]
    else if (typeof decl === 'function') {
      // A row of a model scoped through its parent carries no tenant column;
      // the function is handed it with the parent's tenant stamped on, and
      // the frame still carries the row as written.
      const column = tenantColumn(serviceAccessor({ name, model: svc?.model }))
      const row    = payload as Record<string, unknown> | null
      const rows   = mode === 'row'
        ? (column && row && typeof row === 'object' && !(column in row) && tenants?.length
          ? tenants.map(id => ({ ...row, [column]: id }))
          : [payload])
        : column ? (tenants ?? []).map(id => ({ [column]: id })) : []
      if (!rows.length) {
        warnOnce(name, 'declares a function channel: and a write with no row and no tenant reached it ' +
          'outside any service call, so it went to the event bus but not to any socket. A bulk write on ' +
          'a model that carries the tenancy column names its tenants; one scoped through its parent does not.')
        return
      }
      const found = new Set<Target>()
      for (const row of rows) {
        let got: ReturnType<ChannelFn>
        try { got = (decl as ChannelFn)(row, null) }
        catch (err) {
          warnOnce(name, `has a channel: function that threw for a write outside any service call, where ` +
            `ctx is null: ${(err as Error)?.message ?? err}. Read the channel off the row, the way ` +
            `agency:<row.agencyId> does, and fall back to ctx only when there is one.`)
          return
        }
        for (const t of Array.isArray(got) ? got : [got]) if (t) found.add(t)
      }
      targets = [...found]
      if (!targets.length) return
    }
    else return

    send(targets)
  }

  // Covered only for a ROW the call announces. A write with no row -- a
  // bulk `{count}` or a `select: false` -- is never one of them: suppressing it
  // by service name hid every sibling a method wrote, and a renumber's
  // `updateMany` over 2,800 rows reached no socket and no bus subscriber
  // (`FJS-1308`). A single-row write to a sibling is the same miss one row at a
  // time, so the question is asked of the row's id, and held until the call
  // knows its rows (`FJS-1357`).
  const coveredByCall = (name: string, row: unknown, announce: () => void, removed = false): boolean => {
    const svc = app.services.get(name) as { idField?: string } | undefined
    const id  = (row as Record<string, unknown>)[svc?.idField ?? 'id']
    return coveredWrite(name, id, announce, removed)
  }

  // ── A write that changes who may read ANOTHER model's rows ──────────────
  //
  // A frame is graded against the row that was written, so a revoked Share
  // reached no page store: the page row never changed, the reader kept it on
  // screen, and a grantee was never shown it (`FJS-1738`). Litestone answers
  // which models a read policy reaches (`$readReach`), and every service over a
  // model whose read reaches the written one is told `changed`, count-only and
  // graded by the gate as a bulk write is, so its stores re-read (`FJS-D597`).
  // A covering service call does not cover these: it announces its own row.
  //
  // Coalesced per tick and per service, because a grant copied down a tree
  // writes one row per page and one re-read answers all of them.
  let dependents: Map<string, Set<string>> | null = null
  let dependentsAt: number | undefined
  const modelOf = new Map<string, string>()
  const readColumnsOf = new Map<string, Set<string>>()
  const selfFrom = new Set<string>()

  const dependentsOf = (model: string): string[] => {
    if (!dependents || dependentsAt !== app.services.version) {
      dependents   = new Map()
      dependentsAt = app.services.version
      modelOf.clear()
      readColumnsOf.clear()
      selfFrom.clear()
      for (const name of app.services.list()) {
        const svc      = app.services.get(name) as { model?: string | null } | undefined
        const accessor = serviceAccessor({ name, model: svc?.model })
        if (!accessor) continue
        // Every spelling, as `servicesFor` does: Litestone's accessor index is
        // exact, and a service named `pages` with no `model:` asked `pages` and
        // reached nothing, so no Share or PageAccess write ever regraded it.
        const reachBy = (probe: '$readReach' | '$fromReach'): string[] => {
          try {
            const fn = (db as Record<string, ((a: string) => string[]) | undefined>)[probe]
            if (typeof fn === 'function')
              for (const candidate of accessorCandidates(accessor)) {
                const reach = fn(candidate)
                if (reach.length) return reach
              }
          } catch { /* a client predating the probe, or a name it does not know */ }
          return []
        }
        const spellings = new Set(accessorCandidates(accessor).map(c => c.toLowerCase()))
        // The columns of each reached model a read verdict reads, so a write
        // that touches none of them regrades nothing (`FJS-3127`). A client
        // predating the probe answers none, and then every write regrades.
        // `$fromColumns` is the same for an `@from`: a model it leaves out
        // moves a value on any write.
        const columnsBy = (probe: '$readColumns' | '$fromColumns'): Record<string, string[]> => {
          try {
            const fn = (db as Record<string, ((a: string) => Record<string, string[]>) | undefined>)[probe]
            if (typeof fn === 'function')
              for (const candidate of accessorCandidates(accessor)) {
                const answer = fn(candidate)
                if (Object.keys(answer).length)
                  return Object.fromEntries(Object.entries(answer).map(([m, c]) => [m.toLowerCase(), c]))
              }
          } catch { /* an unknown name */ }
          return {}
        }
        const readBy = columnsBy('$readColumns')
        const fromBy = columnsBy('$fromColumns')
        // `$fromReach` joins `$readReach` as a reason to re-read: an `@from`
        // count moves when a CHILD is written and the parent row never does, so
        // no frame names it (`FJS-2632`). A model reading its own table through
        // an `@from` (a Task counting sub-Tasks) is announced for the CHILD row
        // by its own write and not for the parent whose count moved, so that
        // service is regraded too (`FJS-2919`); a self-reach through a read
        // policy is the written row itself and stays out.
        const readReached = reachBy('$readReach')
        const fromReached = new Set(reachBy('$fromReach').map(m => m.toLowerCase()))
        const readKeys    = new Set(readReached.map(m => m.toLowerCase()))
        for (const reached of [...readReached, ...reachBy('$fromReach')]) {
          const key = reached.toLowerCase()
          if (spellings.has(key)) {
            modelOf.set(name, reached)
            if (!fromReached.has(key)) continue
            selfFrom.add(name)
          }
          let set = dependents.get(key)
          if (!set) dependents.set(key, set = new Set())
          set.add(name)
          // A model reached both ways narrows only when both name its columns:
          // an aggregate is recomputed under each reader's policy on the child.
          const read = readKeys.has(key) ? readBy[key] : []
          const from = fromReached.has(key) ? fromBy[key] : []
          if (read && from) readColumnsOf.set(`${name}\0${key}`, new Set([...read, ...from]))
        }
      }
    }
    const hit = dependents.get(model.toLowerCase())
    if (!hit) return []
    const own = new Set(servicesFor(model))
    return [...hit].filter(name => !own.has(name) || selfFrom.has(name))
  }

  // The tenants a write touched: its row's column, or the list a count carries.
  // A dependent is in the written row's tenant, so its regrade is routed there.
  const tenantsOf = (e: LitestoneWriteEvent): unknown[] => {
    if (e.tenants) return e.tenants
    const column = tenantColumn(e.model)
    const row = (e.event === 'transition' ? e.record : e.result) as Record<string, unknown> | null | undefined
    return column && row && row[column] != null ? [row[column]] : []
  }

  let pending: Map<string, Set<unknown>> | null = null
  // Whether an update left every column the dependent's read reads of the
  // written model as it was; an event without both rows (a bulk write, a
  // cross-process one) says nothing.
  const leavesGradeAlone = (name: string, e: LitestoneWriteEvent): boolean => {
    if (e.event !== 'update' || e.scope !== 'row') return false
    const read = readColumnsOf.get(`${name}\0${e.model.toLowerCase()}`)
    if (!read) return false
    const tenant = tenantColumn(e.model)
    return columnsUnmoved(tenant ? [...read, tenant] : read, e.before, e.result)
  }

  const regrade = (e: LitestoneWriteEvent): void => {
    const names = dependentsOf(e.model).filter(name => !leavesGradeAlone(name, e))
    if (!names.length) return
    if (!pending) {
      pending = new Map()
      setImmediate(() => {
        const due = pending!
        pending = null
        for (const [name, tenants] of due) {
          const detail = { model: modelOf.get(name) ?? name, operation: 'regrade', count: null }
          app.events?.emit(`${name}:changed`, detail)
          sendToChannel(name, 'changed', detail, 'gate', [...tenants])
        }
      })
    }
    const tenants = tenantsOf(e)
    for (const name of names) {
      let set = pending.get(name)
      if (!set) pending.set(name, set = new Set())
      for (const t of tenants) set.add(t)
    }
  }

  return tap((e) => {
    if (!e.model) return
    if (e.event === 'transition' || PAST[e.event as string]) regrade(e)

    // ── A state move ──────────────────────────────────────────────────────
    // A transition is a row change and announces like one. It arrives under
    // its own event name rather than a CRUD one, and this used to drop it —
    // so a move made outside the service that OWNS the model reached no bus
    // subscriber and no open tab. That is not a rare shape: a webhook settling
    // an order, a job advancing a state, anything calling `db.x.transition()`
    // from another service. The same failure as the bulk writes in FJS-307,
    // and just as silent: the write succeeds, the screen does not move.
    //
    // Announced under the MOVE's name (`orders pay`), which is exactly what
    // callService announces when the same transition goes through the owning
    // service — so a subscriber has one event to handle either way, and the
    // browser store's custom-method branch already merges it as a patch.
    if (e.event === 'transition') {
      if (!e.transition) return
      const record = e.record
      for (const name of servicesFor(e.model)) {
        const rowless = record === null || record === undefined
        const announce = () => {
          app.events?.emit(`${name}:${e.transition}`, record)
          sendToChannel(name, e.transition!, record, 'row', e.tenants ?? null)
        }
        if (!rowless && coveredByCall(name, record, announce)) continue
        // No row to hand over — the same position a `select: false` write is in
        // below, and it takes the same answer rather than a guess.
        if (rowless) {
          const detail = { model: e.model, operation: e.transition, count: e.count ?? 1 }
          app.events?.emit(`${name}:changed`, detail)
          sendToChannel(name, 'changed', detail, 'gate', e.tenants ?? null)
          continue
        }
        announce()
      }
      return
    }

    const past = PAST[e.event as string]
    if (!past) return
    // A named move is announced by the `transition` event above, and Litestone
    // sets this key on the update only when that event is really coming. One
    // write is one announcement — a store merging the same row twice is
    // harmless and a handler that appends or counts or raises a toast is not
    // (the rule `refuseDoubleBroadcast` enforces for the service path).
    // The removal it owes is the exception: the `transition` event carries no
    // before-image, so a reader the move took the row from is told here.
    if (e.transition) {
      if (e.result && e.before && typeof e.before === 'object')
        for (const name of servicesFor(e.model))
          sendToChannel(name, past, e.result, 'row', e.tenants ?? null, { before: e.before, removalsOnly: true })
      return
    }
    const row = e.result
    // The write is already covered by callService's announcement point — but
    // only for the service that call is running, and only for the rows it
    // announces. A write to ANOTHER model from inside a hook (the audit row an
    // orders hook writes) is not covered by `orders created` and still
    // announces under its own name.
    //
    // The comparison survives the emitter's setImmediate because ALS propagates
    // to a callback through the scheduling, so the store read here is the one
    // that was active at the write.
    //
    // Under a transaction it is not, and that is what the commit scope answers:
    // litestone BUFFERS a transaction's events to the commit, so they arrive
    // with the OUTERMOST call's span in force and this comparison misses for
    // every inner one — measured, three events for one nested create
    // (`FJS-682`). `announcedInCommitScope` is the same question asked of the
    // transaction rather than of the call.
    //
    // The removal an update owes is the one part of its announcement a covering
    // call cannot make: only the tap holds the before-image, so it sends the
    // removals itself and the call's frame (or the held one) goes without them
    // (`FJS-1742`).
    const before = e.event === 'update' && e.before && typeof e.before === 'object' ? e.before as object : null
    for (const name of servicesFor(e.model)) {
      const announce = (withRemoval = false) => {
        app.events?.emit(`${name}:${past}`, row)
        sendToChannel(name, past, row, 'row', e.tenants ?? null, withRemoval && before ? { before } : null)
      }
      if (row !== null && row !== undefined && coveredByCall(name, row, () => announce(), e.event === 'remove')) {
        if (before) sendToChannel(name, past, row, 'row', e.tenants ?? null, { before, removalsOnly: true })
        continue
      }

    // ── A write with no row to hand over ──────────────────────────────────
    // Two arrive here and they are the same problem: a bulk statement answers
    // `{count}` and never built the rows, and a `select: false` write skipped
    // its RETURNING. Both changed rows some open list is showing. Dropping them
    // is what this line used to do, so a job that `createMany`d a hundred rows
    // left every tab stale with a 200 (FJS-307).
    //
    // One name for all three operations, because the only honest answer on the
    // other side is the same for each: ask the query again. Which operation it
    // was travels in the payload for a bus subscriber that cares.
      if (row === null || row === undefined) {
        const detail = { model: e.model, operation: e.operation ?? past, count: e.count ?? null }
        app.events?.emit(`${name}:changed`, { ...detail, where: e.where })
        // `where` stops at the bus, which is in-process. A channel goes to every
        // subscribed browser and a filter is made of the caller's own values —
        // `deleteMany({ where: { resetToken } })` would put one on the wire.
        sendToChannel(name, 'changed', detail, 'gate', e.tenants ?? null)
        continue
      }

      announce(true)
    }
  })
}

// ─── Tenancy ─────────────────────────────────────────────────────────────────
//
// Which tenant a request is for is a Data-realm declaration — `tenancy { }` in
// the schema — and an API-realm question, because only the request knows the
// host, the header and the principal. So the DECISION is asked of Litestone
// (`registry.tenantFor(...)`, which applies the declared `resolve`) and this
// side contributes what a transport has and what a refusal's status code is.
// The alternative was a second reading of `resolve subdomain` living up here,
// which is how two answers to one question drift apart.
//
// Two strategies, two shapes of work:
//
//   database  one file per tenant. The client itself changes per request, so
//             this hook resolves the id and swaps `$.db`.
//   row       one database, a tenant column. Nothing to swap — the policies
//             compiled from the schema already scope every query by the
//             principal's own claim. What CAN go wrong is a principal that
//             carries no claim, which reads as an empty screen with a 200, and
//             `tenantClaimGuard` refuses that by name.

export interface TenantResolution { kind: 'subdomain' | 'header' | 'claim'; name: string | null }

export interface ResolvedTenancy {
  strategy: 'database' | 'row'
  column?:  string
  claim?:   string
  /** Row tenancy: the claim a caller admitted without being a member carries
   *  in place of `claim` (`FJS-D1100`). Named by litestone, never derived here. */
  admission?: string
  /** Row tenancy: the claim an operator of the app carries, which a method
   *  declared `tenant: false` requires (`FJS-D2320`). Named by litestone. */
  platform?: string
  resolve?: TenantResolution | null
}

/** The surface `withTenantDb` needs — a Litestone TenantRegistry satisfies it. */
export interface TenantRegistryLike {
  tenancy?:   ResolvedTenancy | null
  /**
   * The parsed schema, for a reader that needs declarations and no rows. Under
   * `strategy database` there is no app-wide client to read `@@gate` off, and
   * opening a tenant to get one would make a description tool create a file.
   */
  schema?:    unknown
  tenantFor?: (from: { host?: string | null; headers?: Record<string, unknown> | null; principal?: unknown }) => string | null
  get:        (id: string) => Promise<LitestoneClient>
  exists?:    (id: string) => boolean
  /**
   * Pin a pooled client for the length of this request; the returned function
   * releases it. Optional, because the registry is duck-typed across the
   * dependency boundary and an older litestone has no pool lease.
   *
   * Without it the pool cannot tell a client a request is holding from one
   * nobody has, so it must never close what it evicted and the handles come
   * back only on a collection that file-descriptor pressure does not trigger
   * (`FJS-640`). A request IS the unit of work here, so this is the one place
   * that answer is already known.
   */
  retain?:    (id: string) => () => void
  /** Told of every client the pool opens, a reopened one included. */
  onOpen?:    (fn: (db: LitestoneClient, id: string) => void) => () => void
}

declare module './context.ts' {
  interface ServiceContextLocals {
    /**
     * The tenant this call is for. Assigned under BOTH strategies and read by
     * everything downstream that needs the answer — `tenantOf(ctx)` is the
     * accessor.
     *
     * Two assignment points and no third: `withTenantDb`, which resolves it
     * from the request under `strategy database`, and `applyClaims`, which
     * lifts it off the principal under `strategy row` when the claim it merged
     * is the one the schema names. Before it was assigned under row tenancy at
     * all, three subsystems with no request in hand — the cache key, the
     * outbox relay, a queued job — each answered the question themselves and
     * each answered it wrong.
     */
    tenantId?: string
  }
}

/**
 * Which tenant is this call for — one owner, both strategies.
 *
 * `null` where the app declares no tenancy, and where a call legitimately has
 * no tenant: an anonymous read under `strategy row`, a service over a
 * `@@tenant(none)` model, a job the app runs on its own behalf.
 */
export function tenantOf(ctx: ServiceContext): string | null {
  return ctx.locals?.tenantId ?? null
}

/** The tenancy declaration off a client, or null. Reading an unknown property
 *  off a Litestone client THROWS, so the probe is itself a throwing
 *  expression — the same shape `tenantClaimGuard` and `autoFilter` use. */
function tenancyOf(client: unknown): ResolvedTenancy | null {
  try { return (client as { $tenancy?: ResolvedTenancy | null })?.$tenancy ?? null } catch { return null }
}

/**
 * Under `strategy row`, put the tenant where a reader with no principal can
 * find it.
 *
 * Nothing swaps a client on this strategy, so the tenant exists only as a
 * value inside the principal — which is unreachable for a cache key built
 * from a service and a query, for a relay sweeping a table, and for a job
 * running an hour after the request that asked for it.
 *
 * The claim is named by the schema and never guessed. `tenancy { claim }`
 * says which one carries the tenant, so a cart token or an invitation claim —
 * both legitimate claims on a principal — set nothing here.
 *
 * Two sources and the resolver's answer wins: a resolver runs per call and is
 * the reason `membershipClaim` exists, where `sessionFields` fixes the value
 * at sign-in for an app whose caller has one tenant for the life of a session.
 */
function liftRowTenant(ctx: ServiceContext, client: unknown, claims?: PrincipalClaims): void {
  const t = tenancyOf(client)
  if (t?.strategy !== 'row' || !t.claim) return

  const held       = (from: Record<string, unknown> | undefined) =>
    from?.[t.claim!] ?? (t.admission ? from?.[t.admission] : undefined)
  const user       = ctx.user
  const value      = held(claims) ?? (user ? held(toDataPrincipal(user) as Record<string, unknown>) : undefined)

  if (value != null) ctx.locals.tenantId = String(value)
}

/**
 * Take the tenant off a call whose method declared `tenant: false`.
 *
 * Off `ctx.user` and not only off the client: `getTable()` re-derives its
 * scoped copy from `ctx.user`, and an operator whose session holds a tenant
 * would have `$.db.asSystem()` keep it and pay one shop out of every shop.
 */
function dropTenantClaim(ctx: ServiceContext, db: unknown): void {
  const t = tenancyOf(db)
  if (t?.strategy !== 'row' || !t.claim) return
  delete ctx.locals.tenantId

  const client = db as LitestoneClient
  const user   = ctx.user
  if (!user) { setCallClient(ctx, client); return }

  // Cleared rather than deleted, since a pair is rebuilt by laying claims over
  // each side.
  const none      = { [t.claim]: undefined, ...(t.admission ? { [t.admission]: undefined } : {}) }
  const principal = freezeUser(withClaims(user, none, none)) as unknown as typeof user
  setPrincipal(ctx, principal)
  setCallClient(ctx, client.$setAuth(toDataPrincipal(principal)))
}

/**
 * What is wrong with an app's `tenant: false` declarations, one sentence per
 * service, for `check-authoring`. A resolver is a function, so what it answers
 * is read off its `describe()`: one that describes nothing is refused, since a
 * method that spans tenants must not open on a claim nobody states.
 */
export function platformMethodFindings(
  services:  Iterable<{ name?: string; _platformMethods?: string[] }>,
  db:        unknown,
  principal: PrincipalSetting | undefined,
): string[] {
  const spanning = [...services].filter(s => s._platformMethods?.length)
  if (!spanning.length) return []

  const t = tenancyOf(db)
  if (t?.strategy !== 'row' || !t.platform) return spanning.map(s =>
    `service '${s.name}': ${s._platformMethods!.join(', ')} declares tenant: false, which lifts the tenant guard of ` +
    `\`tenancy { strategy row }\`, and this app declares no row tenancy. Drop it.`)

  const sources = (db as { $schema?: { claimSources?: Record<string, unknown> } }).$schema?.claimSources ?? {}
  if (t.platform in sources) return []
  if (describedOf(principal).some(r => r.described.some(d => d.claims.includes(t.platform!)))) return []
  return spanning.map(s =>
    `service '${s.name}': ${s._platformMethods!.join(', ')} declares tenant: false, which only a caller holding ` +
    `'${t.platform}' may call, and no principal resolver describes that claim. Add a resolver to ` +
    `createApp({ principal: [...] }) that answers { ${t.platform}: true } for the app's own operators, and ` +
    `carries a describe() naming it in \`claims\`.`)
}

/**
 * Under `strategy row`, the app's own principal holds the tenant the app
 * stated for this unit of work.
 *
 * A person's claim is a fact about THEM — a membership row, a session field —
 * and the tenant `runAs` names is only where the work points, so it grants a
 * person nothing (`FJS-D361`). The app's own principal is different: nothing
 * can prove it belongs to a tenant, because it belongs to every tenant, and the
 * tenant was stated by the app itself — `runAs(null, { tenant })`, or the
 * `tenant_id` caravan recorded at dispatch and re-binds. Without this a cron job
 * dispatched into a tenant was refused every scoped row it wrote, and the only
 * ways through were `asSystem()` — gate, row policies and audit actor dropped
 * together — or a resolver granting the claim on nothing (`FJS-1924`).
 *
 * Matched by id against `createApp({ system })`, the check `runAs` makes. The
 * request meta's tenant is set by `runAs` alone, never by a transport.
 */
function statedTenantClaim(
  ctx:    ServiceContext,
  client: unknown,
  system: { id?: string | number } | null | undefined,
): PrincipalClaims | null {
  if (system?.id == null) return null
  const t = tenancyOf(client)
  if (t?.strategy !== 'row' || !t.claim) return null

  const user = ctx.user as { id?: string | number } | null | undefined
  if (user?.id == null || String(user.id) !== String(system.id)) return null
  if ((toDataPrincipal(user) as Record<string, unknown>)[t.claim] != null) return null

  const tenant = requestMeta()?.tenant
  return tenant == null ? null : { [t.claim]: tenant }
}

/**
 * Tap a tenant's client for writes that went through no service — once.
 *
 * `announceDataWrites` is installed on the app's ONE client by `createApp({ db })`.
 * Under `createApp({ tenants })` there is no such client: a shop is a file and
 * the client is per request. So the tap is installed the first time each
 * tenant's client is seen, and a `WeakSet` keeps it to once — a client evicted
 * from the pool and reopened is a new object and is tapped again, which is
 * exactly right.
 *
 * Without it the whole seam is off under `strategy database`: a job writing
 * with `asSystem()`, a webhook moving a row through a Litestone client, a bulk
 * write — none of them reach an open tab. Measured in `example`, where a signed
 * payment webhook settled an order and the seller's screen stayed on `pending`
 * with nothing logged (`FJS-489`); the same shape as `FJS-010` and `FJS-464`,
 * one strategy over.
 */
const _tapped = new WeakSet<object>()
function tapTenantWrites(app: unknown, client: unknown, tenantId: string): void {
  if (!client || typeof client !== 'object' || _tapped.has(client as object)) return
  if (!app || typeof app !== 'object') return
  _tapped.add(client as object)
  const observers = (app as Record<symbol, Set<(client: unknown, tenantId: string) => void> | undefined>)[TENANT_CLIENT_OBSERVERS]
  for (const observe of observers ?? []) {
    try { observe(client, tenantId) } catch (err) {
      ;(app as { logger?: { error?: (msg: string, err: unknown) => void } }).logger?.error?.('[Junction] an onTenantClient observer threw', err)
    }
  }
  announceDataWrites(app as Parameters<typeof announceDataWrites>[0], client)
  // The audit trail's provenance, on the same *once per tenant client* seam and
  // for the same reason: under `strategy database` there is no one app client
  // to install it on, and a per-tenant trail with no correlation id is the same
  // hole one strategy over.
  installLogContext(client)
  installMadeAt(client)
  // Same seam, same reason: `$tapQuery` is a root-client member and there is no
  // one app client to tap under `strategy database`.
  installQueryTelemetry(app as Parameters<typeof installQueryTelemetry>[0], client)
}

/**
 * around hook: put THIS tenant's client on `$.db`.
 *
 * Installed by `createApp({ tenants })`. It replaces `withLitestoneDb` rather
 * than composing with it — an app has one `$.db` and two hooks
 * assigning it is a race decided by hook order.
 */
export function withTenantDb(registry: TenantRegistryLike, principal?: PrincipalSetting): import('./hooks.ts').AroundHook {
  return dataHook(async function withTenantDb(ctx, next) {
    const dataPrincipal = ctx.user ? toDataPrincipal(ctx.user) : null
    const headers   = (ctx.caller?.headers ?? {}) as Record<string, unknown>
    const host      = (headers.host ?? headers.Host ?? null) as string | null

    // A caller may STATE the tenant — `app.service('x').find({ locals: { tenantId } })`
    // — and that is the only way work with no request behind it can name one.
    // A job, a scheduled sweep and a webhook replay all arrive with no host, no
    // header and often no principal.
    //
    // The ambient tenant sits between the two: `app.runAs(actor, { tenant })`
    // puts it on the request meta, so a queued job resolves to the tenant that
    // enqueued it without every handler having to thread `locals` through
    // every call it makes. A per-call `locals.tenantId` still wins, because a
    // job legitimately addressing a second tenant said so on the call.
    const stated  = ctx.locals.tenantId
    const ambient = requestMeta()?.tenant ?? null
    const id = stated ?? ambient ?? registry.tenantFor?.({ host, headers, principal: dataPrincipal }) ?? null

    if (!id) {
      const how = registry.tenancy?.resolve
      throw new BadRequest(
        `No tenant on this request. The schema resolves a tenant by ` +
        `${how ? describeResolution(how) : 'nothing — the tenancy block declares no `resolve`'}` +
        `${host ? `, and this request's Host is '${host}'` : ''}. ` +
        `Work with no request behind it names its tenant explicitly: ` +
        `app.runAs(actor, { tenant }, fn) for a whole unit of work, or ` +
        `app.service(name).method(…, { locals: { tenantId } }) for one call.`,
      )
    }

    let client: LitestoneClient
    try {
      client = await registry.get(id)
    } catch (err) {
      // The registry answers one sentence for "no such tenant" and this is the
      // boundary that owns its status. Anything else is a real failure and
      // travels as one.
      const msg = (err as Error)?.message ?? ''
      if (msg.includes('does not exist')) throw new NotFound(`No tenant '${id}'`)
      throw err
    }

    // Hold the pool's lease for exactly as long as this request uses the
    // client. The pool may evict it under us at any point — that is what a
    // pool at capacity does — and the lease is what makes eviction defer the
    // close instead of tearing the connection out mid-request. Released in the
    // `finally` below, on the error path too.
    const release = registry.retain?.(id) ?? (() => {})

    try {
      // The tap goes on the TENANT's client, not on a scoped view of it: a
      // scoped client is a proxy built per call, and tapping one would announce
      // for the length of that call and no longer.
      tapTenantWrites((ctx as { app?: unknown }).app, client, id)

      ctx.locals.tenantId = id
      setCallClient(ctx, dataPrincipal && typeof client?.$setAuth === 'function'
        ? client.$setAuth(dataPrincipal)
        : client)

      // A standing is orthogonal to WHICH DATABASE the tenant lives in — an app
      // on this strategy can still want a per-request level — so the resolver
      // runs here too, against the tenant's own client. Wiring it to one strategy
      // would make `createApp({ tenants, principal })` silently do nothing.
      //
      // For a GUEST as well as for a session, exactly as `withLitestoneDb` does
      // twenty lines up. These two hooks are one seam wearing two names, and this
      // one kept the older half of it: a resolver that runs only for a caller who
      // already has a principal cannot serve the population it exists for. In
      // `example` that is a shopper with no account — the cart token is a claim
      // and nothing else can carry it — so every basket call answered 404 under
      // `strategy database` and only under it (`FJS-490`).
      await establishClaims(ctx, client, principal)
      resolveCallerFilter(ctx)

      await warmTenantConfig(ctx)

      guardReadCall(ctx)
      await next()
    } finally {
      release()
    }
  })
}

function describeResolution(r: TenantResolution): string {
  if (r.kind === 'subdomain') return 'the request subdomain'
  if (r.kind === 'header')    return `the '${r.name}' header`
  return `the '${r.name}' claim on the principal`
}

const _rowScoped = new WeakMap<object, Map<string, boolean>>()

/** Does this accessor's model carry the tenancy column the schema desugared? */
function isRowScoped(client: unknown, accessor: string): boolean {
  const c = client as { $schema?: { models?: Array<{ name: string; attributes?: Array<{ generated?: string }> }> } } | null
  if (!c || typeof c !== 'object' || !c.$schema?.models) return false

  const key = schemaKey(c)
  let per = _rowScoped.get(key)
  if (!per) { per = new Map(); _rowScoped.set(key, per) }
  if (per.has(accessor)) return per.get(accessor)!

  const model  = modelNamedBy(c.$schema.models, accessor)
  const scoped = !!model?.attributes?.some(a => a.generated === 'tenancy')
  per.set(accessor, scoped)
  return scoped
}

/**
 * Is this caller an operator of the app, under `strategy row` (`FJS-D2320`)? A
 * level cannot say: the gate grades a tenant's own admin as high. Where a bot
 * is acting for somebody, both must hold the claim.
 */
export function holdsPlatform(user: object, tenancy: Pick<ResolvedTenancy, 'platform'>): boolean {
  const claim = tenancy.platform
  if (!claim) return false
  const sides = standingsOf(user) ?? [user]
  return sides.every(side => !!(side as Record<string, unknown>)[claim])
}

/**
 * before hook: a signed-in caller with no tenant claim sees nothing, loudly.
 *
 * Under `tenancy { strategy row }` every scoped model compiles the claim into
 * its WHERE, so a principal that carries no claim matches no row — a 200 with
 * an empty list, on every screen, which is indistinguishable from a tenant that
 * genuinely has no data. Almost always it means the app never put the column on
 * the session (`sessionFields` in `@frontierjs/auth`).
 *
 * Anonymous is deliberately NOT this hook's business: nobody is not a caller
 * missing a claim, and refusing there would break every public read the app's
 * own `@@gate` and `@@allow` are there to grade.
 */
export function tenantClaimGuard(db: unknown): (ctx: ServiceContext) => void {
  return function tenantClaimGuard(ctx: ServiceContext): void {
    const tenancy = tenancyOf(db)
    if (!tenancy || tenancy.strategy !== 'row' || !tenancy.claim) return

    const user = ctx.user

    // Ahead of every return below: a caller holding a tenant is the one this
    // must stop, since the gate grades a shop's own admin as high as the
    // platform's operator (`FJS-D2320`). Both sides of a pair must hold it.
    if (ctx.locals.platformCall) {
      if (!user) throw new Unauthorized('Authentication required')
      if (holdsPlatform(user, tenancy)) return
      throw new Forbidden(
        `'${ctx.service}.${ctx.method}' spans every tenant, and this caller does not hold ` +
        `'${tenancy.platform}'. A standing inside one tenant does not admit to it, however high.`)
    }

    if (!user) return

    const principal = toDataPrincipal(user) as Record<string, unknown>
    const tenantIn  = (p: Record<string, unknown>) =>
      p[tenancy.claim!] ?? (tenancy.admission ? p[tenancy.admission] : undefined)
    const held   = tenantIn(principal)
    const acting = delegateOf(user)
    const theirs = acting ? tenantIn(acting.standing) : held
    if (held != null && theirs != null && String(held) === String(theirs)) return

    if (!isRowScoped(db, ctx.service)) return

    // The person belongs here and the bot acting for them does not.
    if (held != null) throw new Forbidden(
      `The ${acting!.type} acting for you does not belong to the '${tenancy.claim}' this request names, and ` +
      `'${ctx.service}' is scoped to it by the schema. Add it there, or do this yourself.`)

    // Never 401 in any branch. The caller PROVED who they are — a 401 is what a
    // client is built to answer by discarding the token and bouncing to
    // sign-in, so naming a tenant you do not belong to would sign you out of
    // the one you do.
    if (ctx.locals[RESOLVED]) {
      const no = ctx.locals[NO_CLAIM] as NoClaim | undefined

      // An incomplete request rather than a refused one, so 400. Without the
      // split, a caller who named no tenant is told they do not belong to the
      // one this request names, which names nothing.
      if (no?.reason === 'unnamed') throw new BadRequest(
        `This request names no '${tenancy.claim}', and '${ctx.service}' is scoped to it by the schema` +
        (no.namedBy ? ` — name one with ${no.namedBy}.` : '.'),
      )

      throw new Forbidden(
        `You do not belong to the '${tenancy.claim}' this request names, and '${ctx.service}' is scoped ` +
        `to it by the schema. Nothing here is readable at that standing.`,
      )
    }

    throw new Forbidden(
      `This session carries no '${tenancy.claim}', and '${ctx.service}' is scoped to it by the schema — ` +
      `every read would answer an empty list and every write would be refused. ` +
      `Put the column on the session (sessionFields in @frontierjs/auth) when a caller has ONE tenant ` +
      `for the life of a session; resolve it per request with createApp({ principal }) when they have ` +
      `several and pick one — membershipClaim() is the shipped resolver. Or mark the model @@tenant(none).`,
    )
  }
}

export interface LitestoneJsonSchema {
  $schema?: string
  $defs:    Record<string, LitestoneModelDef | LitestoneEnumDef | LitestoneTypeDef | LitestoneFileDef>
}

interface LitestoneModelDef {
  type:                  'object'
  title?:                string
  properties:            Record<string, LiJsonProp>
  required?:             string[]
  additionalProperties?: boolean
}

interface LitestoneEnumDef {
  type:   'string'
  enum:   unknown[]
  title?: string
}

interface LitestoneTypeDef {
  type:                  'object'
  title?:                string
  properties:            Record<string, LiJsonProp>
  required?:             string[]
  additionalProperties?: boolean
}

interface LitestoneFileDef {
  type:                'object'
  'x-litestone-file':  true
  description?:        string
  properties?:         Record<string, unknown>
  required?:           string[]
}

interface LiJsonProp {
  type?:             string | string[]
  format?:           string
  $ref?:             string
  anyOf?:            LiJsonProp[]
  enum?:             unknown[]
  items?:            LiJsonProp
  minLength?:        number
  maxLength?:        number
  minItems?:         number
  maxItems?:         number
  minimum?:          number
  maximum?:          number
  exclusiveMinimum?: number
  exclusiveMaximum?: number
  pattern?:          string
  default?:          unknown
  readOnly?:         boolean
  'x-transforms'?:   string[]
  'x-datetime'?:     { text: true }
}

/**
 * The seed's generated JSON Schema for an app, or null where there is no
 * Litestone client. Exported so the OpenAPI generator can resolve a declared
 * `input:` type NAME into a shape without deriving it a second way — the
 * derivation, its cache and its dynamic import of litestone stay here, which
 * is the whole reason this module is the adapter.
 */
export function appJsonSchema(app: { db?: unknown }, mode: JsonSchemaMode = 'create'): Promise<LitestoneJsonSchema | null> {
  return _deriveJsonSchema(app?.db, mode)
}

/**
 * `input` compiles a type an `input:` names: required-ness as `create`, and a
 * member typed by another type graded by that type's rules. A MODEL's typed
 * Json column stays a bare object — Litestone's validateTypedJson grades it at
 * the write, and a `{ $merge }` patch is not the type's shape.
 */
export function jsonSchemaToJunctionSchema(
  modelName:  string,
  fullSchema: LitestoneJsonSchema,
  mode:       'create' | 'update' | 'input' = 'create'
): Schema {
  const modelDef = fullSchema.$defs[modelName]
  if (!modelDef || modelDef.type !== 'object') {
    throw new Error(`Litestone: no object definition found for model '${modelName}'`)
  }

  const required =
    (mode !== 'update' ? (modelDef as LitestoneModelDef).required : undefined) ?? []
  const schema: Schema = {}

  for (const [field, prop] of Object.entries(
    (modelDef as LitestoneModelDef).properties ?? {}
  )) {
    const def = mapProp(prop, field, required, fullSchema.$defs, mode === 'input')

    // A `readOnly` column's default belongs to the DATA BOUNDARY, not to this
    // validator — on either mode.
    //
    // Litestone emits `readOnly` for every column the caller may not write:
    // `@system`, a tenancy-stamped column, `@version`, `@from`, `@derived`.
    // Several of those also carry a `@default`, and the two together were fatal
    // in create mode: validate() fills a default in for any absent key, so the
    // payload reaching the model named a column the caller never sent, and the
    // Data boundary refused it BY NAME — correctly, and about a key nobody
    // wrote. A `redemptions Int @default(0) @system` made its model uncreatable
    // through any service, with a 403 quoting a column the request did not
    // contain (`FJS-504`).
    //
    // Nothing is lost by dropping it: the default is declared in the seed and
    // Litestone applies it at the write, which is where a default a caller may
    // not override has to be applied anyway.
    if (prop.readOnly === true) delete def.default

    // A PATCH must not invent a value for a key the caller did not send.
    //
    // `mode: 'update'` already drops required-ness — a partial body is the
    // whole point — but it kept every field's `default`, and validate() fills a
    // default in for any absent key. So `PATCH /orders/3 {"note":"x"}` was
    // rewritten as `{ note: 'x', status: 'pending', total: 0, active: true, … }`
    // before it ever reached the model.
    //
    // On an ordinary column that silently reset it. On a column under
    // `@@transitions` it was worse and, mercifully, loud: patching one unrelated
    // field on a shipped order answered
    //   409 Cannot transition order.status from 'shipped' to 'pending'
    // which reads as a bug in the state machine and is not one. Found
    // 2026-08-06 by a Caravan job trying to write a tracking code.
    if (mode === 'update') delete def.default

    schema[field] = def
  }

  return schema
}

/**
 * Presentation travels with the FIELD, not with the type it references.
 *
 * `title` is `@label("Customer")` and `x-messages` is the author's wording for
 * each rule. Both are read off the field's own schema and never off a $ref
 * target: Litestone titles every enum $def with the type name, so following the
 * ref would make `status OrderStatus` call itself "OrderStatus" in every message
 * it appears in. Sierra's field-rules reads them the same way, from the same
 * document, which is what makes the browser and the server say one sentence.
 */
function mapProp(
  prop:     LiJsonProp,
  field:    string,
  required: string[],
  defs:     Record<string, LitestoneModelDef | LitestoneEnumDef | LitestoneTypeDef | LitestoneFileDef>,
  nested    = false,
): FieldDef {
  const def = _mapProp(prop, field, required, defs, nested)
  const raw = prop as LiJsonProp & { title?: string; 'x-messages'?: Record<string, string> }
  if (typeof raw.title === 'string') def.label = raw.title
  const messages = raw['x-messages']
  if (messages && typeof messages === 'object') def.messages = messages
  return def
}

// A member typed by another `type` carries that type's rules, or validate()
// passes `contact.email: 'nope'` whole — and no Data boundary stands behind an
// `input:` to refuse it later (FJS-2128). Memoized per `$defs` and registered
// before its members are mapped, so `type Node { children Node[] }` closes on
// itself rather than recursing without end.
const _nestedSchemas = new WeakMap<object, Map<string, Schema>>()

function nestedSchema(
  name: string,
  def:  LitestoneTypeDef,
  defs: Record<string, LitestoneModelDef | LitestoneEnumDef | LitestoneTypeDef | LitestoneFileDef>
): Schema {
  let byName = _nestedSchemas.get(defs)
  if (!byName) _nestedSchemas.set(defs, byName = new Map())
  const known = byName.get(name)
  if (known) return known
  const schema: Schema = {}
  byName.set(name, schema)
  for (const [field, prop] of Object.entries(def.properties ?? {})) {
    schema[field] = mapProp(prop, field, def.required ?? [], defs, true)
  }
  return schema
}

function _mapProp(
  prop:     LiJsonProp,
  field:    string,
  required: string[],
  defs:     Record<string, LitestoneModelDef | LitestoneEnumDef | LitestoneTypeDef | LitestoneFileDef>,
  nested:   boolean,
): FieldDef {
  if (Array.isArray(prop.type)) {
    const nonNullType = prop.type.find((t) => t !== 'null')
    const synth: LiJsonProp = { ...prop, type: nonNullType }
    const def = _mapProp(synth, field, required, defs, nested)
    def.nullable = true
    return def
  }

  let inner    = prop
  let nullable = false

  if (prop.anyOf) {
    const nonNull = prop.anyOf.find((p) => p.type !== 'null')
    if (nonNull) {
      inner    = { ...nonNull, default: nonNull.default ?? prop.default }
      nullable = true
    }
  }

  if (inner.$ref) {
    const refName = inner.$ref.replace(/^#\/\$defs\//, '')
    const refDef  = defs[refName]

    if (refDef && (refDef as LitestoneFileDef)['x-litestone-file'] === true) {
      return {
        type:     'any',
        required: required.includes(field) || undefined,
        nullable: nullable || undefined,
        default:  inner.default,
      }
    }

    if (refDef && refDef.type === 'object' && !('x-litestone-file' in refDef)) {
      return {
        type:     'object',
        required: required.includes(field) || undefined,
        nullable: nullable || undefined,
        default:  inner.default,
        schema:   nested ? nestedSchema(refName, refDef as LitestoneTypeDef, defs) : undefined,
      }
    }

    const enumDef = refDef as LitestoneEnumDef | undefined
    return {
      type:     'string',
      required: required.includes(field) || undefined,
      nullable: nullable || undefined,
      enum:     enumDef?.enum ?? [],
      default:  inner.default,
    }
  }

  const def: FieldDef = {
    type:     resolveType(inner),
    required: required.includes(field) || undefined,
    nullable: nullable || undefined,
    default:  inner.default,
  }

  if (inner.minLength !== undefined) def.minLength = inner.minLength
  if (inner.maxLength !== undefined) def.maxLength = inner.maxLength
  if (inner.minItems  !== undefined) def.minItems  = inner.minItems
  if (inner.maxItems  !== undefined) def.maxItems  = inner.maxItems
  if (inner.minimum   !== undefined) def.min       = inner.minimum
  if (inner.maximum   !== undefined) def.max       = inner.maximum
  if (inner.exclusiveMinimum !== undefined) def.exclusiveMin = inner.exclusiveMinimum
  if (inner.exclusiveMaximum !== undefined) def.exclusiveMax = inner.exclusiveMaximum
  if (inner.type === 'integer') def.integer = true
  if (inner['x-datetime'])      def.text    = true
  if (inner.enum)               def.enum    = inner.enum
  if (inner.pattern !== undefined) def.pattern = inner.pattern
  if (inner['x-transforms']?.length) def.transforms = inner['x-transforms']

  if (def.type === 'array' && inner.items) {
    def.items = mapProp(inner.items, `${field}[]`, [], defs, nested)
  }

  return def
}

function resolveType(prop: LiJsonProp): FieldDef['type'] {
  switch (prop.format) {
    case 'email':    return 'email'
    case 'uri':
    case 'url':      return 'url'
    case 'uuid':     return 'uuid'
    case 'date-time': return 'instant'
    case 'date':      return 'plainDate'
  }

  switch (prop.type as string) {
    case 'string':  return 'string'
    case 'integer':
    case 'number':  return 'number'
    case 'boolean': return 'boolean'
    case 'array':   return 'array'
    case 'object':  return 'object'
    default:        return 'any'
  }
}

// (LitestoneServiceConfig + LITESTONE_RESERVED lived here to serve
// createLitestoneService, which was folded into createService. Both were dead
// after that merge — the config type described options for a factory that no
// longer existed, and the reserved-key set had no readers. Use
// ServiceDefinition and SERVICE_OPTION_KEYS from core/service.ts.)


/**
 * A one-line summary of the Data realm, for the startup banner.
 *
 * `createApp({ db })` accepts anything table-shaped, so everything here is
 * duck-typed and any failure means "not a Litestone client" rather than an
 * error — a raw bun:sqlite handle has no `$schema` and simply gets no line.
 *
 * What it reports and why:
 *
 *   models      how many the schema actually parsed. The question this whole
 *               line exists to answer is "did the seed load at all", and a
 *               count is the shortest honest form of it.
 *   enums       cheap, and a missing enum is a common cause of a $ref that
 *               will not resolve in the browser later.
 *   gated       n/total. A schema where this reads 0/24 is a schema whose
 *               access control is not declared, which is worth seeing daily.
 *   databases   name → RESOLVED path (driver). The resolved path is the point:
 *               a declared `database main { path … }` silently overrides
 *               createClient's `db:` option, so the file being written is not
 *               always the file that was passed.
 */
export function describeDataRealm(db: unknown): Record<string, unknown> | null {
  const realm = readDataRealm(db)
  if (!realm) return null
  const stores = realm.stores.map(d => `${d.name} → ${d.path} (${d.driver})`)
  return {
    models:    realm.models,
    enums:     realm.enums || undefined,
    gated:     `${realm.gated}/${realm.models}`,
    databases: stores.length ? stores.join(', ') : undefined,
    cwd:       realm.cwd,
  }
}

/**
 * The same reading as `describeDataRealm`, as the facts `fli dev` prints on one
 * row. `gated` appears only when a model is not, since 16/16 says nothing a
 * person acts on; a database keeps its path, for `FJS-449`'s reason, and drops
 * the driver only where it is the default.
 */
export function dataRealmFacts(db: unknown): string[] | null {
  const realm = readDataRealm(db)
  if (!realm) return null
  return [
    `${realm.models} models`,
    ...(realm.gated < realm.models ? [`${realm.gated}/${realm.models} gated`] : []),
    ...realm.stores.map(d => `${d.name} ${d.path}${d.driver === 'sqlite' ? '' : ` (${d.driver})`}`),
  ]
}

function readDataRealm(db: unknown): {
  models: number, enums: number, gated: number, cwd: string,
  stores: { name: string, path: string, driver: string }[],
} | null {
  try {
    const client = db as {
      $schema?: { models?: unknown[]; enums?: unknown[] }
      $databases?: Record<string, { driver?: string; path?: string }>
    }
    const models = client?.$schema?.models
    if (!Array.isArray(models) || models.length === 0) return null

    const gated = models.filter(m =>
      Array.isArray((m as { attributes?: { kind?: string }[] }).attributes) &&
      (m as { attributes: { kind?: string }[] }).attributes.some(a => a?.kind === 'gate')
    ).length

    const enums = client?.$schema?.enums
    const dbs   = client?.$databases ?? {}

    // Absolute paths are correct and unreadable, so anything under the process
    // CWD still prints relative to it — but the CWD is printed BESIDE them, and
    // that is the whole point rather than a detail.
    //
    // Shortening alone is what hid `FJS-449`. A path is resolved against the
    // process CWD, so a command run from the wrong directory opens a different
    // file — and then printing that file relative to the same CWD renders the
    // right answer and the catastrophic one character-identical: `litestone
    // studio` in `db/` served an empty `db/db/shop.db` for nineteen hours
    // logging `./db/shop.db`, exactly what a correct run logs. A path outside
    // the CWD prints absolute, which is now a signal rather than noise.
    const cwd = process.cwd()
    const short = (p?: string) =>
      !p ? '?' : p.startsWith(cwd + '/') ? '.' + p.slice(cwd.length) : p

    return {
      models: models.length,
      enums:  Array.isArray(enums) ? enums.length : 0,
      gated,
      cwd,
      stores: Object.entries(dbs).map(([name, d]) => ({ name, path: short(d?.path), driver: d?.driver ?? '?' })),
    }
  } catch {
    return null           // not a Litestone client — say nothing rather than throw
  }
}
