// core/envelope.ts
// The result envelope — one module, one owner.
//
// `{ kind, object, data, errors, total?, limit?, offset? }` is the framework's
// most-traveled shape. It used to be built in one place and taken apart in
// TWELVE others, each with its own idea of the rules:
//
//   bridge.toResponse   list → keep whole, single → unwrap unless $wrap
//   app.service()       flat .data — silently dropped total/limit/offset
//   callService         flat .data, for auto-events
//   channels.announce   list → keep, else .data ?? raw   ("mirror HTTP bridge")
//   channels ws handler the same rule, hand-copied
//   client find()       flat .data — browser could not paginate either
//   client resource()   flat .data
//   hooks-builtin       'object' in result
//   devtools            result.object === 'list'
//   service.ts          'object' in raw, to detect an already-wrapped value
//
// They had already drifted: the same find() returned a full envelope over HTTP
// and a bare array to internal and browser callers, so `total` was reachable
// from curl and from nowhere else. The July password leak came from the same
// root — protect() stripped fields off the WRAPPER instead of the record,
// because "the result" meant two different things in two files.
//
// Detection used to be `'object' in value`, which is true of any object with an
// `object` key — a record with a column called `object` was indistinguishable
// from an envelope. isServiceResult() checks the discriminant instead.

import { CRUD_METHODS } from './methods.ts'

const CRUD = new Set<string>(CRUD_METHODS)

// ─── Shape ────────────────────────────────────────────────────────────────

/** Discriminant. `single` carries one record, `list` carries an array. */
export type ResultKind = 'single' | 'list'

export interface ServiceResult<T = unknown> {
  /**
   * What this envelope holds. THE field to branch on — every consumer used to
   * infer it, each slightly differently (`object === 'list'`, `Array.isArray`,
   * `'data' in x`). Now it is stated.
   */
  kind:    ResultKind
  /**
   * The service that produced it — 'posts', not 'Post' and not 'list'.
   * Stable across both kinds, so a client can key a cache or a type off it
   * without first working out which kind it is holding.
   */
  object:  string
  data:    T
  /** Partial failures, for bulk writes. Always [] otherwise. */
  errors:  unknown[]

  // Pagination — `list` only, and only when the source paginated.
  /**
   * How many rows the filter matches, or `null` where no COUNT ran: the
   * keyset path and `$total: false` (`FJS-D1713`). Never the page's length,
   * which would make a capped list claim to be complete.
   */
  total?:  number | null
  limit?:  number
  offset?: number

  /**
   * The far edge of this window, opaque, or `null` where there is not one
   * (`FJS-D145`).
   *
   * A live list grows rather than stepping: it sends this back as `$after` to
   * take the next slice, which is a keyset scan and never skips or repeats a
   * row the way an offset does under a moving list. Minted from the last row a
   * page already holds, so an ordinary page carries one at no extra cost and a
   * caller that never grows a window pays nothing for it.
   */
  endCursor?: string | null
  /** Is there anything past this window? Answered on both paths. */
  hasMore?:   boolean
}

export type ListResult<T = unknown>   = ServiceResult<T[]>   & { kind: 'list' }
export type SingleResult<T = unknown> = ServiceResult<T>     & { kind: 'single' }

// ─── Guard ────────────────────────────────────────────────────────────────

/**
 * True only for a real envelope.
 *
 * Deliberately strict: it tests the discriminant AND that `data` is present,
 * so a plain record that happens to carry an `object` or `data` column is not
 * mistaken for one. The loose `'object' in value` check it replaces would
 * classify `{ object: 'satellite' }` — a perfectly ordinary row — as an
 * envelope and hand the caller its `data` (undefined) instead of the row.
 *
 * `errors` is the fourth signal and it is what keeps the guard structural. A row
 * carrying `kind`, `object` AND `data` still matched — and `kind: 'list'` was the
 * damaging half, because a list envelope is kept whole, so protect() stripped
 * inside the row's `data` column and the row's own protected siblings went out
 * intact. `single()` and `list()` always set `errors`; a row will not, and the
 * pre-`kind` wire shape an older server sends (`{ object, data, total }`) fails
 * on the discriminant before reaching here.
 *
 * Four signals rather than a Symbol brand, because the trigger was measured
 * rather than argued: across every schema in this repo and the imported corpora,
 * no model carries even two of the three columns together. The brand is the
 * answer if one ever does.
 */
export function isServiceResult<T = unknown>(value: unknown): value is ServiceResult<T> {
  if (value === null || typeof value !== 'object') return false
  const v = value as Record<string, unknown>
  return (v.kind === 'single' || v.kind === 'list')
    && 'data'   in v
    && 'object' in v
    && Array.isArray(v.errors)
}

