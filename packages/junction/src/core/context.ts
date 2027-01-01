// core/context.ts
// The framework's central call-context types — OWNED BY CORE.
//
// ServiceContext is what every hook and service method sees, on every
// transport and on internal calls. It lives in core, not transport/bridge.ts,
// so the service layer's vocabulary is never imported from a transport module.
//
// The one remaining upward reference is `raw`'s TransportContext type — a
// type-only escape hatch (erased at compile time, no runtime coupling).

import { delegateOf, isDelegated } from '../auth/delegation.ts'
import { AsyncLocalStorage } from 'node:async_hooks'
import { parseTraceparent } from '@frontierjs/toolbelt/trace'
import type { FrameworkError } from './errors.ts'
import { BadRequest, isDevelopmentEnv } from './errors.ts'
import type { SessionContext } from '../auth/types.ts'
import type { QueryDirectives, Pagination } from './directives.ts'

// ─── Context shape ────────────────────────────────────────────────────────
// Single object throughout the pipeline (around → before → method → after
// → error). There is NO separate HookContext — one shape, ctx.type says
// which phase.

/** What a caller may state at enqueue. */
export interface EnqueueOptions {
  /**
   * Whose behalf the effect is on. Default: the principal on the call, so a
   * durable effect names the same actor an immediate dispatch would.
   * State `null` for work that is the app's own.
   */
  actor?: string | null

  /** The bot acting for that actor. Default: the one on the call, where the actor is the caller. `null` runs it as the person alone. */
  delegate?: string | null
}

/** A definition carries its own name; a string is the caller restating it. */
export type EnqueueRef = string | { name: string }

/** What `ctx.hold` takes — Litestone's `HeldEffect`, restated because junction names no Litestone type. */
export interface HeldEffect {
  name?:     string
  commit?:   () => unknown
  rollback?: () => unknown
}

/**
 * What the core calls through `app.outbox`. The slot is the outbox battery's
 * and stays empty until that module loads (`FJS-D643`), so what reaches it
 * — this verb, and the kick the battery queues after the commit — asks for
 * exactly this much and no more.
 */
export interface OutboxRelay {
  enqueue(ctx: ServiceContext, job: EnqueueRef, data: unknown, opts?: EnqueueOptions): Promise<string>
  deliver(opts?: { db?: unknown; tenant?: string | null }): Promise<unknown>
}

export interface ServiceContext {
  // ── routing ──────────────────────────────────────────────────────────
  service:   string
  method:    AnyMethod     // 'find'|'get'|'create'|'update'|'patch'|'remove'|'restore'|custom
  type:      HookType      // set by hook pipeline
  transport: Transport
  model:     string        // set by createService from ServiceDefinition.name

  // ── call inputs ───────────────────────────────────────────────────────
  id:    string | number | null

  /**
   * FILTERS ONLY — which records. Becomes the WHERE clause.
   *
   * `$`-prefixed keys never appear here. They are wire syntax, translated by
   * the bridge into `directives` below; nothing inside the framework reads a
   * `$`. That separation is not cosmetic — conflating the two is what made
   * `?limit=1` a filter on a column named "limit" (returning zero rows, no
   * error) while `?$limit=1` did nothing at all.
   */
  query: Record<string, unknown>

  /**
   * DIRECTIVES — how to shape the result. Never filters.
   *
   * Structured, unprefixed, and the only thing the query builder reads. The
   * bridge fills this from `$limit`/`$offset`/`$orderBy`/`$select`/… on the
   * wire; internal callers set it under `directives`, since a flat `{ limit }`
   * in the second argument is not read and leaves this `{}`:
   *
   *   app.service('posts').find({ status: 'open' }, { directives: { limit: 10 } })
   *
   * Populated on every call — `{}` when the caller asked for nothing.
   */
  directives: QueryDirectives

  data:  Record<string, unknown> | Record<string, unknown>[] | null

  /**
   * WHEN the write was made (`FJS-D469`). A write held on a device and sent
   * later states the instant it was made off the device's clock, corrected by
   * the device's offset from this server; a live call arrives as it is made, so
   * this is its arrival. Always set by the time a hook runs. Litestone's
   * `@default(now())` and `@updatedAt` resolve to it; the audit trail does not.
   */
  madeAt?: Date

  /**
   * The row as the WRITER read it, for a per-column merge (`FJS-D334`).
   *
   * Not data and not a directive — it describes the write rather than being
   * part of it — so it is its own field. `@@sync(field)` is the only reader:
   * litestone compares the patch against this and against the row as it stands,
   * and refuses only a column both writers moved. It is untrusted INPUT and
   * never authority; the server's own row decides, and the gate, the row
   * policies and the constraints all run unchanged.
   *
   * It reaches here two ways and neither is a header, because a row with a text
   * column goes past what a header may hold (`FJS-D338`): over HTTP a body
   * envelope the caller flags, over the socket the `meta` slot a `service_call`
   * frame already carries its extras in.
   */
  base?: Record<string, unknown> | null

  // ── user: WHO is calling — the principal only. Frozen. PROPAGATES
  // across internal calls (carry caller identity so authz stays
  // consistent). Nothing environmental lives here.
  user: import('../auth/types.ts').SessionContext | null

  // ── caller: the machine end of the call, never the person (that is
  // user). Read-only. Propagates. {} on internal calls with no request
  // behind them. ip / user-agent / raw headers.
  caller: {
    ip?:        string
    userAgent?: string
    headers:    Record<string, string>
    [key: string]: unknown
  }

  // ── route: path-pattern captures (:id, :room). Distinct from
  // ctx.id (the resource id). Router-only; {} on internal calls.
  route: Record<string, string>

  // ── locals: per-call scratch. FRESH {} every call. Does NOT
  // propagate across internal calls — a sub-service mutating
  // ctx.locals physically cannot reach its caller. Written in
  // around/before, read in method/after. Plugins augment
  // ServiceContextLocals.
  locals: ServiceContextLocals

  /**
   * The @transient keys of this call's payload — accepted on the wire, stored
   * nowhere.
   *
   * A model declares `secret String? @transient`; `autoValidate` validates the
   * value like any other field and then moves it here, so the write never
   * carries it and a method body has one place to look. `{}` on a service whose
   * model declares none.
   *
   * FRESH {} every call and does NOT propagate, on the same terms as locals.
   * Separate from locals because the framework writes this one: it is call
   * INPUT that the caller sent, the way `directives` is the input the bridge
   * parsed off `$`-params, and locals is the bag a hook keeps its own working
   * state in.
   *
   * A bulk write carrying one is refused rather than lifted — the value is
   * about one call, and the rows a service receives are the ones that passed
   * validation, so an index-aligned array would pair one row's value with
   * another row.
   */
  transients: Record<string, unknown>

  /**
   * The query keys this service RESERVED — sent by the caller, never a filter.
   *
   * A service declares `reservedQuery: ['workspace_id']`; `callService` moves
   * those keys here before any hook runs, so `ctx.query` is columns alone by
   * the time `autoFilter` grades it and by the time a hook builds a where. `{}`
   * on a service that declares none.
   *
   * The query-side mirror of `transients`, and it exists for the same reason:
   * `$`-names are directives (Invariant 10) and everything else is a column, so
   * a service had no way to say *this key is mine* — basecamp's documented
   * `?workspace_id=` fallback was refused with a 400 naming it before the hook
   * that reads it ever ran.
   *
   * FRESH {} every call and does NOT propagate, on the same terms as locals.
   */
  reserved: Record<string, unknown>

  /**
   * The columns THIS APPLICATION is supplying on this call's write — the
   * `@system` half of a payload.
   *
   * A `@system` column reads like any other and is written by the application
   * rather than by the person using it, so the Data boundary refuses one that a
   * caller's payload names. A hook that DERIVES such a column — a slot mirror
   * rebuilt from the shape a shop declared, a code a job books — was therefore
   * refused for writing it, because a hook shapes `ctx.data` and the write
   * happens downstream on the caller's own client (`FJS-644`).
   *
   *   ctx.system.add('slots')
   *
   * The derived `create`/`update`/`patch` pass the set to litestone as
   * `system: [...]`, which keeps the gate, the row policies, soft-delete and the
   * audit actor — where `asSystem()` would drop all four to write one column.
   * `ctx.system.add('@@gate')` lifts the model's own gate for this call alone
   * (`FJS-D575`); an entry litestone does not recognize is refused there by name.
   *
   * **A Set that hooks ADD to, never a list one hook assigns**: `before.all` and
   * `validated.create` each legitimately derive their own column, and an
   * assignment from the second silently drops the first's — which is the same
   * class of silent loss this seam exists to fix. `readonly` so that is a
   * compile error rather than a measurement.
   *
   * Naming the field IS the statement, exactly as it is at the boundary: this
   * widens what one call may write and may not do so silently. It says nothing
   * about `@guarded`, which is a system-context lock in both directions and has
   * no hatch by design.
   *
   * FRESH every call and does NOT propagate, on the same terms as locals.
   */
  readonly system: Set<string>

