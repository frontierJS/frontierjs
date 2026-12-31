// core/errors.ts
// Named HTTP error classes, and the one body a refusal answers with
// (`FJS-D2536`). Throw a class anywhere in the stack; the transport writes it.

import { redactBy } from '@frontierjs/toolbelt/redact'
import { FAULTS, faultOf, type FaultKind } from '@frontierjs/toolbelt/fault'
import { isBulkFailure } from './envelope.ts'

/**
 * One thing wrong with the request, as code writes it: a place in the body by
 * `path`, or a query key by `parameter`. Litestone throws the first shape.
 */
export type Issue =
  | { path: readonly (string | number)[], message: string }
  | { parameter: string, message: string }

/** An `Issue` as the body states it: `path` is an RFC 6901 pointer (`FJS-D2534`). */
export type ProblemEntry =
  | { pointer: string, detail: string }
  | { parameter: string, detail: string }

/** What a refusal answers, as `application/problem+json` (RFC 9457). */
export interface ProblemBody {
  type:       string
  title:      string
  status:     number
  detail:     string
  kind:       FaultKind
  retryable:  boolean
  /** The correlation id of the request, where it had one. */
  instance?:  string
  errors?:    ProblemEntry[]
  /** Beside `errors`, for a refused count or an unknown `$` name (`FJS-D2537`). */
  value?:     unknown
  max?:       number
  available?: readonly string[]
  /** The payload the thrown class declared, whole (`FJS-D2538`). */
  data?:      unknown
}

export const PROBLEM_MEDIA_TYPE = 'application/problem+json'

// RFC 9110's phrases. A status with none is titled by its class, since a
// title a client cannot look up says less than `Client Error`.
const TITLES: Record<number, string> = {
  400: 'Bad Request',           401: 'Unauthorized',          402: 'Payment Required',
  403: 'Forbidden',             404: 'Not Found',             405: 'Method Not Allowed',
  406: 'Not Acceptable',        408: 'Request Timeout',       409: 'Conflict',
  410: 'Gone',                  411: 'Length Required',       412: 'Precondition Failed',
  413: 'Content Too Large',     414: 'URI Too Long',          415: 'Unsupported Media Type',
  416: 'Range Not Satisfiable', 417: 'Expectation Failed',    421: 'Misdirected Request',
  422: 'Unprocessable Content', 423: 'Locked',                424: 'Failed Dependency',
  425: 'Too Early',             426: 'Upgrade Required',      428: 'Precondition Required',
  429: 'Too Many Requests',     431: 'Request Header Fields Too Large',
  451: 'Unavailable For Legal Reasons',
  500: 'Internal Server Error', 501: 'Not Implemented',       502: 'Bad Gateway',
  503: 'Service Unavailable',   504: 'Gateway Timeout',
}

/** The `title` of a status. */
export function titleOf(status: number): string {
  return TITLES[status] ?? (status >= 500 ? 'Server Error' : 'Client Error')
}

const KIND_BY_STATUS: Record<number, FaultKind> = {
  400: 'invalid_request', 401: 'unauthenticated', 402: 'refused',         403: 'forbidden',
  404: 'not_found',       405: 'not_implemented', 408: 'timeout',         410: 'not_found',
  422: 'invalid_request', 429: 'rate_limited',    500: 'internal',        501: 'not_implemented',
  502: 'server_error',    503: 'unavailable',     504: 'timeout',
}

/**
 * The kind a status says when the thrower named none. A 409 is the one status
 * that cannot answer alone: retryable is a race, and anything else a refusal.
 * A taken unique value is `duplicate` only where its thrower says so.
 */
export function kindOf(status: number, retryable?: boolean): FaultKind {
  if (status === 409) return retryable === true ? 'contended' : 'refused'
  return KIND_BY_STATUS[status] ?? (status >= 500 ? 'internal' : 'invalid_request')
}