/** True for a list envelope specifically. */
export function isListResult<T = unknown>(value: unknown): value is ListResult<T> {
  return isServiceResult(value) && value.kind === 'list'
}

// ─── Constructors ─────────────────────────────────────────────────────────
// Use these rather than object literals. A hook that short-circuits by setting
// ctx.result (caching, custom methods, stubs) has to produce a well-formed
// envelope, and hand-rolling one is how fields go missing.

export function single<T>(object: string, data: T, errors: unknown[] = []): SingleResult<T> {
  return { kind: 'single', object, data, errors }
}

export function list<T>(
  object: string,
  data:   T[],
  meta:   { total?: number | null; limit?: number; offset?: number
            endCursor?: string | null; hasMore?: boolean } = {},
  errors: unknown[] = []
): ListResult<T> {
  const out: ListResult<T> = { kind: 'list', object, data, errors }
  if (meta.total  !== undefined) out.total  = meta.total
  if (meta.limit  !== undefined) out.limit  = meta.limit
  if (meta.offset !== undefined) out.offset = meta.offset
  if (meta.endCursor !== undefined) out.endCursor = meta.endCursor
  if (meta.hasMore   !== undefined) out.hasMore   = meta.hasMore
  return out
}

// ─── Shape errors ─────────────────────────────────────────────────────────

/**
 * A method answered a shape its own contract cannot carry.
 *
 * One class for one question — *is this the shape this method promised* — asked
 * at both ends: the service layer asks it of a method's return value, the
 * browser client asks it of what arrived on the wire. Two names for one question
 * is how the two ends drift.
 *
 * It exists because the alternative was guessing, and both guesses cost a
 * session. `find` answering one object became an EMPTY list in the browser
 * (`FJS-144`), and a list carrying a summary beside its rows had the summary
 * dropped by `wrapResult` with no warning, no error and a 200 (`FJS-140`) — a
 * picker that offered widgets it could not fill in.
 *
 * `status` is 500 and not negotiable: every case is a service returning
 * something it should not, never a caller asking for something it may not.
 */
export class ResultShapeError extends Error {
  readonly service:  string
  readonly method:   string
  readonly received: unknown
  readonly status = 500

  constructor(service: string, method: string, received: unknown, reason: string) {
    super(`${service}.${method}() ${reason}`)
    this.name     = 'ResultShapeError'
    this.service  = service
    this.method   = method
    this.received = received
  }
}

/** What arrived, in enough detail to recognize the return statement that sent it. */
export function describeShape(value: unknown): string {
  if (value === null)      return 'null'
  if (value === undefined) return 'nothing'
  if (Array.isArray(value)) return `an array of ${value.length}`
  if (typeof value !== 'object') return `a ${typeof value} (${JSON.stringify(value)})`
  const keys = Object.keys(value as object)
  return keys.length
    ? `an object with keys ${keys.slice(0, 8).join(', ')}${keys.length > 8 ? ', …' : ''}`
    : 'an empty object'
}

// ─── Wrap ─────────────────────────────────────────────────────────────────

/**
 * Everything a list envelope carries. A key outside this set has no home in one
 * — which is the whole of `FJS-140`: `{ total, data, statSources }` used to be
 * rebuilt from the first two and the third was gone, so the browser got the
 * rows and none of the vocabulary needed to render them.
 */
// `kind` and `object` are in it because the client asks this of what came off
// the wire: a pre-`kind` envelope from an older server is `{ object: 'list',
// data, total }`, and reading its own field names as strays would refuse it.
// What a list answer may carry. A key not in here is refused loudly rather
// than dropped, because a rebuild keeps only what this set names and a summary
// riding alongside the rows would vanish in silence. `endCursor`/`hasMore` are
// the window's two (`FJS-D145`).
const LIST_KEYS = new Set([
  'data', 'total', 'limit', 'offset', 'skip', 'errors', 'kind', 'object',
  'endCursor', 'hasMore',
])

// Named rather than duck-typed on one property, because each of these reaches a
// service by a different mistake: a Response is a raw-route handler's return
// value used in the wrong place, a ReadableStream is a body someone built by
// hand, and an async generator is the shape people reach for first when they
// want to stream and have not read that a channel already does it.
export function describeStream(raw: unknown): string | null {
  if (raw === null || typeof raw !== 'object') return null
  if (typeof Response      !== 'undefined' && raw instanceof Response)      return 'a Response'
  if (typeof ReadableStream !== 'undefined' && raw instanceof ReadableStream) return 'a ReadableStream'
  const r = raw as Record<string | symbol, unknown>
  if (typeof r.getReader === 'function')             return 'a stream'
  if (typeof r[Symbol.asyncIterator] === 'function') return 'an async iterable'
  return null
}