  // ── app reference ─────────────────────────────────────────────────────
  app: import('./app.ts').App

  // ── lifecycle ─────────────────────────────────────────────────────────
  /**
   * `null` until the method has run; a `ServiceResult` envelope after it; and
   * whatever a short-circuiting `before` hook assigned, which the framework
   * passes through untouched (a cache hit, a bare string) — unless it is a
   * stream, which `callService` refuses by name (`FJS-D13`).
   *
   * Typed `unknown` because the envelope is only one of those three, and
   * declaring it as the envelope alone made every honest assignment a cast —
   * including two of the framework's own. Read the rows out with
   * `resultData(ctx.result)` and the whole answer with `unwrapResult()`.
   */
  result:  unknown
  error:   FrameworkError | null

  // ── HTTP-specific ─────────────────────────────────────────────────────
  statusCode?: number          // override HTTP status
  dispatch?:   unknown | false // separate payload for real-time broadcast; false = suppress

  /**
   * Aborts when whoever made this call stops waiting for it: the HTTP client
   * hung up, the socket closed, or an in-process caller passed
   * `{ signal }` in its options. Always present and never aborted when no
   * caller can leave, so `fetch(url, { signal: ctx.signal })` needs no guard.
   *
   * Per call and NOT inherited by a nested `app.service(x)` call: a write the
   * caller left behind has still committed, and what follows it (an
   * `afterCommit` email) must not be cut short by the departure.
   */
  signal: AbortSignal

  // escape hatch — never use in services or hooks (type-only upward ref)
  raw: import('../transport/types.ts').TransportContext | null

  /**
   * Run this AFTER the call has succeeded — and, where the service declares
   * `transactional:`, after the transaction has committed.
   *
   * The phase an `after` hook is not. Hooks run in sequence, so an `after` hook
   * that sends an email runs and a later one throwing makes the call report
   * failure with the email already gone; under `transactional:` the write is
   * rolled back and the email is still gone. Rails states the choice as
   * `after_save` vs `after_commit`, and this is the second one (`FJS-089`).
   *
   *   ctx.afterCommit(() => app.conduit.send('order.shipped', { to, order }))
   *
   * **Observer tier** (`FJS-D06`): the call has already succeeded and been
   * announced, so a callback cannot halt it and a throw cannot be reported as
   * the call failing — turning a post-commit failure into a 500 would tell the
   * client a write failed that did not. A throw is caught, logged loudly and
   * emitted as `junction.aftercommit.error`.
   *
   * **Not durability.** A crash between the commit and the callback loses the
   * effect; nothing is recorded anywhere. For an effect that must survive that,
   * write a row inside the transaction and let something else deliver it.
   *
   * Assigned by `callService`, so it exists on every context a hook can hold.
   */
  afterCommit: (fn: () => void | Promise<void>) => void

  /**
   * Record a durable effect — the half `afterCommit` is not.
   *
   * Writes a row into the app's own database INSIDE this call's transaction,
   * so the intent is recorded if and only if the write it belongs to
   * committed. A relay then hands it to `app.jobs` and marks it delivered, so
   * a crash anywhere in between costs a delay rather than the effect.
   *
   *   await ctx.enqueue('order.shipped', { orderId: row.id })
   *
   * A NAME and a PAYLOAD, where `afterCommit` takes a function — which is the
   * whole reason these are two verbs and not one verb with a flag. A closure
   * cannot be written to a table, so anything that must survive the process
   * has to be addressed by name; the API says so rather than letting the first
   * crash say it.
   *
   * Awaited, and it refuses by name rather than degrading: outside a
   * transaction, without the model, or with no relay installed, a row would be
   * either meaningless or undeliverable. `FJS-D35`.
   */
  enqueue: (job: EnqueueRef, payload: unknown, opts?: EnqueueOptions) => Promise<string>

  /**
   * Hold an effect outside the database until this call's transaction settles
   * — the call's `$.db.$hold` (`FJS-D1873`, `FJS-D2296`). For a record kept
   * outside the database (a git ref, a file): prepare it in the method, finish
   * it in `commit`, undo it in `rollback`.
   *
   *   c.hold({ name: 'issue ref', commit: () => ref.commit(), rollback: () => ref.abort() })
   *
   * `commit` runs after the outermost COMMIT and `rollback` when the frame it
   * was held in rolls back; with no transaction open — a service without
   * `transactional:` — the write is already real and `commit` runs now.
   * **Observer tier**: a side that throws or rejects is logged by `name`,
   * never thrown, and a crash runs neither side, so the reconcile is the app's.
   */
  hold: (effect: HeldEffect) => unknown

  // instrumentation — set by callService, undefined for bypass (_find etc.)
  telemetryId?: string
  // the telemetryId of the call this one was made from. Read before the call's
  // own scope is entered: inside it, currentCall() is this call.
  parentTelemetryId?: string
}

// ─── The call's private slots ─────────────────────────────────────────────
// What the framework keeps on a context and an app must not reach: the scoped
// client, which an app reads as `$.db`, and the three queues `callService`
// drains. Behind a symbol no other module holds, so a spread, a log line or
// `Object.keys(ctx)` carries none of them and no hook can write one by name.

/** Augmented by `core/litestone.ts` with `db` — the type `$.db` answers. */
export interface CallDbType {}
export type CallDb = CallDbType extends { db: infer D } ? D : unknown

interface CallSlots {
  db?:         unknown
  // run in callService's finally, success or error: litestone's $tapQuery teardown
  cleanups:    Array<() => void>
  // what ctx.afterCommit() queued; drained once, on success
  afterCommit: Array<() => void | Promise<void>>
  // a streaming method's frame, to the wire that called it; answering false
  // says the caller left. Absent, the frames are drained and only the last
  // answers (FJS-D853)
  frames?:     (frame: import('./envelope.ts').ServiceResult | null) => boolean | void | Promise<boolean | void>
}

const SLOTS = Symbol('junction.call.slots')

/** The context's private slots, made on first use. Junction's own modules only. */
export function callSlots(ctx: object): CallSlots {
  const held = ctx as Record<symbol, CallSlots | undefined>
  let slots = held[SLOTS]
  if (!slots) {
    slots = { cleanups: [], afterCommit: [] }
    Object.defineProperty(ctx, SLOTS, { value: slots, enumerable: false, configurable: true })
  }
  return slots
}

/** The call's scoped client — what `$.db` reads — for code holding the context. */
export function callDb(ctx: object | null | undefined): CallDb | undefined {
  if (!ctx) return undefined
  return (ctx as Record<symbol, CallSlots | undefined>)[SLOTS]?.db as CallDb | undefined
}

/**
 * Put a client on a context: the data hook does, `transactional:` swaps in its
 * transaction, and a hand-built context in a test or a plugin seeds one here.
 */
export function setCallDb<T extends object>(ctx: T, db: unknown): T {
  callSlots(ctx).db = db
  return ctx
}

/**
 * Give a context the two effect verbs, and hand it back complete.
 *
 * One implementation and four callers: the two builders in `bridge.ts`, the
 * internal one in `app.ts`, and `callService`, which calls it for any context
 * that arrived without them — a hand-built context in a test still has to be
 * able to run a hook that queues an effect.
 *
 * The argument is the context MINUS what this adds, so a builder's object
 * literal is still checked against every other field it owes.
 */