/** A path as an RFC 6901 pointer. The empty path is the whole payload. */
export function pointerOf(path: readonly (string | number)[]): string {
  return path.map((seg) => '/' + String(seg).replace(/~/g, '~0').replace(/\//g, '~1')).join('')
}

function isIssue(v: unknown): v is Issue {
  if (v == null || typeof v !== 'object') return false
  const e = v as { path?: unknown, parameter?: unknown, message?: unknown }
  if (typeof e.message !== 'string') return false
  return typeof e.parameter === 'string'
    || (Array.isArray(e.path) && e.path.every((s) => typeof s === 'string' || typeof s === 'number'))
}

function entryOf(issue: Issue): ProblemEntry {
  return 'parameter' in issue
    ? { parameter: issue.parameter, detail: issue.message }
    : { pointer: pointerOf(issue.path), detail: issue.message }
}

export class FrameworkError extends Error {
  status: number
  /** The payload this refusal declares for its caller, answered as `data`. */
  data:   unknown
  cause:  unknown
  /** Everything wrong with the request, by place. Answered as `errors`. */
  errors: Issue[] = []
  /** Named by the thrower, or read from the status when it names none. */
  kind?:  FaultKind
  /**
   * Whether repeating the request could succeed. A status cannot carry it: a
   * 409 that is retryable means the row moved, re-read and re-apply, and one
   * that is not means the move is not legal.
   */
  retryable?: boolean
  /** Members a refused count or an unknown `$` name states beside `errors`. */
  extra?: { value?: unknown, max?: number, available?: readonly string[] }
  /** Set at the boundary: the correlation id the caller quotes in a report. */
  instance?: string

  constructor(message: string, data?: unknown, cause?: unknown) {
    super(message)
    this.name   = this.constructor.name
    this.status = 500
    this.data   = data  ?? null
    this.cause  = cause ?? null
  }

  toJSON(): ProblemBody {
    const kind = this.kind ?? kindOf(this.status, this.retryable)
    return {
      type:      'about:blank',
      title:     titleOf(this.status),
      status:    this.status,
      detail:    this.message,
      kind,
      retryable: typeof this.retryable === 'boolean' ? this.retryable : FAULTS[kind].retryable,
      ...(this.instance      ? { instance: this.instance } : {}),
      ...(this.errors.length ? { errors: this.errors.map(entryOf) } : {}),
      ...(this.extra ?? {}),
      ...(this.data != null  ? { data: this.data } : {}),
    }
  }
}

export class BadRequest       extends FrameworkError { constructor(m?: string, d?: unknown, c?: unknown) { super(m ?? 'Bad Request',                d, c); this.status = 400 } }
/**
 * A 401. `challenge` is the auth-params of the `WWW-Authenticate` every 401
 * carries (RFC 9110 § 11.6.1): an MCP client starts a sign-in only from
 * `resource_metadata` there (`FJS-D1936`). It is header-only and never
 * reaches the body. Names and values are refused here, at the throw, when they
 * could not be written as a header. `scheme` is `Bearer` except where
 * `refusedCredential` answers the scheme a caller tried.
 */
export class Unauthorized extends FrameworkError {
  challenge?: Readonly<Record<string, string>>
  scheme: string = 'Bearer'
  constructor(m?: string, d?: unknown, c?: unknown, challenge?: Record<string, string>) {
    super(m ?? 'Unauthorized', d, c)
    this.status = 401
    if (challenge) this.challenge = Object.freeze(checkedChallenge(challenge))
  }
}
export class PaymentRequired  extends FrameworkError { constructor(m?: string, d?: unknown, c?: unknown) { super(m ?? 'Payment Required',           d, c); this.status = 402 } }
export class Forbidden        extends FrameworkError { constructor(m?: string, d?: unknown, c?: unknown) { super(m ?? 'Forbidden',                  d, c); this.status = 403 } }
export class NotFound         extends FrameworkError { constructor(m?: string, d?: unknown, c?: unknown) { super(m ?? 'Not Found',                  d, c); this.status = 404 } }
/**
 * A 405. `allow` is the `Allow` header RFC 9110 § 15.5.6 requires: the verbs
 * the target does take. Header-only, as `Unauthorized`'s `challenge` is.
 */
export class MethodNotAllowed extends FrameworkError {
  allow?: readonly string[]
  constructor(m?: string, d?: unknown, c?: unknown, allow?: readonly string[]) {
    super(m ?? 'Method Not Allowed', d, c)
    this.status = 405
    if (allow?.length) this.allow = Object.freeze([...allow])
  }
}
export class Conflict         extends FrameworkError { constructor(m?: string, d?: unknown, c?: unknown) { super(m ?? 'Conflict',                   d, c); this.status = 409 } }
export class Gone             extends FrameworkError { constructor(m?: string, d?: unknown, c?: unknown) { super(m ?? 'Gone',                       d, c); this.status = 410 } }
export class Unprocessable    extends FrameworkError { constructor(m?: string, d?: unknown, c?: unknown) { super(m ?? 'Unprocessable Content',       d, c); this.status = 422 } }
export class TooManyRequests  extends FrameworkError { constructor(m?: string, d?: unknown, c?: unknown) { super(m ?? 'Too Many Requests',          d, c); this.status = 429 } }
export class GeneralError     extends FrameworkError { constructor(m?: string, d?: unknown, c?: unknown) { super(m ?? 'Internal Server Error',      d, c); this.status = 500 } }
export class NotImplemented   extends FrameworkError { constructor(m?: string, d?: unknown, c?: unknown) { super(m ?? 'Not Implemented',            d, c); this.status = 501 } }
export class BadGateway       extends FrameworkError { constructor(m?: string, d?: unknown, c?: unknown) { super(m ?? 'Bad Gateway',                d, c); this.status = 502 } }
export class Unavailable      extends FrameworkError { constructor(m?: string, d?: unknown, c?: unknown) { super(m ?? 'Service Unavailable',        d, c); this.status = 503 } }
export class Timeout          extends FrameworkError { constructor(m?: string, d?: unknown, c?: unknown) { super(m ?? 'Gateway Timeout',            d, c); this.status = 504 } }

const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/

function checkedChallenge(params: Record<string, string>): Record<string, string> {
  for (const [name, value] of Object.entries(params)) {
    if (!TOKEN.test(name)) throw new TypeError(`Unauthorized: '${name}' is not an auth-param name`)
    if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/.test(value)) {
      throw new TypeError(`Unauthorized: the value of '${name}' cannot be written in a header`)
    }
  }
  return { ...params }
}

/** The `WWW-Authenticate` value of a 401: the scheme, then each param quoted. */
export function challengeOf(fe: FrameworkError): string {
  const scheme = (fe as Unauthorized).scheme ?? 'Bearer'
  const params = (fe as Unauthorized).challenge
  if (!params) return scheme
  const quoted = Object.entries(params).map(([k, v]) => `${k}="${v.replace(/[\\"]/g, '\\$&')}"`)
  return quoted.length ? `${scheme} ${quoted.join(', ')}` : scheme
}

/**
 * The 401 for a credential a verifier REFUSED (`FJS-D2223`), challenging the
 * scheme the caller's `Authorization` header tried. git sends a personal access
 * token as Basic and asks for another only on a Basic challenge, so a Bearer
 * one left a wrong token unrecoverable. Basic requires a `realm` (RFC 7617),
 * named for the host. A credential that names no scheme — a signed request —
 * is challenged Bearer, as every other 401 is.
 */
export function refusedCredential(authorization: string | undefined, host: string | null): Unauthorized {
  const fe     = new Unauthorized()
  const scheme = /^([!#$%&'*+.^_`|~0-9A-Za-z-]+)(?: |$)/.exec(authorization ?? '')?.[1]
  if (!scheme || /^bearer$/i.test(scheme)) return fe
  if (/^basic$/i.test(scheme)) {
    fe.scheme    = 'Basic'
    fe.challenge = Object.freeze(checkedChallenge({ realm: host ?? 'api' }))
  } else fe.scheme = scheme
  return fe
}

// ─── The error boundary ────────────────────────────────────────────────────
//
// Junction accepts arbitrary third-party plugins but used to understand only
// its OWN error classes plus two Litestone ones matched by name. Everything
// else became a GeneralError — a 500. That is a closed world inside an open
// system, and it bit twice independently: @frontierjs/auth returned 500 for a
// wrong password, and @frontierjs/caravan returned 500 for an unauthorized
// admin request. Both worked around it locally, in different ways.
//
// A thrown value is now recognized by, in order:
//
//   1. instanceof FrameworkError        — already precise, use it
//   2. an app's declared ErrorMapper     — for errors you cannot modify
//   3. a numeric HTTP status on the error — status / statusCode
//   4. err.name matching an error class — 'NotFound', 'ValidationError', …
//   5. otherwise GeneralError (500)
//
// Steps 3 and 4 are the zero-dependency paths: a package can produce correct
// statuses without importing Junction at all.

/**
 * Maps a foreign error to a FrameworkError, or returns null to decline.
 * Declare with `createApp({ errorMappers })` or `app.errorMapper()`.
 */
export type ErrorMapper = (err: unknown) => FrameworkError | null | undefined

/** What `toFrameworkError` reads off an app: its declared mappers. */
export interface ErrorMapperHost {
  readonly errorMappers?: readonly ErrorMapper[]
}

// Error-class lookup by name. Covers packages that set `err.name` without
// importing Junction, plus Litestone's two, which cross a package boundary so
// instanceof cannot see them: a gate/policy denial is a 403 (the anonymous case
// is already a 401 from the gateAuth pre-check), a schema-rule rejection a 400.
const BY_NAME: Record<string, new (m?: string) => FrameworkError> = {
  BadRequest, Unauthorized, PaymentRequired, Forbidden, NotFound,
  MethodNotAllowed, Conflict, Gone, Unprocessable, TooManyRequests,
  GeneralError, NotImplemented, BadGateway, Unavailable, Timeout,
  AccessDeniedError: Forbidden,
  ValidationError:   BadRequest,
}

/**
 * A numeric HTTP status carried on the error, or null.
 *
 * Only integers in 400–599 count, and only from `status` / `statusCode`.
 * `code` is not read: bun:sqlite throws `code: 'SQLITE_CONSTRAINT_DATATYPE'`,
 * Node throws `code: 'ENOENT'`, and a vendor's numeric `code` is its own.
 */
function httpStatusOf(err: Error): number | null {
  const e = err as Error & { status?: unknown; statusCode?: unknown }
  for (const value of [e.status, e.statusCode]) {
    if (typeof value === 'number' && Number.isInteger(value) && value >= 400 && value <= 599) {
      return value
    }
  }
  return null
}

/**
 * Is this something safe to hand a client as an error payload? A plain object
 * or an array — never a class instance, whose shape nothing here has agreed to.
 */
function isPayload(v: unknown): boolean {
  if (Array.isArray(v)) return true
  if (v == null || typeof v !== 'object') return false
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

// Litestone places an issue with a call's argument under that argument's name:
// `['select', 'nope']`, `['where', 'status']`, `['$after']`. Those are the
// caller's query, so each is answered as the key the wire spells it with, and
// a filter as its own key. A column named for an argument reads as one.
const QUERY_ARGUMENTS = new Set([
  'where', 'select', 'include', 'orderBy', 'recursive', 'window', 'having', 'groupBy', 'distinct', 'limit', 'offset',
])

function asQueryIssue(issue: Issue): Issue {
  if ('parameter' in issue) return issue
  const [head, next] = issue.path
  if (typeof head !== 'string') return issue
  if (head.startsWith('$')) return { parameter: head, message: issue.message }
  if (!QUERY_ARGUMENTS.has(head)) return issue
  const parameter = head === 'where' ? (next === undefined ? head : String(next)) : `$${head}`
  return { parameter, message: issue.message }
}

/** Carry the original error's context onto the FrameworkError replacing it. */
function adopt(fe: FrameworkError, original: unknown, mapped = false): FrameworkError {
  if (original instanceof Error) {
    // A list of issues is what is wrong with the request, by place. A list of
    // anything else is a payload, and is answered whole.
    const listed = (original as Error & { errors?: unknown }).errors
    if (Array.isArray(listed) && listed.length && listed.every(isIssue)) {
      if (!fe.errors.length) fe.errors = original.name === 'ValidationError' ? listed.map(asQueryIssue) : [...listed]
    } else if (fe.data == null && listed != null && (fe.status !== 500 || isDevelopmentEnv())) {
      // Nothing declared this list for a client: an AggregateError's members
      // carry addresses and SQL.
      fe.data = listed
    }
    // An error class that sets `data` declares a payload for the client:
    // litestone's `VersionConflictError` carries the two revisions behind a
    // race, which a browser needs to offer reload against overwrite. Plain
    // objects and arrays only, so an Error holding an unrelated `data` handle
    // does not serialize itself onto the wire.
    if (fe.data == null && isPayload((original as Error & { data?: unknown }).data)) {
      fe.data = (original as Error & { data?: unknown }).data
    }
    // What a refused count or name states beside its list, from a thrower that
    // cannot import this class: toolbelt's `$orderBy` direction is one.
    const beside = (original as Error & { extra?: unknown }).extra
    if (fe.extra === undefined && isPayload(beside) && !Array.isArray(beside)) {
      const { value, max, available } = beside as NonNullable<FrameworkError['extra']>
      fe.extra = {
        ...(value !== undefined ? { value } : {}),
        ...(typeof max === 'number' ? { max } : {}),
        ...(Array.isArray(available) ? { available } : {}),
      }
    }
    // A mapper restated what the failure is, so the kind is the mapper's to
    // name: one that answers a denial as 404 must not have it read `forbidden`.
    const carried = faultOf(original)
    if (carried) {
      if (!mapped && fe.kind === undefined) fe.kind = carried.kind
      fe.retryable = carried.retryable
    }
    // A flat `retryable` is the thrower speaking of this request, so it wins.
    if (typeof (original as Error & { retryable?: unknown }).retryable === 'boolean') {
      fe.retryable = (original as Error & { retryable?: boolean }).retryable
    }
    fe.cause = original
    fe.stack = original.stack
  }
  return fe
}

// Converts any thrown value into a FrameworkError. Mappers are the APP's: a
// mapper is consulted most-recently-declared first, so an app overrides a
// library's mapping, and one that returns null/undefined declines. One that
// throws is skipped -- a broken mapper must not break error handling itself.
// With no app, only the built-in rules apply.
export function toFrameworkError(err: unknown, app?: ErrorMapperHost | null): FrameworkError {
  if (err instanceof FrameworkError) return err

  const mappers = app?.errorMappers ?? []
  for (let i = mappers.length - 1; i >= 0; i--) {
    let mapped: FrameworkError | null | undefined
    try {
      mapped = mappers[i](err)
    } catch {
      continue                       // a broken mapper declines, it does not throw
    }
    if (mapped) return adopt(mapped, err, true)
  }

  if (err instanceof Error) {
    const status = httpStatusOf(err)
    if (status) return adopt(fromStatusCode(status, err.message), err)

    const Cls = BY_NAME[err.name]
    return adopt(Cls ? new Cls(err.message) : new GeneralError(err.message), err)
  }

  return new GeneralError(String(err))
}

// Maps an HTTP status to the right error class
export function fromStatusCode(status: number, message?: string): FrameworkError {
  const map: Record<number, new (m?: string) => FrameworkError> = {
    400: BadRequest,
    401: Unauthorized,
    402: PaymentRequired,
    403: Forbidden,
    404: NotFound,
    405: MethodNotAllowed,
    409: Conflict,
    410: Gone,
    422: Unprocessable,
    429: TooManyRequests,
    501: NotImplemented,
    502: BadGateway,
    503: Unavailable,
    504: Timeout,
  }
  const Cls = map[status]
  if (Cls) return new Cls(message)

  // No class for this status. Keep the STATUS anyway when it is one: a thrown
  // `{ status: 423 }` used to arrive as a 500, which is not a narrower answer
  // but a different category — the client stops retrying and the 5xx pages
  // someone. Only the class is unknown, and the class is the part nothing on
  // the wire reads.
  const err = new GeneralError(message)
  if (Number.isInteger(status) && status >= 400 && status <= 599) err.status = status
  return err
}

// ─── The wire's own sanitizer ─────────────────────────────────────────────
//
// `toFrameworkError` answers what the error IS. This answers what may be SAID
// about it to whoever is on the other end of the socket, and the two are not
// the same question once the app is in production (`FJS-686`).
//
// Two leaks, both measured against a real app with `NODE_ENV=production`:
//
//   · the `message` of a 500 was the raw exception text, so a bun:sqlite
//     failure put table names and the absolute path of the database file on
//     the wire, and a native TypeError put a line of source there. Nothing an
//     unauthenticated caller may know, and the caller can do nothing with it
//     either — the sentence a 500 owes is the one that lets somebody REPORT it,
//     which is the correlation id.
//   · `data` reached the wire whole, and `data` is adopted from the original
//     error, so a domain error that helpfully attached the row it refused sent
//     that row's `@secret` column out with it.
//
// The redaction list is the SCHEMA's, asked of the client through
// `$protectedFields` — Invariant 7's rule, one owner. A hand-written list of
// column names goes stale the first time somebody adds a `@secret`, which is
// exactly the failure the Data realm already solved for its own audit trail.

export interface SanitizeOptions {
  /** From `db.$protectedFields(accessor)` — field name → which protection. */
  protectedFields?: Record<string, string>
  /** The id the caller quotes when they report this. */
  correlationId?:   string
  /** True where the original sentence may still be said — a dev machine. */
  debug?:           boolean
  /** Where the original goes instead. `app.logger` / `$.log`. */
  logger?:          { error?: (msg: string, meta?: unknown) => void } | null
}

/**
 * A copy of `value` with every key the schema calls protected replaced.
 *
 * Only keys that ARE protected fields — `VersionConflictError` declares a
 * plain object of two revision numbers as its payload and it must survive
 * untouched, or a browser loses the one thing that separates *reload* from
 * *overwrite*. Cycles are answered rather than followed: an error payload that
 * points at itself is not worth a stack overflow inside the error boundary.
 */
export function redactProtected(
  value:  unknown,
  fields: Record<string, string>,
  seen:   WeakSet<object> = new WeakSet()
): unknown {
  // The WALK is `@frontierjs/toolbelt/redact`; what stays here is the
  // PREDICATE, which is the only half that is this file's business. The logger
  // puts the credential name list through the same function, and two walkers is
  // how the cycle guard comes to exist in one of them and not the other.
  return redactBy(value, (k) => Object.hasOwn(fields, k), seen)
}

// A write of many that wrote nothing carries each row's thrown value in
// `data.errors`. The walk copies an Error holding own members into a bare
// object, which the boundary answers as a 500, so only the row beside it is
// walked; the thrown value is redacted where it is answered itself.
function redactRefusal(data: unknown, fields: Record<string, string>): unknown {
  const rows = (data as { errors?: unknown }).errors
  if (!Array.isArray(rows) || !rows.length || !rows.every(isBulkFailure)) return redactProtected(data, fields)
  const { errors: _, ...rest } = data as Record<string, unknown>
  return {
    ...(redactProtected(rest, fields) as object),
    errors: rows.map(row => ({ data: redactProtected(row.data, fields), error: row.error })),
  }
}

/**
 * Is this a development machine? Unset reads as development, as `loadConfig`
 * does; any OTHER value but `development` and `test` is a deployment, so a
 * `staging`, a `Production` or a trailing space closes what only the exact
 * word `production` used to (`FJS-3207`).
 */
export function isDevelopmentEnv(): boolean {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } })
    .process?.env?.NODE_ENV
  return env === undefined || env === 'development' || env === 'test'
}

/** Is this app allowed to say what actually went wrong? */
function inDebug(debug: boolean | undefined): boolean {
  if (typeof debug === 'boolean' && debug) return true
  return isDevelopmentEnv()
}

export function sanitizeError(fe: FrameworkError, opts: SanitizeOptions = {}): FrameworkError {
  const fields = opts.protectedFields
  if (fields && Object.keys(fields).length && fe.data != null) {
    fe.data = redactRefusal(fe.data, fields)
  }

  if (opts.correlationId) fe.instance = opts.correlationId
  if (fe.status < 500) return fe

  // The original has to reach the operator, in development too, where the
  // caller sees the message but a defect is read in the terminal (`FJS-D2131`).
  // Logged with the id the caller is being given, because a generic sentence
  // with no join back to the line that produced it is a support ticket nobody
  // can act on. The original's class is named: a TypeError logged as
  // GeneralError reads as a deliberate 500.
  const cause = fe.cause instanceof Error && fe.cause.name !== fe.name ? ` (${fe.cause.name})` : ''
  try {
    opts.logger?.error?.(`[Junction] ${fe.name}${cause}: ${fe.message}`, {
      correlationId: opts.correlationId,
      stack:         fe.stack,
    })
  } catch { /* a broken logger must not become the response */ }
  if (inDebug(opts.debug)) return fe

  fe.message = opts.correlationId
    ? `Internal Server Error (correlation id: ${opts.correlationId})`
    : 'Internal Server Error'
  return fe
}