/**
 * A stream is not a result — `FJS-D13`. Refused by name rather than wrapped,
 * because wrapping one is silent and total: a Response and a ReadableStream
 * both have no enumerable own properties, so they serialize to `data: {}` and
 * the caller gets an empty object with a 200. `arrived` says who produced it —
 * the method, or a hook that assigned `ctx.result` and so never reached
 * `wrapResult`.
 */
export function refuseStream(raw: unknown, object: string, method: string, arrived: string): void {
  const streaming = describeStream(raw)
  if (!streaming) return
  throw new ResultShapeError(
    object, method || 'method', raw,
    `${arrived} ${streaming}. A stream is not a result: the envelope says what a ` +
    `call RETURNED — one record or a page of them, with total/limit/offset — and ` +
    `a stream returns nothing and then repeatedly. A custom method that answers in ` +
    `frames declares stream: true in methods: (FJS-D1031); otherwise stream from a ` +
    `raw route with ctx.sse(), or announce on a channel. A file download is a raw route too: call ` +
    `this service from it as the caller and encode what it returns (FJS-D573).`
  )
}

/** `{ data: [...], …pagination }` or not a list at all. `data` MUST be an array. */
function listShape(raw: unknown): { data: unknown[]; extra: string[] } | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  // Requiring the array is what stops `{ data: {…}, total: 3 }` becoming a
  // "list" whose data is an object — a shape that passes isListResult() and
  // reaches the browser as a list nothing can iterate.
  if (!Array.isArray(r.data)) return null
  return { data: r.data, extra: Object.keys(r).filter((k) => !LIST_KEYS.has(k)) }
}

/**
 * Raw service-method output → envelope.
 *
 *   find            → a list, or it throws
 *   { data, errors} → a list — the bulk partial-write protocol, any method
 *   Array           → a list from a CRUD verb (bulk patch/remove); a single
 *                     from a custom method, so the caller gets the array
 *   Anything else   → single
 *
 * **The METHOD decides, not the shape.** It used to be shape alone: any
 * `{ data, total }` was rebuilt as a paginated list, whatever method produced
 * it, and every sibling key was dropped in the rebuild. So a custom method
 * answering rows plus a summary lost the summary (`FJS-140`), and a `find`
 * answering one object was quietly wrapped as a `single` that the browser then
 * read as an empty list (`FJS-144`). Both are the same mistake — guessing what
 * a method meant from what it happened to return — and `find` is the only
 * method that promises a list, so it is the only one that gets one built for it.
 * A custom method answering `{ data, total, anythingElse }` is now a `single`, which
 * unwraps whole and loses nothing.
 *
 * A custom method's array is a single for the same reason (`FJS-D937`): a
 * list exists to carry total/limit/offset, a bare array has none, and as a list
 * it reached `invoke()` as `{ kind, data }` while an object answer arrived bare
 * -- so every caller had to know which the method returned, and 28 app sites
 * hedged with `answer?.data ?? answer`.
 */
export function wrapResult(raw: unknown, object: string, method = ''): ServiceResult {
  if (Array.isArray(raw)) {
    return method && !CRUD.has(method) ? single(object, raw) : list(object, raw)
  }

  refuseStream(raw, object, method, 'answered')

  const shaped = listShape(raw)
  const isBulk = shaped !== null && Array.isArray((raw as Record<string, unknown>).errors)

  if (method === 'find' || isBulk) {
    if (!shaped) {
      throw new ResultShapeError(
        object, method || 'find', raw,
        `answered ${describeShape(raw)}, not a list. find returns an array, or ` +
        `{ data: [...] } with total/limit/offset. A method that answers one thing ` +
        `gives it a name and is called as a custom method.`
      )
    }
    if (shaped.extra.length) {
      throw new ResultShapeError(
        object, method || 'find', raw,
        `answered a list carrying ${shaped.extra.join(', ')}, which a list envelope ` +
        `does not carry — it holds data, total, limit, offset and errors, and a rebuild ` +
        `drops the rest. A summary alongside rows is its own named method.`
      )
    }
    const p = raw as {
      total?: number | null; limit?: number; offset?: number; skip?: number
      endCursor?: string | null; hasMore?: boolean; errors?: unknown
    }
    // `errors` is the field a client reads to decide partial failure, and this
    // branch is shared by `find` and by a bulk write — but only the bulk half
    // asked whether it was an array. So a `find` answering `{ data, errors:
    // 'oops' }` put that string in the envelope's `errors` slot and shipped it
    // to every consumer, each of which then has to survive a shape the type
    // says is impossible. The same refusal its two siblings above already give.
    if (p.errors !== undefined && !Array.isArray(p.errors)) {
      throw new ResultShapeError(
        object, method || 'find', raw,
        `answered a list whose \`errors\` is ${describeShape(p.errors)}, not an array. ` +
        `\`errors\` is the partial-failure list a caller reads to find out WHICH rows ` +
        `were rejected — one { data, error } per failure — and anything else in that ` +
        `slot reaches every client as a shape nothing is written to handle.`
      )
    }
    // Canonical pagination field is `offset`; `skip` accepted from services
    // written Feathers-style so it isn't silently dropped.
    return list(object, shaped.data, {
      total:  p.total,
      limit:  p.limit,
      offset: p.offset ?? p.skip,
      endCursor: p.endCursor,
      hasMore:   p.hasMore,
    }, (p.errors as unknown[] | undefined) ?? [])
  }

  return single(object, raw)
}