export function withCallEffects(
  base: Omit<ServiceContext, 'afterCommit' | 'enqueue' | 'hold' | 'system'>
): ServiceContext {
  const ctx = base as ServiceContext
  ctx.afterCommit  = (fn) => { callSlots(ctx).afterCommit.push(fn) }
  ctx.hold = (effect) => {
    const db = callDb(ctx) as { $hold?: (e: HeldEffect) => unknown } | undefined
    // Running `commit` now in place of holding it would move the outside
    // record ahead of a write that may still roll back.
    if (!db || !('$hold' in db) || typeof db.$hold !== 'function') throw new Error(
      `ctx.hold('${effect.name ?? 'unnamed'}') in '${ctx.service}.${String(ctx.method)}': this call's client ($.db) has no $hold, ` +
      `so the effect cannot settle with its transaction. It needs a Litestone client.`
    )
    return db.$hold(effect)
  }
  ctx.enqueue = (job, payload, opts) => {
    // The table is the outbox battery's, so the write goes through its slot.
    // Refused here rather than there, because with no relay there is no there.
    const relay = (ctx.app && 'outbox' in ctx.app ? ctx.app.outbox : undefined) as OutboxRelay | undefined
    if (!relay) {
      const name = typeof job === 'string' ? job : job.name
      return Promise.reject(new Error(
        `ctx.enqueue('${name}') in '${ctx.service}.${String(ctx.method)}': no outbox relay is installed, so this row would never be delivered. ` +
        `app.configure(outbox()) — it needs app.jobs, so configure caravan too.`
      ))
    }
    return relay.enqueue(ctx, job, payload, opts)
  }
  // Here rather than in the three builders, because callService calls this for
  // any context that arrived without it — a hand-built one in a test can run a
  // hook that names a system column too, and a missing set is a 403 the test
  // reports as the hook being wrong.
  ;(ctx as { system: Set<string> }).system = new Set()
  return ctx
}

// Per-call scratch. Plugins augment via `declare module`. Core leaves
// it open. (Named `locals` — not `state` — to avoid the ElysiaJS
// collision where `state` means app-global shared; `locals` has the
// Astro/SvelteKit per-request meaning we want.)
export interface ServiceContextLocals {
  /** `Pagination`, not a restatement of it — `paginate()` and `parseListQuery`
   *  both answer the same shape through `clampPagination`, and a third spelling
   *  here is how the hook and the query builder came to disagree in the first place. */
  paginate?: Pagination
  /** Set by `callService` on a custom method declared `read: true`, so
   *  `withLitestoneDb` hands that call a client that refuses writes (`FJS-D581`). */
  readCall?: boolean
  /** Set by `callService` on a custom method declared `tenant: false`, so
   *  `withLitestoneDb` drops the tenant claim and `tenantClaimGuard` asks for
   *  the platform one instead (`FJS-D2320`). */
  platformCall?: boolean
  [key: string]: unknown
}

// ─── Query directives ─────────────────────────────────────────────────────
// Declared in core/directives.ts — a module that imports nothing, so the
// browser client can name the same fields without dragging
// node:async_hooks into a bundle. Re-exported here because this is where the
// API realm has always found it.

export type { QueryDirectives, Pagination } from './directives.ts'

/** What carried the call. `'mcp'` is an agent's tool call: in-process like
 *  `'internal'`, and from outside like `'http'`, so an *is this call from
 *  inside* check refuses it (`FJS-D609`). */
export const TRANSPORTS = ['http', 'websocket', 'internal', 'mcp'] as const
export type Transport = (typeof TRANSPORTS)[number]

// ─── Hook type ────────────────────────────────────────────────────────────
// `method` is the phase where the service method itself runs. It is not a hook
// slot anyone registers into, but `runPipeline` DOES set `ctx.type = 'method'`
// while the method executes, so a hook or an `around` reading `ctx.type` can
// legitimately see it. Leaving it out of the union made the assignment a type
// error inside the pipeline and a lie to everyone reading it.
export type HookType = 'before' | 'validated' | 'method' | 'after' | 'around' | 'error'

// ─── Result envelope ──────────────────────────────────────────────────────
// Owned by core/envelope.ts — the single module that builds, inspects and
// unwraps it. Re-exported here so `from '.../core/context.ts'` and
// `from '.../transport/bridge.ts'` imports keep working.
export type { ServiceResult, ResultKind, ListResult, SingleResult } from './envelope.ts'

export { CRUD_METHODS } from './methods.ts'
import type { ServiceMethod } from './methods.ts'
export type { ServiceMethod }
export type AnyMethod     = ServiceMethod | string

// ─── Call options (internal service-to-service calls) ─────────────────────
export interface CallOptions {
  // Run as this principal. Default: inherit the request's. null is nobody;
  // pass ctx.user to propagate the caller's identity explicitly.
  user?: import('../auth/types.ts').SessionContext | null

  // Provenance. Default 'internal'. Hooks branch on this — a re-entrant
  // 'http'-flagged call fires webhooks/notifications; a plain
  // 'internal' call is background work that shouldn't.
  transport?: Transport

  // Explicitly seed the callee's scratch. RARE: a tenant id, say. The client
  // is not scratch -- the callee's data hook puts its own on `$.db`.
  locals?: Partial<ServiceContextLocals>

  /**
   * Result-shaping directives — limit, offset, orderBy, select, … — the one
   * way an internal caller states them: `find({}, { limit: 10 })` is ignored.
   */
  directives?: QueryDirectives

  /**
   * The row as the writer read it — `ctx.base`, for `@@sync(field)`'s
   * per-column merge (`FJS-D334`). Stated by an internal caller the same way
   * a transport states it, so a held write replayed through `app.service(…)`
   * merges exactly as one arriving over the wire does.
   */
  base?: Record<string, unknown> | null

  /**
   * `ctx.signal` of the callee: abort it to tell the call its caller has gone.
   * Not read from the call in progress, so a sub-call that should stop with
   * its parent passes `{ signal: ctx.signal }`.
   */
  signal?: AbortSignal
}

// ─── Reserved query params ────────────────────────────────────────────────
// Stripped from ctx.query before reaching Litestone / service methods, so a
// directive can never be mistaken for a column filter. $first and $wrap are
// transport-only and have no structured form.
//
// The table is `@frontierjs/toolbelt/directives`, because Sierra's router reads
// the same grammar off a URL's search string — two boundaries, one convention,
// and a key only one of them knows about becomes a WHERE clause on a column
// nobody declared. Re-exported here because this is where the API realm has
// always found it.
export { RESERVED_PARAMS } from '@frontierjs/toolbelt/directives'

// ─── Request-wide metadata (AsyncLocalStorage) ────────────────────────────
// Correlation id, idempotency key, locale belong to the WHOLE request,
// not any single call. They ride an ALS store the bridge wraps the
// pipeline run in. Read anywhere, any depth, via requestMeta().

/**
 * A non-User that proved a person — `id` is the actor the audit trail files,
 * `type` its `actorType` (`device`), `method` how it proved them (`pin`) and
 * becomes the principal's `authMethod`.
 */
export interface Attester {
  id:      string
  type:    string
  method?: string
}

export interface RequestMeta {
  correlationId:   string
  idempotencyKey?: string
  /**
   * True inside the service call the request made. The key names that call, so
   * a call nested in it claims nothing: it runs, or does not, with the outer one.
   */
  keyTaken?:       boolean
  locale?:         string
  origin:          'http' | 'websocket' | 'internal'

  /**
   * The W3C trace this request is part of, where the caller stated one —
   * `traceparent` verbatim, and `tracestate` beside it because a vendor's
   * position in the trace is carried there and dropping it breaks the chain
   * for that vendor alone.
   *
   * Carried verbatim: the trace id is read out of it once, as
   * `correlationId` (`FJS-D660`), and the span half belongs to whoever
   * continues the trace. It is CARRIED and not emitted — junction traces
   * nothing itself; this is the value an outbound call needs to hang off the
   * inbound one, and without it every call this process makes is the root of
   * an unrelated trace (`FJS-742`).
   */
  traceparent?:    string
  tracestate?:     string

  /**
   * WHO the request is on behalf of — the principal, request-wide.
   *
   * `ctx.user` is the per-call view of this. It lives here because
   * identity belongs to the request rather than to any one call in it, which
   * is what makes it propagate: an internal call that names no principal
   * inherits this one, at any depth, through a hook or a fan-out or a
   * sub-service three levels down.
   *
   * **Absent is not null.** A caller passing `{ user: null }` means
   * *as nobody* and keeps it; a caller passing no `user` at all means *say
   * nothing*, and inherits. Same distinction Invariant 9 makes about a patch,
   * one realm over — and it is what lets a service deliberately read as an
   * anonymous caller would.
   */
  user?:           import('../auth/types.ts').SessionContext | null

  /**
   * WHO vouched for `user`, where that is not a person with a session — a
   * kiosk tablet that checked a PIN. Set by `app.runAs(id, { attestedBy })`
   * and nothing else.
   *
   * It belongs to ONE principal: `reenterAs` drops it, because a device that
   * vouched for alice did not vouch for the bob a service then calls as.
   * The audit trail reads it through `installLogContext` as the actor, with
   * `user` as the subject.
   */
  attestedBy?:     Attester

  /**
   * WHO is at the keyboard, where the work runs as the app's own principal
   * from an operator's prompt — `junction call`'s `sys` (`FJS-D1534`). Set by
   * `app.runAs(null, { operator })` and nothing else.
   *
   * Request-wide, unlike `attestedBy`: `reenterAs` keeps it, because a service
   * the operator's `sys` write calls as bob was still the operator's doing. The
   * audit trail reads it through `installLogContext` as the actor.
   */
  operator?:       { id: string; type: string }

  /**
   * WHERE the request came from — `ip`, `userAgent`, `headers`.
   *
   * Request-wide for the same reason `user` is, and it propagates the same
   * way: an audit hook three calls deep needs the IP of the request that
   * caused the write, and there is no other route to it. It is information,
   * never authority — nothing in the framework grades a caller by it.
   */
  caller?:         { ip?: string; userAgent?: string; headers: Record<string, string>; [k: string]: unknown }

  /**
   * WHICH TENANT the work is for, where the app declares tenancy.
   *
   * Request-wide because a tenant is a property of the work and not of any one
   * call in it, and because the readers that need it most hold no `ctx`: a job
   * running an hour later, an outbox relay, a cache key. A transport that has
   * a request resolves the tenant from it and the answer lands on
   * `ctx.locals.tenantId`; this is the other direction — work with no request
   * behind it STATES its tenant here, and `withTenantDb` reads it.
   *
   * It is a pointer to a set of rows and never an authority. Whoever the work
   * runs as is still re-resolved and still graded; naming a tenant decides
   * which rows are in scope and nothing about who may touch them.
   *
   * ABSENT on a person's HTTP request: under `strategy row` that tenant is a
   * claim resolved per call, so it is on `ctx.locals.tenantId` and never here,
   * and a reader of this field fails closed in a request while working in a
   * job. Code that holds no `ctx` reads `app.tenant()`, which answers both.
   */
  tenant?:         string | null

  /**
   * The call `app.runAs(…, { tenant })` was made from inside, where there was
   * one. That call is still the current one inside the block, so `app.tenant()`
   * reads this to know the block's tenant was stated after the call's own.
   * @internal
   */
  tenantStatedIn?: ServiceContext

  /**
   * WHEN the work was made, where the caller stated it — a replayed write,
   * already corrected by `resolveMadeAt`. Absent on a live call, so a client
   * with an injected clock keeps stamping from that clock.
   */
  madeAt?:         Date
}

const _requestStore = new AsyncLocalStorage<RequestMeta>()

// The one call that opens the store. Everything else goes through
// enterRequest()/reenterAs() below, which is what makes those two the only
// place a RequestMeta is ever built.
function open<T>(meta: RequestMeta, fn: () => T): T {
  return _requestStore.run(meta, fn)
}

// ─── Entering the request scope — the ONE owner ───────────────────────────
//
// Five entry points establish a request: the HTTP handler, the WebSocket
// frame dispatcher, app.runAs(), a service call that arrives with no store at
// all (a job, a script, a boot task), and the test harness. Each of them used
// to build a RequestMeta literal by hand, and the five copies were not the
// same: the socket path wrapped nothing for its whole life, so requestMeta()
// was undefined for every WS call and the Idempotency-Key that decides
// whether a create runs twice applied to half the transports; the test
// harness dropped `user` and `client` on the floor, so propagation behaved
// one way under test and another in production.
//
// So the meta is built HERE and nowhere else, and a transport hands over what
// it has rather than what the shape needs. A sixth transport cannot forget a
// field it never names.
export interface RequestSource {
  origin: RequestMeta['origin']

  /**
   * The request's own headers, where there are any.
   *
   * Five keys are read off them and this is the only place that knows which:
   * `x-request-id`, `idempotency-key`, `accept-language`, `traceparent` and
   * `tracestate`. A transport with no headers (a job, a script) states the
   * values it has instead.
   */
  headers?: Record<string, string | undefined>

  /** Stated explicitly. Wins over `headers` — a transport that already
   *  resolved a correlation id of its own is not overruled by a header. A
   *  value a CLIENT stated goes through `acceptedRequestId` first. */
  correlationId?:  string
  idempotencyKey?: string
  locale?:         string
  traceparent?:    string
  tracestate?:     string

  /** WHO and WHERE. Both propagate; see the doc on RequestMeta. */
  user?:   RequestMeta['user']
  caller?: RequestMeta['caller']

  /** WHO vouched for `user`. Dropped by `reenterAs`. */
  attestedBy?: RequestMeta['attestedBy']

  /** WHO is at the keyboard. Kept by `reenterAs`. */
  operator?: RequestMeta['operator']

  /** WHICH TENANT, for work that has no request to resolve one from. */
  tenant?: RequestMeta['tenant']

  /** The call `tenant` was stated from inside. `app.runAs` alone sets it. @internal */
  tenantStatedIn?: RequestMeta['tenantStatedIn']

  /** The two device instants of a replayed write, as ISO strings. See `resolveMadeAt`. */
  madeAt?: string
  sentAt?: string
}

/** The two instants a replayed write states, as HTTP headers. The socket merges the same names off a frame. */
export const MADE_AT_HEADER = 'x-frontier-made-at'
export const SENT_AT_HEADER = 'x-frontier-sent-at'

/** The headers the browser client sends whether or not an app declared them in
 *  `http.callHeaders`. Two readers: the CORS preflight allows them, and the
 *  socket merges them off a frame. A name added to one reader only is
 *  preflight-refused cross-origin or silently dropped on the socket. */
export const PROTOCOL_CALL_HEADERS      = ['X-Workspace-Id', 'Idempotency-Key', 'X-Frontier-Made-At', 'X-Frontier-Sent-At']
/** HTTP-only: a frame names its method in the frame, so the socket merge must
 *  never accept this one as a header. */
export const PROTOCOL_HTTP_ONLY_HEADERS = ['X-Service-Method']

/**
 * When a replayed write was made, on THIS server's clock (`FJS-D469`).
 *
 * Both instants are the device's own clock, which the server does not control.
 * `sentAt` is read against the server's now to find the device's offset, and
 * the made-at is moved by it — so a device clock wrong by a constant is
 * corrected exactly, and only one changed between the press and the drain
 * escapes. A made-at with nothing to compare it against is refused rather than
 * trusted, and so is one later than its own send.
 */
export function resolveMadeAt(madeAt: string | undefined, sentAt: string | undefined, now = Date.now()): Date | undefined {
  if (madeAt == null && sentAt == null) return undefined
  if (madeAt == null || sentAt == null)
    throw new BadRequest(
      'A replayed write states when it was made (X-Frontier-Made-At) AND when it was sent (X-Frontier-Sent-At), both off ' +
      'the device clock: the second is what corrects the first for how wrong that clock is. Got only ' +
      (madeAt == null ? 'X-Frontier-Sent-At.' : 'X-Frontier-Made-At.'))
  const made = Date.parse(madeAt)
  const sent = Date.parse(sentAt)
  if (Number.isNaN(made) || Number.isNaN(sent))
    throw new BadRequest(
      `X-Frontier-Made-At and X-Frontier-Sent-At are ISO-8601 instants. Got '${madeAt}' and '${sentAt}'.`)
  if (made > sent)
    throw new BadRequest(
      `X-Frontier-Made-At (${madeAt}) is later than X-Frontier-Sent-At (${sentAt}) — a write cannot be sent before it was made.`)
  return new Date(Math.min(made + (now - sent), now))
}

// ─── Correlation id ───────────────────────────────────────────────────────
// One id per request, read by the log line, the trail row, the job row and
// conduit's outbound trace (`FJS-D660`). Where the request states a trace, the
// trace id is the correlation id, so an operator holding either finds the
// other. A caller chooses the inbound id, and a trusted proxy hop does not
// change that (the shipped edge forwards the client's headers), so the guard is
// the shape: a malformed id is replaced rather than filed into a log line.

const REQUEST_ID = /^[\w.:@-]{1,128}$/

/** A caller-stated request id, where it is safe to file under; else undefined. */
export function acceptedRequestId(value: unknown): string | undefined {
  return typeof value === 'string' && REQUEST_ID.test(value) ? value : undefined
}

/**
 * The correlation id a request's headers name — the `traceparent` trace id,
 * then a well-formed `x-request-id` (or the header a `correlationId()`
 * middleware was configured with). Undefined where they name none.
 */
export function inboundCorrelationId(
  headers: Record<string, string | undefined> | undefined,
  header = 'x-request-id',
): string | undefined {
  return parseTraceparent(headers?.['traceparent'])?.trace_id ?? acceptedRequestId(headers?.[header])
}