// ─── Partial failure ──────────────────────────────────────────────────────

/**
 * One failed record in a bulk write.
 *
 * The pairing is the point: `data` is the input that failed and `error` is why,
 * so a caller can tell WHICH of fifty rows was rejected rather than being told
 * "some subset broke". This is the shape Feathers' 2017 envelope proposal
 * (issue #562) specified and never shipped — the migration cost across its
 * ecosystem killed it. Junction had no such lock-in.
 */
export interface BulkFailure {
  data:  unknown
  /**
   * In process, the value the row's write threw. Over a wire, the error body
   * the boundary gives that value, so a row's refusal reads as any other.
   */
  error: unknown
}

/**
 * Where a validation hook parks rows it rejected, for the service to report.
 *
 * Validation runs as a `before` hook and a bulk write is decided in the method,
 * so the two need a channel. Without one, validating element-wise meant the
 * FIRST bad row threw a 400 and partial success was unreachable — the most
 * obvious bulk case (one malformed row out of fifty) could never succeed
 * partially, which is the entire point of the feature.
 */
export const BULK_FAILURES = '__bulkFailures'

/**
 * Validate each row, keeping the good ones and parking the rest.
 *
 * Returns the rows that passed. Failures are appended to
 * `ctx.locals[BULK_FAILURES]` — appended, not replaced, so gate/validate/custom
 * hooks can each contribute without clobbering one another.
 */
export function partitionBulk<TIn, TOut = TIn>(
  ctx:   { locals: Record<string, unknown> },
  rows:  TIn[],
  parse: (row: TIn) => TOut
): TOut[] {
  const valid: TOut[] = []
  const failures = (ctx.locals[BULK_FAILURES] as BulkFailure[] | undefined) ?? []

  for (const row of rows) {
    try   { valid.push(parse(row)) }
    catch (err) { failures.push(toBulkFailure(row, err)) }
  }

  ctx.locals[BULK_FAILURES] = failures
  return valid
}

export function toBulkFailure(data: unknown, err: unknown): BulkFailure {
  return { data, error: err }
}

export const isBulkFailure = (v: unknown): v is BulkFailure =>
  v != null && typeof v === 'object' && 'data' in v && 'error' in v

// ─── Unwrap ───────────────────────────────────────────────────────────────

export interface UnwrapOptions {
  /**
   * What a `list` envelope becomes.
   *
   *   'envelope' — keep it whole, so total/limit/offset survive (default)
   *   'data'     — just the rows
   */
  list?: 'envelope' | 'data'
  /**
   * What a `single` envelope becomes.
   *
   *   'data'     — the record (default)
   *   'envelope' — keep it whole
   */
  single?: 'data' | 'envelope'
}

/**
 * Envelope → what a consumer wants, per the one rule the framework has:
 * **a list keeps its envelope, a single unwraps to the record.**
 *
 * A list carries metadata that has nowhere else to live, and a single does
 * not — that asymmetry is the whole design, and every consumer that reduced
 * it to "take .data" is how `total` became unreachable from everywhere except
 * curl.
 *
 * Non-envelopes pass through untouched, so this is safe on a value that may
 * or may not be wrapped (cache hits, hook-set results, bypass methods).
 */
export function unwrapResult(value: unknown, opts: UnwrapOptions = {}): unknown {
  if (!isServiceResult(value)) return value

  if (value.kind === 'list') {
    return (opts.list ?? 'envelope') === 'envelope' ? value : value.data
  }
  return (opts.single ?? 'data') === 'data' ? value.data : value
}

/** The record(s) inside, whatever the kind. For consumers that only want rows. */
export function resultData(value: unknown): unknown {
  return isServiceResult(value) ? value.data : value
}