/** A fresh id, shaped as a W3C trace id so conduit continues it unchanged. */
export function mintCorrelationId(): string {
  return crypto.randomUUID().replace(/-/g, '')
}

/** The signal of a call nobody can cancel: one object, so a call that was
 *  handed none does not allocate a controller it will never reach. */
export const NEVER_ABORTED: AbortSignal = new AbortController().signal

export function enterRequest<T>(src: RequestSource, fn: () => T): T {
  const h = src.headers
  const madeAt = resolveMadeAt(src.madeAt ?? h?.[MADE_AT_HEADER], src.sentAt ?? h?.[SENT_AT_HEADER])
  return open({
    correlationId:  src.correlationId  ?? inboundCorrelationId(h) ?? mintCorrelationId(),
    idempotencyKey: src.idempotencyKey ?? h?.['idempotency-key'],
    locale:         src.locale         ?? h?.['accept-language']?.split(',')[0]?.trim(),
    traceparent:    src.traceparent    ?? h?.['traceparent'],
    tracestate:     src.tracestate     ?? h?.['tracestate'],
    origin:         src.origin,
    user:           src.user,
    caller:         src.caller,
    attestedBy:     src.attestedBy,
    operator:       src.operator,
    tenant:         src.tenant,
    tenantStatedIn: src.tenantStatedIn,
    ...(madeAt ? { madeAt } : {}),
  }, fn)
}

/**
 * Re-establish the scope because THIS call's principal differs from the one
 * already in it — service A running as alice calling B as bob, where anything
 * B calls must inherit bob.
 *
 * Not merged into enterRequest() because it is the other question: that one
 * says *a request starts here*, this one says *the same request, someone
 * else*. Everything but the principal is carried over, which is the whole
 * difference — a correlation id that changed mid-request is a broken trace.
 *
 * A call whose principal is already the one in scope opens NOTHING: on the
 * common path the two are the same object by construction, and an ALS run()
 * per service call would be paid by every nested call in the app to change
 * nothing. A call arriving with no store at all is an entry point of its own
 * and gets an internal request, which is what gives background work a
 * principal to propagate at all.
 */
export function reenterAs<T>(user: RequestMeta['user'], fn: () => T): T {
  const scoped = _requestStore.getStore()
  if (!scoped) return enterRequest({ origin: 'internal', user }, fn)
  if (scoped.user === user) return fn()
  return open({ ...scoped, user, attestedBy: undefined }, fn)
}

/** Run `fn` with the request's Idempotency-Key spoken for. A request without one opens nothing. */
export function takeKey<T>(fn: () => T): T {
  const scoped = _requestStore.getStore()
  if (!scoped?.idempotencyKey || scoped.keyTaken) return fn()
  return open({ ...scoped, keyTaken: true }, fn)
}

// The accessor authors use. Returns undefined outside a request
// (e.g. during boot / service init).
export function requestMeta(): RequestMeta | undefined {
  return _requestStore.getStore()
}

// ─── `$` — the service call you are inside ────────────────────────────────
//
// A request is one thing; a CALL inside it is another. `ctx.user` and
// `ctx.caller` belong to the request and ride RequestMeta above. `ctx.data`,
// `ctx.id`, `ctx.locals` and `$.db` belong to one invocation: fresh
// per call, and `transactional:` swaps the db under the method mid-call. So
// this is a second store with a second span, and NOT the announcing-service
// store below — that one is deliberately narrower, because widening it would
// stop a write inside an afterCommit effect from being announced.
//
// The span is the whole of _callService: the method selection, the idempotency
// claim, the pipeline, the announcement, the afterCommit drain, the outbox
// handoff. Everything that semantically belongs to this invocation. A nested
// call runs this again with its own context, so `$` inside it is the inner
// call and the outer one is untouched when it returns.
//
// A replayed idempotent call returns before any of that: it runs no hook and
// no method, so there is no user code to read `$` and nothing is owed.

const _callStore = new AsyncLocalStorage<ServiceContext>()

// Set when the call settles. An AsyncLocalStorage store PROPAGATES into every
// timer and microtask created inside the call, and nothing marked the call
// over — so a `setTimeout` scheduled from a hook found `$` answering the call
// it was scheduled from, long after that call had resolved, and `$.db` was the
// SETTLED transaction client, which still accepted writes (`FJS-687`). The
// whole safety argument for an ambient object is that it refuses outside a
// call; without this it did not refuse, it just answered something stale.
const ENDED = Symbol.for('junction.callEnded')

function markCallEnded(ctx: ServiceContext): void {
  ;(ctx as unknown as Record<symbol, unknown>)[ENDED] = true
}

/**
 * Run `fn` with `ctx` as the ambient call, and mark that call over when it
 * settles.
 *
 * The marking is here rather than in `callService` because this is the one
 * owner of the scope — the escape hatch a hand-built context uses has to get
 * the same guarantee, or `$` refuses in the ordinary path and answers stale in
 * the unusual one, which is the worse of the two arrangements.
 *
 * A nested call runs this again with its own context, so an inner call ending
 * says nothing about the outer one.
 */
export function enterCall<T>(ctx: ServiceContext, fn: () => T): T {
  return _callStore.run(ctx, () => {
    const out = fn()
    // `finally` rather than `then`: a call that THREW is just as over as one
    // that returned, and the timer it left behind is the same hazard.
    if (out instanceof Promise) return out.finally(() => markCallEnded(ctx)) as T
    markCallEnded(ctx)
    return out
  })
}

/**
 * Bind work a nested call hands to the commit scope to the call that queued it.
 *
 * The owner drains it from the OUTER call, after this one has settled, so
 * without this `$` and the principal anything it calls inherits are the outer
 * caller's. Not an AsyncLocalStorage snapshot: that would also restore the
 * commit scope, and work announced into a drained scope is lost.
 */
export function bindToCall<T>(ctx: ServiceContext, fn: () => T): () => T {
  const user = _requestStore.getStore()?.user ?? null
  return () => {
    // The call is open again for exactly this work; enterCall closes it after.
    ;(ctx as unknown as Record<symbol, unknown>)[ENDED] = false
    return reenterAs(user, () => enterCall(ctx, fn))
  }
}

/** The context of the call in progress, or undefined outside one. */
export function currentCall(): ServiceContext | undefined {
  return _callStore.getStore()
}

/**
 * `$` reads the call in progress. Two rules make it safe to be this broad:
 *
 *   NO INVENTED KEYS. Only junction's own contract properties can be assigned
 *   (WRITABLE below) — `$.dispatch = false` works, `$.myThing = 1` throws. What
 *   makes an ambient object dangerous is that anyone can keep state on it, not
 *   that it can be written at all: a fixed list cannot grow, so it is not a
 *   bag. Per-call state is `$.locals`, app state is `app.own()` (Invariant 5).
 *
 *   CALL LIFETIME. Outside a call it throws by name rather than answering
 *   undefined. An ambient dependency is an undeclared one — `steps(id)` does
 *   not say in its signature that it needs a call — and the whole of what
 *   makes that acceptable is that the failure is loud, immediate and names
 *   itself. Answering undefined would trade a loud bug for a silent one,
 *   which is the trade this exists to reverse.
 *
 * Resolved on every property read, never snapshotted: `transactional:` swaps
 * the transaction in before running the method, so a value captured earlier
 * is the wrong client.
 */
export type CallContext = ServiceContext & {
  /** The caller-scoped Litestone client — its one spelling. */
  readonly db: NonNullable<CallDb>
  /** `ctx.user` — the principal this call is running as. */
  readonly me: ServiceContext['user']
  /**
   * What this app is configured with, FOR THIS CALL.
   *
   * A read-only view over `app.config`, resolved through the one owner
   * (`core/config-scope.ts`) rather than reached for directly — so a value that
   * becomes per-tenant later becomes per-tenant for every reader at once,
   * instead of needing every reader found again (`FJS-D126`).
   *
   * Today it is `app.config`, for every caller, identically. Reading it is a
   * statement about WHEN the value is read and none at all about what it is.
   */
  readonly config: import('../config/index.ts').AppConfig

  /**
   * The app's logger, already told which call it is inside.
   *
   * `app.logger.child('orders.pay', { correlationId, userId, tenantId })` —
   * namespaced by service and method, with the request's own id on every line
   * it writes. The bound context is the whole of it: a log line that cannot be
   * joined to the request that produced it is a line nobody can act on, and
   * every framework that has solved this solved it exactly here (Adonis's
   * `ctx.logger`, Laravel's `Log::withContext`, Rails' `log_tags`,
   * django-structlog, nestjs-pino). Junction already opened the store — the
   * correlation id has been on `RequestMeta` the whole time — and nothing read
   * it into a log entry.
   *
   * Memoized per call, because a `child()` per read allocates a logger for
   * every line. Read `app.logger` directly for anything not inside a call; the
   * two coexist and the module-scope one is correct and unbound.
   */
  readonly log: import('./logger.ts').ILogger
}

function held(key: string | symbol): ServiceContext {
  const ctx = _callStore.getStore()
  if (ctx && !(ctx as unknown as Record<symbol, unknown>)[ENDED]) return ctx

  if (ctx) throw new Error(
    `[Junction] '$' was read after '${ctx.service}.${String(ctx.method)}' had finished ` +
    `(reading '${String(key)}').
` +
    `The call is over: its transaction has settled, its result has gone out, and ` +
    `'$.db' would be a client whose transaction is closed. This is what a ` +
    `setTimeout, a floating promise or an un-awaited effect scheduled inside a ` +
    `call looks like — the async context follows them, so '$' is still there ` +
    `and no longer means anything.
` +
    `Capture what you need BEFORE the call ends (const db = $.db), or do the ` +
    `work through ctx.afterCommit(fn) if it must run after the write, or ` +
    `ctx.enqueue(job, payload) if it must survive a crash.`
  )

  throw new Error(
    `[Junction] '$' was read outside a service call (reading '${String(key)}').
` +
    `'$' is the context of the service call in progress, so it exists inside a ` +
    `service method, a hook, an afterCommit effect, and anything they call — and ` +
    `nowhere else. At module scope it runs at import, before any call exists.
` +
    `From a job, a script or a boot task, go through a service ` +
    `(app.service('x').find()) or take the ctx parameter.`
  )
}

// The properties a service or a hook is MEANT to assign — junction's own
// contract, and nothing else. `$` refuses every other key, which is the whole
// of the read-only rule: what makes an ambient object dangerous is that anyone
// can invent a key on it and keep state there, not that it can be written at
// all. A fixed contract list cannot grow, so it is not a bag.
//
// Without this, `ctx.dispatch = false` — the documented way for a read-shaped
// custom method to say "do not broadcast this" — had no spelling on `$`, and
// eighteen call sites in one app had to keep taking a context for it.
const WRITABLE = new Set(['data', 'query', 'id', 'result', 'error', 'statusCode', 'dispatch'])

const NOT_WRITABLE = (key: string | symbol) =>
  `[Junction] '$.${String(key)}' cannot be assigned. A service may set ` +
  `${[...WRITABLE].join(', ')} — everything else is a view of the call, not a ` +
  `place to keep state: use $.locals for one call, or app.own() for the app.`

// Derived accessors: reachable by name, absent from the context's own keys.
// Enumerating one makes a spread EVALUATE it, and `$.db` on an app with no
// Litestone client throws — so `{ ...$ }` became the error it was reporting.
// One set, because three trap implementations have to agree about the list.
const DERIVED = new Set(['db', 'me', 'config', 'log'])

// ─── callLogger ───────────────────────────────────────────────────────────
// The child logger for one call, made once and kept on the context.
//
// A symbol rather than a `locals` key: `locals` is the app's scratch space and
// a framework value sitting in it is a name an app can collide with. The cache
// is per CONTEXT, so a nested call gets its own — which is right, because the
// namespace is that call's service and method.
const LOGGER = Symbol.for('junction.call.logger')

function callLogger(ctx: ServiceContext): import('./logger.ts').ILogger {
  const held = ctx as unknown as Record<symbol, unknown>
  if (held[LOGGER]) return held[LOGGER] as import('./logger.ts').ILogger

  const app = (ctx as { app?: { logger?: import('./logger.ts').ILogger } }).app
  if (!app?.logger) throw new Error(
    `[Junction] '$.log' — this call has no app on it. A hand-built context passed ` +
    `to a method directly carries no app; call through app.service(name), or use ` +
    `the logger you built the app with.`
  )

  const meta = _requestStore.getStore()
  // Only what is actually known. A key whose value is undefined reads as a
  // stated absence on every line, which is noise on the internal calls that
  // legitimately have no tenant and no principal.
  const bound: Record<string, unknown> = {}
  if (meta?.correlationId)        bound.correlationId = meta.correlationId
  if (ctx.user?.id)         bound.userId        = ctx.user.id
  if (isDelegated(ctx.user)) bound.delegateId   = delegateOf(ctx.user)!.id
  if (ctx.locals?.tenantId)       bound.tenantId      = ctx.locals.tenantId

  const ns  = ctx.service ? `${ctx.service}.${ctx.method ?? '?'}` : 'call'
  const log = app.logger.child(ns, bound)
  Object.defineProperty(ctx, LOGGER, { value: log, enumerable: false, configurable: true })
  return log
}

export const $: CallContext = new Proxy({} as CallContext, {
  get(_t, key) {
    // A context is not a promise. Left to fall through, `await $` and every
    // library that probes for a thenable would resolve it to something else.
    if (key === 'then') return undefined
    if (key === 'db') {
      const db = callDb(held(key))
      if (!db) throw new Error(
        `[Junction] '$.db' — this call has no Litestone client. ` +
        `Build the app with createApp({ db }) or createApp({ tenants }).`
      )
      return db
    }
    if (key === 'me') return held(key).user
    if (key === 'config') {
      const app = (held(key) as { app?: { configFor?: (t: string | null) => unknown } }).app
      if (!app?.configFor) throw new Error(
        `[Junction] '$.config' — this call has no app on it. A hand-built context ` +
        `passed to a method directly carries no app; call through app.service(name) ` +
        `or use app.configFor() where you hold the app.`
      )
      return app.configFor(held(key).locals?.tenantId ?? null)
    }
    if (key === 'log') return callLogger(held(key))
    // Symbols are protocol, not data — inspection and toString must not throw
    // outside a call, or a logger printing `$` becomes the error.
    if (typeof key === 'symbol') return _callStore.getStore()?.[key as never]
    return held(key)[key as keyof ServiceContext]
  },

  set(_t, key, value) {
    // Named rather than left to NOT_WRITABLE, whose advice — keep it in
    // $.locals — is wrong here: the set exists and is the right place, it is
    // just added to rather than replaced.
    if (key === 'system') throw new Error(
      `[Junction] '$.system' cannot be assigned — it is a Set two hooks may each ` +
      `add to, and an assignment drops what the other named. Use ` +
      `$.system.add(field) instead.`
    )
    if (typeof key === 'string' && WRITABLE.has(key)) {
      (held(key) as unknown as Record<string, unknown>)[key] = value
      return true
    }
    throw new Error(NOT_WRITABLE(key))
  },
  defineProperty(_t, key) { throw new Error(NOT_WRITABLE(key)) },
  deleteProperty(_t, key) { throw new Error(NOT_WRITABLE(key)) },

  has(_t, key) {
    if (DERIVED.has(key as string)) return true
    return key in held(key)
  },

  // Destructuring, spread and Object.keys() go through these, and they answer
  // the CONTEXT's own keys only.
  //
  // The DERIVED set is deliberately absent: they are accessors rather than data,
  // not data, and enumerating them makes a spread EVALUATE them — so `{ ...$ }`
  // on an app with no Litestone client threw the "no Litestone client"
  // error from inside a spread that never asked for a db. They stay reachable
  // by name through get() and `in`, which is what an accessor should be.
  //
  // `configurable: true` is required: the target is an empty object, and a
  // proxy may not report a non-configurable property its target does not have.
  ownKeys() {
    return Reflect.ownKeys(held('ownKeys'))
  },
  getOwnPropertyDescriptor(_t, key) {
    if (DERIVED.has(key as string)) return undefined
    const d = Reflect.getOwnPropertyDescriptor(held(key), key)
    return d ? { ...d, configurable: true } : undefined
  },
})

// ─── The commit scope — who owns the effects and the announcement ─────────
//
// A call decides *did this succeed* and then announces and drains its
// `afterCommit` queue. That is the right owner only when the call is also what
// makes the write durable, and under `transactional:` it is not: the rows
// belong to the OUTERMOST transaction, so a nested call settles on the wrong
// clock (`FJS-682`). Measured — on the rollback path the inner effect RAN and
// the inner announcement went out, both for a row that no longer exists.
//
// So a transaction opens a scope and the calls inside it hand their effects and
// their announcements over. Commit drains them, rollback discards them, and a
// nested transaction reuses the scope it finds rather than opening a second —
// which is what makes the OUTERMOST one the owner.
//
// `announced` is the third member and it is the tap's half. The Litestone tap
// suppresses a write `callService` already announced by comparing
// `announcingService()`, and litestone buffers a transaction's events to the
// commit — where the innermost span is the OUTER call's, so the comparison
// missed and the row was broadcast twice (measured: three events for one inner
// create). A name in this map is a name some call in this transaction has taken
// responsibility for, and its set is the ids of the rows it will announce --
// only those, since a sibling the call wrote is in no payload (`FJS-1357`).
export interface CommitScope {
  effects:       Array<() => unknown>
  announcements: Array<() => Promise<void>>
  announced:     Map<string, CoveredIds>
  /** Service caches to clear once the rows are visible to everyone, before anything is announced. */
  busts:         Array<() => void>
  /** Set once the transaction ended. The store outlives it (a drained effect, a
   *  timer), and work that joins a scope already drained is lost. */
  closed?:       'committed' | 'rolledBack'
  /** The channels `announce()` resolved for the rows written inside it (`announcedTo`). */
  told?:         ToldByRow
}

/**
 * The rows an announcement answers for. `row`: the payload carries it, or the
 * app silenced it. `reread`: the payload names no row, so the row the call was
 * addressed to is read back for it -- which finds nothing once it is removed.
 */
export type CoveredIds = Map<string, 'row' | 'reread'>

const _commitScopeStore = new AsyncLocalStorage<CommitScope>()

/** The scope in force, or undefined outside a transaction. */
export function commitScope(): CommitScope | undefined {
  const scope = _commitScopeStore.getStore()
  return scope?.closed ? undefined : scope
}

/**
 * Run `fn` inside a commit scope, returning the one it opened.
 *
 * Reuses an enclosing scope rather than nesting: a nested `$transaction` is a
 * SAVEPOINT inside the outer one, so its rows are not durable until the outer
 * commits and its effects belong to the outer drain.
 */
export function runInCommitScope<T>(fn: (scope: CommitScope, owner: boolean) => T): T {
  const existing = commitScope()
  // `owner` is answered here rather than inferred by the caller: whether a
  // scope was CREATED is knowable only at the moment of creation, and every
  // proxy for it (is it empty? is a flag set?) is true of a scope somebody else
  // opened a moment ago and has not filled yet.
  if (existing) return fn(existing, false)
  const scope: CommitScope = { effects: [], announcements: [], announced: new Map(), busts: [] }
  return _commitScopeStore.run(scope, () => fn(scope, true))
}

// Drains held by calls of one transaction are started in one synchronous sweep
// at its commit. Each waits for the one before, so frames keep the call order.
let sweep: Promise<void> | undefined

/**
 * A scope for ONE call, settled by the transaction the call's writes are in —
 * whoever opened it, `transactional:` or the app's own `$.db.$transaction`.
 * Litestone's `$hold` drops it with the savepoint that rolls back and runs
 * `drain` at the outermost commit. Undefined where the call is in no
 * transaction, or its client cannot hold.
 */
export function heldCommitScope(
  ctx: ServiceContext, drain: (scope: CommitScope) => Promise<void>, rollback: () => void
): CommitScope | undefined {
  const client = callDb(ctx) as { $hold?: (e: HeldEffect) => unknown } | null | undefined
  if (!client || typeof client !== 'object' || !('$hold' in client) || typeof client.$hold !== 'function') return undefined
  const scope: CommitScope = { effects: [], announcements: [], announced: new Map(), busts: [] }
  let asking = true, inTransaction = true
  client.$hold({
    name: 'junction announcements and afterCommit effects',
    // `$hold` runs `commit` at once when no transaction is open, which is the answer.
    commit: () => {
      if (asking) { inTransaction = false; return }
      // Every call's caches, before any call's announcement: a listener may read them all.
      for (const bust of scope.busts.splice(0)) bust()
      const before = sweep
      sweep = (async () => {
        await before
        // Past the release of litestone's write lock, which an effect may want.
        await new Promise<void>(r => setImmediate(r))
        // No commit scope: the transaction is over. `bindToCall` puts each piece
        // of work back in the call that queued it.
        await _commitScopeStore.run(undefined as never, () => drain(scope))
      })()
      queueMicrotask(() => { sweep = undefined })
      return sweep
    },
    rollback,
  })
  asking = false
  return inTransaction ? scope : undefined
}

// ─── Inside an afterCommit drain ─────────────────────────────────────────
// `afterCommit` is at-most-once: a crash between the commit and the effect
// loses it, where `ctx.enqueue` survives one. Mail and a Conduit send are the
// effects an app usually needed delivered, so they read this and warn in
// development (`FJS-D659`). A flag on the drain, not a second commit scope:
// it says only that the code running is an effect, never who owns it.
const _drainStore = new AsyncLocalStorage<string>()

/** Run one afterCommit effect, marked so a battery can tell it is one. */
export function runAfterCommitEffect<T>(label: string, fn: () => T): T {
  return _drainStore.run(label, fn)
}

/** The call whose afterCommit drain is running, or undefined outside one. */
export function inAfterCommitDrain(): string | undefined {
  return _drainStore.getStore()
}

const _warnedSites = new Set<string>()

/**
 * Warn once per call site that `what` ran inside an afterCommit drain. A
 * warning, not a refusal: a toast from afterCommit is correct. The site is the
 * first stack frame outside a battery's own source, which is the app's line.
 */
export function warnEffectInDrain(what: string): void {
  if (!isDevelopmentEnv()) return
  const call = _drainStore.getStore()
  if (call === undefined) return
  const frames = (new Error().stack ?? '').split('\n').slice(1)
  const site = frames.find(f => !/[\\/](junction|conduit)[\\/]src[\\/]|node:/.test(f))?.trim() ?? call
  if (_warnedSites.has(site)) return
  _warnedSites.add(site)
  console.warn(
    `[Junction] ${what} ran inside an afterCommit effect of '${call}' (${site}). ` +
    `afterCommit is at-most-once: a crash after the commit loses it. ` +
    `Use ctx.enqueue(job, payload) for an effect that must be delivered.`
  )
}

// ─── Which service is announcing this call, and which rows ───────────────
// Read by the Litestone adapter's write tap, which announces a write that
// nothing else did. Every service write also passes that tap, so without this
// the same mutation would be broadcast twice — once by callService's
// announcement point and once by the tap underneath it.
//
// It holds the service NAME rather than a boolean, because the suppression has
// to be as narrow as the announcement. `callService` announces for the service
// it is running; a write to a DIFFERENT model from inside a hook — the audit
// row an orders hook writes — is not covered by that announcement and must
// still fire. A boolean swallowed it, measured.
//
// And the ROWS, for the same reason one step narrower: the announcement carries
// the rows the call returns, so a method closing a parent's children one
// `update()` at a time wrote rows no payload names, and suppressing by name
// alone told nobody (`FJS-1357`). Which rows are covered is not known until the
// call has a result, and the tap sees the write before that — so a write under
// the call's name waits in `deferred` until the call settles, and one arriving
// after it is answered from `ids` directly. Either order, one answer.
//
// An ALS rather than a counter or a field: calls interleave, and a depth
// integer shared between two concurrent requests decrements under the wrong
// one. A nested call re-runs this with its own record, so the innermost scope is
// what the tap compares against — which is exactly the call that will announce.
//
// The store outlives the call: a timer or an unawaited promise started inside
// the method inherits it, and its later writes to the returned row are not in
// the frame the call already sent (`FJS-4275`). So coverage ends one
// `setImmediate` after the call settles. Litestone hands a write to the tap
// through one `setImmediate` (`defer`, litestone `core/hooks.js`), queued when
// the write finished, so every write the call made reaches the tap before that
// close and a write made after it reaches the tap after.
export interface CallCoverage {
  name:     string
  /** The ids the call's announcement covers; null until the call settles. */
  ids:      CoveredIds | null
  deferred: Array<{ id: unknown; announce: () => void; removed: boolean }>
  /** Set once the call's own writes have all reached the tap. */
  closed?:  boolean
  /** The channels `announce()` resolved for the rows the call wrote (`announcedTo`). */
  told?:    ToldByRow
}

const _serviceCallStore = new AsyncLocalStorage<CallCoverage>()

export function runInServiceCall<T>(coverage: CallCoverage, fn: () => T): T {
  return _serviceCallStore.run(coverage, fn)
}

/** The service whose announcement covers a write happening right now, if any. */
export function announcingService(): string | undefined {
  return _serviceCallStore.getStore()?.name
}

/**
 * The tap's question: is the write of row `id` to `name` covered by an
 * announcement some call will make? True when it is, and when it has been held
 * until the call knows — `announce` then runs at `settleCoverage` if the call's
 * rows turn out not to include it.
 */
export function coveredWrite(name: string, id: unknown, announce: () => void, removed = false): boolean {
  const inTransaction = _commitScopeStore.getStore()?.announced.get(name)
  if (inTransaction && covers(inTransaction, id, removed)) return true
  const call = _serviceCallStore.getStore()
  if (call?.name !== name || call.closed) return false
  if (call.ids === null) { call.deferred.push({ id, announce, removed }); return true }
  return covers(call.ids, id, removed)
}

function covers(ids: CoveredIds, id: unknown, removed: boolean): boolean {
  const how = id != null ? ids.get(String(id)) : undefined
  return how === 'row' || (how === 'reread' && !removed)
}

/**
 * Resolves once every write finished before this one has reached the tap.
 * Litestone hands a write to the tap through one `setImmediate`, so a call
 * announcing the moment it settled overtook a write made through no service
 * just before it, and every socket was told the older row last (`FJS-5203`).
 */
export function pastTheTap(): Promise<void> {
  return new Promise(resolve => { setImmediate(resolve) })
}

/** The call has its result: `ids` are the rows it announces, and every held write outside them announces now. */
export function settleCoverage(call: CallCoverage, ids: CoveredIds): void {
  call.ids = ids
  setImmediate(() => { call.closed = true })
  const held = call.deferred
  call.deferred = []
  for (const { id, announce, removed } of held) {
    if (covers(ids, id, removed)) continue
    try { announce() }
    catch (e) { console.error(`[Junction] announcing a write '${call.name}' made to a row it did not return threw: ${(e as Error)?.message}`) }
  }
}

// ─── The channels announce() resolved for a row ──────────────────────────
// A service announcing through the hook declares no `channel:`, so the tap has
// nowhere to send the removal an update owes, and only the tap holds the
// before-image (`FJS-5156`). The hook leaves the channels it resolved here and
// the tap sends to them.
//
// Either half may arrive first: litestone hands a write to the tap one
// `setImmediate` after it and the hook runs once the method has returned, so a
// removal waits on the call's record until the hook has named a channel. Under
// a transaction the events reach the tap at the commit, with the OUTERMOST
// call's record in force, so the channels are kept on the commit scope too.
interface Told { targets?: unknown[]; waiting: Array<(targets: unknown[]) => void> }
export type ToldByRow = Map<string, Told>

const toldKey = (name: string, id: unknown) => `${name}\0${String(id)}`

/** `announce()`'s half: the channels it resolved for row `id` of service `name`. */
export function announcedTo(name: string, id: unknown, targets: unknown[]): void {
  if (id == null || !targets.length) return
  const key   = toldKey(name, id)
  const scope = _commitScopeStore.getStore()
  const call  = _serviceCallStore.getStore()
  for (const holder of [scope, call?.name === name ? call : undefined]) {
    if (!holder) continue
    const rows = holder.told ??= new Map()
    const told = rows.get(key) ?? { waiting: [] }
    rows.set(key, told)
    told.targets = targets
    for (const send of told.waiting.splice(0)) send(targets)
  }
}

/** The tap's half: `send` runs with the channels `announce()` resolved for the row, now or once it has. */
export function whenAnnouncedTo(name: string, id: unknown, send: (targets: unknown[]) => void): void {
  if (id == null) return
  const key  = toldKey(name, id)
  const call = _serviceCallStore.getStore()
  const mine = call?.name === name && !call.closed ? call : undefined
  const known = _commitScopeStore.getStore()?.told?.get(key)?.targets ?? mine?.told?.get(key)?.targets
  if (known) { send(known); return }
  if (!mine) return
  const rows = mine.told ??= new Map()
  const told = rows.get(key) ?? { waiting: [] }
  rows.set(key, told)
  told.waiting.push(send)
}

/**
 * The principal for an internal call — the one owner of *the principal propagates*.
 *
 * Both places that build an internal `ServiceContext` ask this rather than
 * carrying the rule, because the rule is three lines and the two copies would
 * be the same call answering two things depending on which door it came in by.
 *
 *   opts has no `user` key   → inherit the request's principal (propagation)
 *   opts.user is null   → as nobody, deliberately
 *   opts.user is a user → that one, frozen
 *
 * `in`, not `??`: absent and null are different answers, and conflating them
 * removes the only way to say *read this as a stranger would*.
 */
export function inheritedCaller(): { ip?: string; userAgent?: string; headers: Record<string, string> } {
  // `{}` with an empty header bag when there is nothing to inherit — a job or a
  // script has no client, and the shape stays the same either way so a reader
  // never has to test for it.
  return _requestStore.getStore()?.caller ?? { headers: {} }
}

export function resolvePrincipal(opts: CallOptions): SessionContext | null {
  if ('user' in opts && opts.user !== undefined)
    return opts.user ? freezeUser(statedSession(opts.user)) : null

  const inherited = _requestStore.getStore()?.user
  return inherited ? freezeUser(inherited) : null
}

// A stated principal is a SessionContext, and the caller's id is `id`. A hand-
// built one that spells it `userId` would run with no caller: `$.me.id`, the
// audit line, the logger and the response cache key all read nothing while the
// test passes (`FJS-1890`, `FJS-D1307`).
function statedSession(user: SessionContext): SessionContext {
  const u = user as unknown as Record<string, unknown>
  if (u.id !== undefined && u.id !== null) return user
  const shape = 'userId' in u ? `it has 'userId' (${JSON.stringify(u.userId)}), which is not the key` : `its keys are ${Object.keys(u).join(', ') || 'none'}`
  throw new Error(
    `[Junction] the stated user has no 'id' — ${shape}.
` +
    `An internal call's principal is a SessionContext, and the caller's id is ` +
    `'id'; a service reads it as $.me.id. Build one with ` +
    `sessionContext({ id }) from @frontierjs/testing, run deferred work through ` +
    `app.runAs(id, fn), or pass { user: null } to call as nobody.`
  )
}

// ─── Auth principal sharing ──────────────────────────────────────────────
// The session user is treated as read-only once it enters the service
// layer. Instead of deep-cloning it on EVERY internal call (hot-path
// allocation, and fan-out patterns clone repeatedly), we freeze it once
// and share the reference: mutation attempts throw in strict mode instead
// of silently leaking into sibling calls, and already-frozen objects pass
// through for free. Session objects are created fresh per verifySession(),
// so freezing never bleeds across requests.

/**
 * The one writer of a call's principal after the call began (a claim resolved
 * for it). `$` refuses assignment, and a hook may hand `$` where it was given
 * a context, so the write goes to the held context either way.
 */
export function setPrincipal(ctx: ServiceContext, user: SessionContext | null): void {
  const target = (ctx as unknown) === ($ as unknown) ? held('user') : ctx
  target.user = user
}

export function freezeUser<T extends object>(user: T): T {
  if (Object.isFrozen(user)) return user
  // Shallow-freeze nested plain objects too — SessionContext is flat in
  // practice, but a permissions array/object shouldn't be a mutation hole.
  for (const v of Object.values(user)) {
    if (v && typeof v === 'object' && !Object.isFrozen(v)) Object.freeze(v)
  }
  return Object.freeze(user)
}

// ─── The caller's IP, whichever context you are holding ───────────────────────
//
// A TransportContext carries `ip` at the top level, because at that point there
// is nothing else — no service, no principal. A ServiceContext splits the client
// facts into `ctx.caller`, so the same value lives at `ctx.caller.ip`.
//
// One accessor for both, because that one-line gap is what grew a third rate
// limiter inside @frontierjs/auth (FJS-017). Anything that runs on both sides of
// the bridge should ask this rather than pick a side.
export function clientIp(ctx: unknown): string {
  const c = ctx as { caller?: { ip?: string }; ip?: string } | null | undefined
  return c?.caller?.ip ?? c?.ip ?? 'unknown'
}

// What `protect()` took off this call's answer, kept so an announcement that
// reads the row again takes the same fields off it.
const _protected = new WeakMap<object, Array<(row: Record<string, unknown>) => void>>()

export function noteProtected(ctx: object, strip: (row: Record<string, unknown>) => void): void {
  const held = _protected.get(ctx)
  if (held) held.push(strip)
  else _protected.set(ctx, [strip])
}

export function stripProtected<T>(ctx: object, row: T): T {
  if (row && typeof row === 'object') for (const strip of _protected.get(ctx) ?? []) strip(row as Record<string, unknown>)
  return row
}
