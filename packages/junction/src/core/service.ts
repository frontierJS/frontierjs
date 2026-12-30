// core/service.ts
// Service layer — the heart of the framework.
// createService() states a service: a definition, which a file export-defaults.
// The registry builds it — buildService() composes hooks + base + custom
// methods, over buildBase()'s CRUD. Called by the transport.

import { createHash } from 'node:crypto'
import { delegateOf, isDelegated, standingsOf } from '../auth/delegation.ts'
import type { ServiceContext, ServiceMethod, Transport } from './context.ts'
import { CRUD_METHODS, TRANSPORTS, requestMeta,reenterAs, takeKey, enterCall, bindToCall, currentCall, runInServiceCall, settleCoverage, withCallEffects, commitScope, runInCommitScope, heldCommitScope, runAfterCommitEffect, callSlots, callDb, setCallDb } from './context.ts'
import type { CommitScope, CallCoverage, CoveredIds, OutboxRelay } from './context.ts'
import { claimIdempotency, type IdempotencyClaim } from './idempotency.ts'
import { occurrenceKey } from '@frontierjs/toolbelt/history'
import { pageBounds, type PageBounds } from './directives.ts'
import { diagnostic, isDiagnosticMode } from './diagnostics.ts'
import {
  resolvePipelines,
  mergeHookMaps,
  runPipeline,
  runErrorStage,
  HOOK_STAGES,
  afterDataHook,
  type Hook,
  type AroundHook,
  type HookMap,
  type ResolvedPipeline
} from './hooks.ts'
import { NotFound, Forbidden, MethodNotAllowed, Unprocessable, toFrameworkError } from './errors.ts'
import { fieldError } from './field-errors.ts'
import { createMemoryCache, type ICache }         from '../cache/index.ts'
import { wrapResult, isServiceResult, resultData, refuseStream, describeStream, describeShape, ResultShapeError, type ServiceResult } from './envelope.ts'
import { isFrameHook } from './hooks-builtin.ts'
// NOTE: service.ts ⇄ litestone.ts is an intentional, safe ESM cycle:
// litestone imports buildService (used only inside functions) and this
// module imports createLitestoneBase (used only inside buildBase).
import { createSchema } from './schema.ts'
import { AUTO_EVENT_MAP, isAnnounceHook } from './events.ts'
import {
  createLitestoneBase, autoValidate, validateInput, gateAuthAround, autoFilter, autoSort, liftReservedQuery,
  watchFilterReads, markDerived, isDerivedHook, isCrudGatedMethod,
  jsonSchemaToJunctionSchema, resolveDefsKey, announcementPayload, declaredTransitionMethods, declaresNoSoftDelete, accessorCandidates,
  heldClaims,
} from './litestone.ts'

// ─── Service-level cache ──────────────────────────────────────────────────
// Declared on createService({ cache: true | { ttl, keyBy } }).
// Hooks are injected automatically — no manual hook wiring required.

export type CacheDeclaration =
  | true
  | {
      ttl?:   string
      keyBy?: (ctx: ServiceContext) => string
      /**
       * This service's answers do not depend on the tenant, so one entry may
       * serve all of them.
       *
       * Off by default, and the default is the safe direction: the cache lives
       * on the APP and not on the client, so one process serving two tenants
       * shares one cache under both strategies, and the first caller to warm an
       * entry decided what every other tenant read. Nothing downstream could
       * see it — the query that produced the value was correctly scoped and the
       * rows are real, they just belong to somebody else.
       *
       * Declare it for a service over a model no tenant owns — a `@@tenant(none)`
       * lookup table, a public catalog. It is a statement about the DATA, so
       * it is the app's to make: the framework can see that a tenant is in
       * scope and cannot see whether the answer depended on it.
       */
      shared?: boolean
    }

// Service cache resolution, in precedence order:
//   1. The app's `serviceCache` -- claimed with `app.own('serviceCache', c)`
//      to swap in e.g. a SQLite-backed cache, else created lazily as a memory
//      cache. app.stop() destroys it (entries + GC timer).
//   2. A module-level fallback for bare callService() usage with no app
//      (direct pipeline tests).
let _fallbackCache: ICache | null = null   // lazy, for app-less contexts only

const DEFAULT_CACHE_OPTS = { defaultTtl: '30 seconds', maxSize: 1000 }

function resolveCache(ctx: ServiceContext): ICache {
  // Only treat ctx.app as a cache host when it's a REAL app (has a service
  // registry) -- bridge.internal() stubs ctx.app with a fresh {} when no app
  // is passed (bare callService in tests), and hanging a cache off each
  // throwaway stub would mean a new empty cache per call (never a hit).
  const app = ctx.app as { serviceCache?: ICache; services?: unknown } | undefined | null
  if (app && typeof app === 'object' && app.services !== undefined) {
    if (!app.serviceCache) app.serviceCache = createMemoryCache(DEFAULT_CACHE_OPTS)
    return app.serviceCache
  }

  if (!_fallbackCache) _fallbackCache = createMemoryCache(DEFAULT_CACHE_OPTS)
  return _fallbackCache
}

/**
 * Builds a deterministic, normalized cache key from a ServiceContext.
 *
 * find → `{service}:find::{sorted-params}:{sorted-directives}:{sorted-reserved}:{uid=userId | ''}:{claims digest | ''}`
 * get  → `{service}:get:{id}:{sorted-params}:{sorted-directives}:{sorted-reserved}:{uid=userId | ''}:{claims digest | ''}`
 *
 * Built through `occurrenceKey`, every part always present, because the id and
 * the query's keys are written by the caller: joined raw on `:`, a guest asking
 * for id `1:uid=5` spelled user 5's key for id `1` and was answered with their
 * row. The service name stays outside it, as the prefix `bustCache` clears.
 *
 * Query params are key-sorted so param order never produces phantom misses.
 * The directives are in the key because the bridge has already moved every
 * `$`-param out of `ctx.query`: keyed on the query alone, page 2 was answered
 * with page 1 and a `$select` read with whichever shape was cached first.
 * `ctx.reserved` is in it for the same reason, moved out by `callService`. A
 * get's query is in it because a filter the row fails is a 404.
 * User ID is appended when present — naturally scopes auth'd routes without
 * needing to inspect the hook pipeline.
 *
 * The TENANT is not appended here; `buildCacheHooks` does it, outside a custom
 * `keyBy`. The `uid` segment is what made the gap invisible: a cached list is
 * keyed by the caller, so two callers in one tenant share correctly and two
 * callers in two tenants shared too.
 */
function buildCacheKey(ctx: ServiceContext): string {
  const isGet = ctx.method === 'get'
  return `${ctx.service}:${occurrenceKey(
    isGet ? 'get' : 'find',
    isGet ? String(ctx.id ?? '') : '',
    sortedPairs(ctx.query),
    sortedPairs(ctx.directives),
    sortedPairs(ctx.reserved),
    ctx.user?.id != null ? `uid=${ctx.user.id}` : '',
    claimPart(ctx),
  )}`
}

/**
 * The claims this request proved scope its rows, and a guest's are never on
 * `ctx.user`: without them every grant holder and every stranger share one
 * entry. Hashed, because a claim may be the bearer's token itself and the store
 * may be a file. Empty for a caller holding none, so public calls still share.
 */
function claimPart(ctx: ServiceContext): string {
  // A pair is keyed on both ids by getKey, and heldClaims refuses one.
  const claims = isDelegated(ctx.user) ? {} : heldClaims(ctx)
  const held   = Object.keys(claims).sort().map(k => [k, claims[k]])
  if (!held.length) return ''
  const text = JSON.stringify(held, (_k, v) => typeof v === 'bigint' ? `${v}n` : v)
  return `claims=${createHash('sha256').update(text).digest('hex')}`
}

function sortedPairs(params: object | undefined): string {
  const record = (params ?? {}) as Record<string, unknown>
  return Object.keys(record)
    .filter(k => record[k] !== undefined)
    .sort()
    .map(k => `${JSON.stringify(k)}=${JSON.stringify(record[k])}`)
    .join('&')
}

type HookFn = (ctx: ServiceContext) => Promise<void> | void

function buildCacheHooks(
  serviceName: string,
  decl: CacheDeclaration,
): { checkCache: HookFn; storeResult: HookFn; bustCache: HookFn } {
  const opts      = decl === true ? {} : decl
  const customKey = opts.keyBy
  const ttl       = (opts as { ttl?: string }).ttl
  const shared    = (opts as { shared?: boolean }).shared === true

  // The tenant segment is appended OUTSIDE the custom key, so `keyBy` cannot
  // opt out of correctness. A key function says what makes two calls the same
  // call within a tenant; it was never asked about the tenant, and an app that
  // wrote one before tenancy existed would silently lose the partition.
  const getKey = (ctx: ServiceContext) => {
    // The service name is outside the custom key too: the store is the app's,
    // shared by every service, and `bustCache` finds this service's entries by it.
    const base   = customKey ? `${serviceName}:${customKey(ctx)}` : buildCacheKey(ctx)
    const tenant = shared ? null : ctx.locals?.tenantId
    // Outside the custom key for the tenant's reason: what a bot is answered for
    // a person is less than the person is.
    const acting = delegateOf(ctx.user)
    return `${base}${tenant ? `:t=${tenant}` : ''}${acting ? `:as=${String(acting.id)}` : ''}`
  }

  // Isolation is the CACHE's contract, not this hook's: after-hooks (protect(),
  // custom shapers) mutate ctx.result in place, and a driver handing back a
  // live reference would let them corrupt the cached copy. Cloning here as
  // well was a second answer to that, and only the driver's can be true of a
  // driver this hook has never heard of (`FJS-898`).
  //
  // A hit is the FINAL answer, and the after hooks still run over it for their
  // side effects. What they do to it is thrown away: it was shaped once already,
  // and storing it again would shape it once more per read and renew its ttl.
  //
  // Neither half runs inside an open transaction: what it reads is not committed,
  // so it may be stored for nobody, and the shared entry lacks its own writes.
  //
  // The key is taken once, after every `before` hook, and the answer is stored
  // under that one. Taken ahead of them, a caller who typed the filter a hook
  // sets was handed the rows of the caller that hook had scoped. Taken again to
  // store, a body that writes to `ctx.query` files its answer under another call.
  const answered = new WeakMap<ServiceContext, unknown>()
  const keys     = new WeakMap<ServiceContext, string>()
  const checkCache: HookFn = (ctx) => {
    if (commitScope()) return
    const key = getKey(ctx)
    keys.set(ctx, key)
    const hit = resolveCache(ctx).get(key)
    if (hit === undefined) return
    ctx.result = hit
    answered.set(ctx, structuredClone(hit))
  }

  const storeResult: HookFn = (ctx) => {
    if (answered.has(ctx)) {
      ctx.result = answered.get(ctx) as ServiceContext['result']
      return
    }
    // `undefined` as well as null: a method that answered nothing has no
    // result to cache, and set() refuses one because get() could not read it
    // back apart from a miss.
    // No key means a hook answered the call before the cache was asked.
    const key = keys.get(ctx)
    if (key !== undefined && ctx.result != null && !commitScope()) {
      resolveCache(ctx).set(key, ctx.result, ttl)
    }
  }

  const bustCache: HookFn = (ctx) => {
    resolveCache(ctx).clear(`${serviceName}:`)
  }

  return { checkCache, storeResult, bustCache }
}



/**
 * Where a service's mutations are broadcast — the value of `channel:`.
 *
 * Named `channel` and not `publish`: 'publish' is a perfectly ordinary METHOD
 * name (publish a draft), and reserving it as an option key would stop a
 * service from having one. A noun cannot collide with a verb-shaped method.
 *
 *   'posts'        a channel name — the common case
 *   (rows, ctx) => a channel or its name, an array of them, or null to skip;
 *                  `ctx` is null for a write outside any service call, so read
 *                  the target off the row (`FJS-1741`)
 *   false          declared opt-out (documents intent; same effect as omitting)
 *
 * Omitted means no broadcast. See announceToChannels() for why the default is
 * off rather than on.
 */
export type ChannelDeclaration =
  | string
  | false
  | ((data: unknown, ctx: ServiceContext | null) => unknown)

/**
 * A service, described. Everything a reader outside the core needs, and nothing
 * that is an implementation detail of how the service was built.
 */
export interface ServiceDescription {
  name:       string
  /** The accessor this service is over, `null` for one declared `model: null`. */
  model:      string | null
  /** Declared custom methods, before the method selection. */
  customMethods: string[]
  /** What the service will answer, policy applied. */
  methods:    string[]
  allowBulk:  boolean
  /** Row cap on one filtered bulk patch/remove. */
  bulkMax:    number
  /**
   * Query keys this service owns rather than filters on. Reported for the same
   * reason `allowBulk` is: a caller cannot tell a reserved key from a column by
   * looking at the URL, and `/manifest` is where that kind of question is asked.
   */
  reservedQuery: string[]
  softDelete: string | null
  cache:      boolean
  idField:    string
  /** Methods that run inside a transaction spanning the whole pipeline. */
  transactional: string[]
  /**
   * The `type` in the seed each method's payload must satisfy, keyed by method.
   *
   * Reported because a declared input is a fact about the WIRE, and the one
   * place it is written is a service file nobody calling the API can read.
   */
  inputs:     Record<string, string>
  /** The `type` in the seed each method answers with, keyed by method. */
  outputs:    Record<string, string>
  /**
   * The level each custom method declared in `methods:`, keyed by method.
   *
   * Reported beside `inputs` for the same reason: it is a fact about who may
   * call the method, written in a service file nobody calling the API can read,
   * and a method missing from it is graded by presence alone
   * (`customMethodGrade` in `core/litestone.ts`).
   */
  methodGates: Record<string, number>
  /**
   * The tool class each method declared in `methods: [{ method, ai }]`, keyed
   * by method. A method absent here takes its verb's default, which is mcp's
   * projection to apply: junction enforces nothing about it.
   */
  methodClasses: Record<string, ToolClass>
  /** The claims a caller must hold for each method that declares any (`FJS-D514`). */
  methodClaims: Record<string, string[]>
  /** The custom methods declared `read: true`, whose answer is never kept or announced (`FJS-D505`). */
  readMethods: string[]
  /** The custom methods declared `stream: true`, which answer in frames (`FJS-D1031`). */
  streamMethods: string[]
  /** The custom methods declared `tenant: false`, which span tenants and answer a platform principal alone (`FJS-D2320`). */
  platformMethods: string[]
  /** The model each method declared it answers, where not the service's own (`FJS-D914`). */
  answers: Record<string, string>
  /**
   * The callers each method declared may reach it (`FJS-D2237`); a method
   * absent takes every transport. `methods` above is the in-process list, so a
   * reader on a wire filters it by this.
   */
  transports: Record<string, Transport[]>
  /** The scope each method requires of a key issued with scopes; a method absent refuses one (`FJS-D916`). */
  scopes: Record<string, string | false>
  /** The merged hook declaration — what ran, not how it was resolved. */
  hooks:      HookMap
  /**
   * Where this service's mutations are broadcast, as something a JSON reader
   * can hold: the channel name for the string form, `true` for a function
   * target, `false` for the declared opt-out, and `null` for a service that
   * declares nothing — which falls through to the app-level
   * `announceDefault()` if one is registered.
   */
  channel:    string | boolean | null
  /** Present when the service was given an explicit schema. */
  schemas?:   { create?: unknown; patch?: unknown }
}

/**
 * Which methods run inside a database transaction spanning the WHOLE pipeline.
 *
 *   transactional: true                every mutating method
 *   transactional: ['create', 'pay']   these, named
 *   transactional: false               declared opt-out
 *
 * `find`/`get` are never wrapped whatever is declared — a read taking
 * `BEGIN IMMEDIATE` would serialize every reader behind every other.
 */
export type TransactionalDeclaration = boolean | string[]

export interface Service {
  name:     string
  /** The accessor, or `null` for a service declared over no model — read through `serviceAccessor`. */
  model?:   string | null
  /** Channel(s) to broadcast mutations to. Omitted = no broadcast. */
  channel?: ChannelDeclaration
  /** Methods wrapped in a transaction, resolved from the declaration. */
  _transactional?: readonly string[]
  /** Clears this service's cached answers. Present only when `cache:` is declared. */
  _bustCache?: (ctx: ServiceContext) => void
  /**
   * Whether bulk (query-targeted, id-less) writes are permitted.
   *
   * Carried onto the built service so consumers can read it back. It was
   * declared on ServiceDefinition and honored internally, but never landed
   * on the service object — so `/metrics` reported `allowBulk: false` for
   * every service, including ones configured `allowBulk: true`.
   */
  allowBulk?: boolean

  /**
   * Row cap on one filtered bulk patch/remove, carried for the same reason
   * `allowBulk` is: `/metrics` and `describe()` report it.
   */
  bulkMax?: number

  /**
   * The column this service addresses a row by, 'id' when absent. Carried
   * because the announcement re-reads and covers a row by it, and holds nothing
   * but the service there.
   */
  idField?: string

  /**
   * The page size the service DECLARED, carried because `callService` is where
   * a wire's `$limit` is graded against `max` -- it holds nothing but the
   * service once the context is made (`FJS-D896`). Absent when undeclared,
   * which pages by `config.paginate` (see `pageBounds`), and on a service over
   * no model, which does not page.
   */
  paginate?: PageBounds

  /**
   * Query keys this service owns rather than filters on — see the declaration.
   * Carried onto the built service because `callService` reads it off the
   * service, which is the only thing it holds when the context is already made.
   */
  reservedQuery?: readonly string[]

  /**
   * The DECLARATION, as written — `['find','get']` or `'readOnly'`.
   *
   * Carried on the built service as written. `_methods` below is the resolved
   * form and the one to read.
   */
  methods?: MethodSelection

  /**
   * The resolved method allow-list, or null when none was declared.
   *
   * Read it through `isMethodAllowed()` / `allowedMethodNames()` rather than
   * directly — those are what callService and the three advertisers agree on.
   */
  _methods?: Set<string> | null

  /**
   * CRUD verbs the model cannot answer — `restore` over a model with no
   * `@@softDelete`. Kept apart from `_methods` so an unlisted name stays the
   * 404 it is on a service with no allow-list, and a verb listed here is the
   * 405 of any method the policy leaves out. Read through `isMethodAllowed()`.
   */
  _unserved?: ReadonlySet<string>

  /**
   * The declared input type per method, resolved from `methods:`.
   *
   * The hook that enforces it is already in the pipeline; this is the readable
   * form, for `describe()` and everything that reads it.
   */
  _inputs?: Record<string, string>

  /** The declared `output:` type per method, as `_inputs` is for `input:`. */
  _outputs?: Record<string, string>

  /**
   * The level each custom method DECLARED in `methods:`, keyed by name. The
   * hook that enforces it is built from the same read; this is the readable
   * form, and a method absent here takes the model's read gate as its floor.
   */
  _methodGates?: Record<string, number>
  /** The `ai:` each `methods:` entry DECLARED, keyed by name. */
  _methodClasses?: Record<string, ToolClass>
  /** The claims each custom method DECLARED in `methods:`, keyed by name. */
  _methodClaims?: Record<string, string[]>
  /** The custom methods DECLARED `read: true` in `methods:`. Read through `isReadMethod`. */
  _readMethods?: string[]
  /** The custom methods DECLARED `stream: true` in `methods:`. Read through `isStreamMethod`. */
  _streamMethods?: string[]
  /** The custom methods DECLARED `tenant: false` in `methods:`. */
  _platformMethods?: string[]
  /** The custom methods DECLARED `log: false` in `methods:`. Read through `isUnloggedMethod`. */
  _unloggedMethods?: string[]
  /** The `transports:` each `methods:` entry DECLARED, keyed by name. Read through `isMethodAllowed`. */
  _methodTransports?: Record<string, Transport[]>
  /** The model each custom method DECLARED it answers, keyed by name. Read through `answerAccessor`. */
  _answers?: Record<string, string>
  /** The `scope:` declarations, as written. Read through `requiredScope`. */
  _scope?: ScopeDeclaration

  find:     (ctx: ServiceContext) => Promise<unknown>
  get:      (ctx: ServiceContext) => Promise<unknown>
  create:   (ctx: ServiceContext) => Promise<unknown>
  update:   (ctx: ServiceContext) => Promise<unknown>
  patch:    (ctx: ServiceContext) => Promise<unknown>
  remove:   (ctx: ServiceContext) => Promise<unknown>
  restore?: (ctx: ServiceContext) => Promise<unknown>
  declaredFields?: (ctx: ServiceContext) => Promise<unknown>
  // Optional for the reason `restore` is: a service built over no model, or by
  // a caller that supplied its own method map, answers neither.
  aggregate?: (ctx: ServiceContext) => Promise<unknown>

  // Hook registration — can be called multiple times, hooks accumulate
  hooks:    (map: HookMap) => void

  /**
   * The resolved pipelines for these app-level hooks.
   *
   * The one owner. Memoized on the app map's identity and a version this
   * service's own `hooks()` bumps, so both inputs are in the key and a stale
   * answer cannot be handed out. Callers pass the app hooks they intend to run;
   * they get pipelines that include them.
   */
  pipelines: (appHooks?: HookMap | null) => Record<string, ResolvedPipeline>

  /**
   * What this service IS — the one answer, for anything that describes it.
   *
   * /manifest, the OpenAPI generator and /metrics each used to reach into
   * `_meta`, `_schemas`, `_hookMap` and the custom-method rule directly, casting on the
   * way in. Three readers of four internals is three chances to read a
   * different service than the one that answers the request.
   */
  describe: () => ServiceDescription

  // ── Hook-bypass methods (à la Feathers _find/_get) ───────────────────────────────
  // Call the underlying method directly — no hook pipeline, no events, no cache.
  // Intentional escape hatch for:
  //   • Reading inside a before hook without re-triggering hooks
  //   • Job handlers that explicitly don’t want side-effects
  //   • Low-level seeding / migration scripts
  // If you want side-effects (announce, audit, cache-bust) use service() instead.
  _find:    (ctx: ServiceContext) => Promise<unknown>
  _get:     (ctx: ServiceContext) => Promise<unknown>
  _aggregate: (ctx: ServiceContext) => Promise<unknown>
  _create:  (ctx: ServiceContext) => Promise<unknown>
  _update:  (ctx: ServiceContext) => Promise<unknown>
  _patch:   (ctx: ServiceContext) => Promise<unknown>
  _remove:  (ctx: ServiceContext) => Promise<unknown>
  _restore: (ctx: ServiceContext) => Promise<unknown>

  // Internal. The merged declaration — read by pipelines() and by /manifest.
  // There is no separate resolved copy: one existed, and keeping the two
  // agreeing was a hand job with four writers.
  _hookMap: HookMap

  /**
   * The service's custom methods, resolved once at construction.
   *
   * Dispatch and the three advertisers (manifest, OpenAPI, /metrics) read this
   * rather than re-deciding what counts as a custom method. They are also own keys
   * on the service, so `svc.reboot` still works and a spread still carries them
   * — the table is what is authoritative.
   */
  _customMethods: CustomMethodMap

  /**
   * Authoring mistakes found while this service was built — a `methods:` entry
   * with no function behind it, or one naming a service option. Read by
   * `start()`'s `check-authoring` phase, which refuses with every one of them
   * at once (`FJS-D199`).
   */
  _authoringFindings?: string[]
}

// ─── Service call entry point ─────────────────────────────────────────────
// Called by the transport after bridge.toContext()

// Minimal event emitter interface — avoids importing IEventBus here
interface EventEmitter {
  emit(event: string, data: unknown): void | Promise<void>
  hasListeners?(event?: string): boolean
}

// Telemetry fast path: app.telemetry always exists, but most apps never
// subscribe to it. When the emitter can report listener counts and reports
// none, skip the per-call UUID + event-object allocations entirely.
// Emitters without hasListeners() (custom test doubles) keep full emits.
function telemetryEnabled(t?: EventEmitter): boolean {
  if (!t) return false
  return typeof t.hasListeners === 'function' ? t.hasListeners() : true
}

// ─── Telemetry events ─────────────────────────────────────────────────────
// Emitted on app.telemetry by callService() and runPipeline().
// Correlate by telemetryId to build per-request profiles.

export interface CallStartEvent {
  telemetryId: string
  /** The call this one was made from, so a nested call's span hangs off its caller. */
  parentTelemetryId?: string
  service:     string
  method:      string
  transport:   string
  userId:      string | null
  /** The bot acting for `userId`, on such a call only. */
  delegateId?: string
  id:          string | number | null
}

export interface TelemetryEvent {
  telemetryId?: string               // undefined for bypass calls (_find etc.)
  service:      string
  method:       string
  transport:    string               // 'http' | 'websocket' | 'internal'
  userId:       string | null        // null for unauthenticated calls
  id:           string | number | null
  durationMs:   number
  status:       'ok' | 'error'
  error?:       { name: string; message: string; status: number }
}

export interface HookTelemetryEvent {
  telemetryId:  string | undefined
  service:      string
  method:       string
  phase:        'before' | 'after' | 'around' | 'error'
  hookName:     string               // fn.name or 'anonymous'
  index:        number               // position in hook array
  durationMs:   number
  status:       'ok' | 'error'
  error?:       { name: string; message: string }
}

const CRUD_METHOD_SET = new Set<string>(CRUD_METHODS)
// The one method the framework answers beside CRUD (`FJS-D487`): the custom
// fields a workspace declared on an @@extensible model. It is not in the
// custom table, which is what `describe()`, the manifest and OpenAPI list, so a
// service over a model with none does not advertise a method it will 404.
const DECLARED_FIELDS = 'declaredFields'
// The CRUD verbs that write nothing. A custom method joins them only by
// declaring it (`isReadMethod`).
const CRUD_READ_METHODS = new Set(['find', 'get', 'aggregate'])

/**
 * The function behind a custom method name, or undefined.
 *
 * **The table is the whole answer.** It used to fall back to an own key on the
 * service object, which made `X-Service-Method` an allow-list written as a
 * block-list: six CRUD names were refused and every other own function was
 * dispatchable, so a caller could name `_create` or `_find` — the twins that
 * skip `autoValidate` and `autoFilter` — or `pipelines` and `describe`, which
 * hand back the hook layout (`FJS-690`).
 *
 * Read with `Object.hasOwn`, because the table is an object literal: bare
 * indexing answers `Object.prototype.toString` for `toString` and
 * `Object.prototype` for `__proto__`, so the two names nobody declares were
 * the two that resolved to something.
 */
function customMethodFn(service: Service, method: string): CustomMethodFn | undefined {
  if (method === DECLARED_FIELDS) return service.declaredFields as CustomMethodFn | undefined
  const table = service._customMethods
  if (!table || !Object.hasOwn(table, method)) return undefined
  const fn = table[method]
  return typeof fn === 'function' ? fn : undefined
}

export async function callService(
  service:    Service,
  ctx:        ServiceContext,
  appHooks?:  HookMap,
  events?:    EventEmitter,
  telemetry?: EventEmitter
): Promise<void> {
  // ── the principal propagates from the CALLING CONTEXT ────────────────
  //
  // The request store already covers a whole pipeline run, so a nested call
  // that names no principal inherits the request's. That is right until a call
  // deliberately changes principal: service A running as alice calls B as bob,
  // and anything B calls would inherit ALICE — the request's — rather than the
  // context it is actually running inside.
  //
  // reenterAs() is the one owner of that rule, including the two cases that
  // are not re-entry at all: same principal opens nothing, and no store at all
  // means this call IS the entry point (a job, a script, a boot task).
  // `madeAt` is read before either: a nested call inherits the request's, so a
  // row a replayed write creates through another service is dated with it.
  ctx.madeAt ??= requestMeta()?.madeAt ?? new Date()
  const caller = currentCall()
  if (caller && caller !== ctx) ctx.parentTelemetryId ??= caller.telemetryId
  // enterCall is the SECOND scope and it wraps the whole of _callService —
  // pipeline, announcement, afterCommit drain, outbox handoff. Not merged into
  // runInServiceCall below: that one is read by litestone's write tap to
  // suppress a double announcement, and widening it to this span would stop a
  // write inside an afterCommit effect from announcing at all.
  //
  // The Idempotency-Key does NOT propagate: it names the request's own call, and
  // read here, outside takeKey, it is undefined for every call nested in that one.
  const meta = requestMeta()
  const key  = meta?.keyTaken ? undefined : meta?.idempotencyKey
  return takeKey(() => reenterAs(ctx.user, () =>
    enterCall(ctx, () => _callService(service, ctx, key, appHooks, events, telemetry))))
}

// ─── Unread directives ─────────────────────────────────────────────────────
//
// The twin of watchFilterReads. A hand-written find that never read
// `$.directives.orderBy` answered `?$orderBy=name` in its own order with a 200,
// so a sorted column header did nothing and said nothing (`FJS-2345`).
//
// Only the directives the CALLER sent are watched, taken before the pipeline
// runs: the paginate hook writes limit and offset onto every find, and a find
// that does not page was not asked to. As with filters, a hook's reads do not
// count, and a directive a hook removed before the body ran was that hook's.

function sentDirectives(ctx: ServiceContext): string[] {
  const d = ctx.directives as Record<string, unknown> | undefined
  if (!d || typeof d !== 'object') return []
  return Object.keys(d).filter(k => d[k] !== undefined)
}

const NARROWS_ROWS = ['search', 'onlyDeleted', 'onlyTemplates', 'onlyExpired', 'asOf']
const NARROWS_PAGE = ['limit', 'offset', 'after', 'recursive']
const BULK_WRITES: ReadonlySet<string> = new Set(['patch', 'remove', 'restore'])

/**
 * The directives a WRITE may not drop: those that name fewer rows than the
 * method would touch without them. `$select` or `$populate` left unread only
 * changes the answer, so the write stands and is answered (`FJS-D2615`). One id
 * is one row, so a page directive narrows a filtered write alone.
 */
function narrowingDirectives(ctx: ServiceContext): string[] {
  if (ctx.method === 'create') return []
  const names = ctx.id ? NARROWS_ROWS : [...NARROWS_ROWS, ...NARROWS_PAGE]
  const sent  = (ctx.directives ?? {}) as Record<string, unknown>
  return names.filter(k => sent[k] !== undefined && sent[k] !== null && sent[k] !== false && sent[k] !== '')
    // Every row a restore reaches is a deleted one.
    .filter(k => !(ctx.method === 'restore' && k === 'onlyDeleted'))
}

/**
 * A filtered bulk write is refused BEFORE its body runs, the derived one and a
 * hand-written one alike: `DELETE /posts?title=T&$limit=1` found unread after
 * the body returned is a 400 over rows already gone. `sent` is what the CALLER
 * asked for, so a limit `paginate()` wrote is not refused, and one a hook took
 * off was that hook's to apply.
 */
function refuseNarrowedBulk(ctx: ServiceContext, sent: string[]): void {
  if (ctx.id || !BULK_WRITES.has(ctx.method as string)) return
  const still = narrowingDirectives(ctx)
  const keys  = sent.filter(k => still.includes(k)).map(k => `$${k}`)
  if (!keys.length) return
  throw fieldError(
    keys.map(k => ({ parameter: k, message: `a bulk ${ctx.method} does not apply '${k}'` })),
    `A bulk ${ctx.method} does not apply ${keys.map(k => `'${k}'`).join(', ')}: it writes every row the filter matches. ` +
    `Narrow the filter, or read the rows first and ${ctx.method} each by id.`,
  )
}

function watchDirectiveReads(ctx: ServiceContext, sent: string[]): (() => void) | undefined {
  const target = ctx.directives as Record<string, unknown> | undefined
  if (!sent.length || !target || typeof target !== 'object') return undefined

  const pending = new Set(sent.filter(k => target[k] !== undefined))
  if (!pending.size) return undefined

  const read = (k: string | symbol) => { if (typeof k === 'string') pending.delete(k) }
  // Enumeration reads every key — parseListQuery and a spread into findMany both
  // apply all of it.
  ctx.directives = new Proxy(target, {
    get(t, k, r)                   { read(k); return Reflect.get(t, k, r) },
    has(t, k)                      { read(k); return Reflect.has(t, k) },
    getOwnPropertyDescriptor(t, k) { read(k); return Reflect.getOwnPropertyDescriptor(t, k) },
    deleteProperty(t, k)           { read(k); return Reflect.deleteProperty(t, k) },
    ownKeys(t)                     { pending.clear(); return Reflect.ownKeys(t) },
  }) as ServiceContext['directives']

  return () => {
    ctx.directives = target as ServiceContext['directives']
    if (!pending.size) return
    const keys  = [...pending].map(k => `$${k}`)
    const named = keys.map(k => `'${k}'`).join(', ')
    const verb  = `${ctx.service}.${ctx.method}`
    throw fieldError(
      keys.map(k => ({ parameter: k, message: `${verb} does not apply '${k}'` })),
      `${verb} does not apply ${named} — the caller sent ${keys.length > 1 ? 'them' : 'it'}, ` +
      `but the method never read ${keys.length > 1 ? 'them' : 'it'} off $.directives, so the answer ` +
      `would ignore ${keys.length > 1 ? 'them' : 'it'}. A hand-written ${ctx.method} reads each directive it honors.`,
    )
  }
}

// Refusals that answer before the pipeline runs and before anything is
// claimed: the method selection, the scope, a page past the max. Each is one
// rule of "this call cannot proceed", and a hook run for it would run its side
// effects for nothing.
function admitCall(service: Service, ctx: ServiceContext, method: string, isCustom: boolean): void {
  // ── The method selection ────────────────────────────────────────────────
  // Enforced HERE because callService is the one path every caller takes —
  // HTTP, WebSocket, a job, and `app.service('audit').create()` from inside
  // the process. Putting it in the transport would leave the internal caller
  // free to do what the wire is refused, which is the shape of most of the
  // "the guard was somewhere else" bugs in this repo (Invariant 4).
  //
  // 405, not 404: the service exists and the route is real, the verb is not
  // offered. A 404 would send someone looking for a mounting problem.
  //
  // BEFORE the hook pipeline, which means an anonymous caller gets 405 rather
  // than the 401 an authenticate hook would have raised. That is deliberate on
  // two counts. The policy is structural, not authorization — it says "nobody
  // may, ever", so there is nothing an identity could change, and it is already
  // public in /manifest and the OpenAPI spec. And running `before` hooks for a
  // call that cannot proceed means running their side effects: a rate-limit
  // counter incremented, a row touched, for a verb the service does not have.
  // It matches the method-existence NotFound directly below, which has always
  // answered ahead of the pipeline for the same reason.
  const transport = (ctx.transport ?? 'internal') as Transport
  if (!isMethodAllowed(service, method as string, transport)) {
    const over = service._methodTransports?.[method as string]
    throw new MethodNotAllowed(over && isMethodAllowed(service, method as string)
      ? `Service '${service.name}' offers '${method}' over ${over.join(', ')} only, and this call came over ${transport}`
      : `Service '${service.name}' does not offer '${method}' ` +
        `(allowed: ${allowedMethodNames(service, transport).join(', ') || 'none'})`,
      undefined, undefined, httpVerbsOf(service, ctx.id != null),
    )
  }

  // For custom methods, check the service has it registered
  if (isCustom && !customMethodFn(service, method as string)) {
    throw new NotFound(`Method '${method}' not found on service '${service.name}'`)
  }

  // ── Scopes ───────────────────────────────────────────────────────────
  // Before the pipeline, as the method selection is: what a credential may ask
  // for is settled by the credential, and a hook run for a call that cannot
  // proceed still runs its side effects. An internal call is the app's own
  // code acting inside a call already admitted, so the scope was graded at
  // the edge it came through.
  if (ctx.transport && ctx.transport !== 'internal') {
    const refused = scopeRefusal(service, method as string, ctx.user)
    if (refused) throw new Forbidden(refused)
  }

  // ── A page past the max ─────────────────────────────────────────────
  // A `$limit` over `paginate.max` was clamped with a 200, so a caller that
  // asked for a day's 260 rows read 100 and a correct-looking day
  // (`FJS-1972`). Refused for a caller that STATED it over a wire; an internal
  // call still clamps (`clampPagination`), since its limit is code rather than a
  // request. `paginate()`'s own max is a hook's and stays a clamp.
  const stated = ctx.directives?.limit
  if (method === 'find' && service.model !== null && ctx.transport && ctx.transport !== 'internal'
      && stated != null) {
    const { max } = pageBounds(service.paginate, ctx.app?.config?.paginate)
    if (Number(stated) > max)
      throw Object.assign(fieldError(
        [{ parameter: '$limit', message: `is above the maximum page of ${max}` }],
        `$limit ${Number(stated)} is above this service's maximum page of ${max}. ` +
        `Ask for ${max} or fewer and follow $offset (or hasMore) for the rest.`,
      ), { extra: { value: Number(stated), max } })
  }
}

function emitCallStart(t: EventEmitter, service: Service, ctx: ServiceContext): void {
  ctx.telemetryId = crypto.randomUUID()
  t.emit('junction.call.start', {
    telemetryId: ctx.telemetryId,
    ...(ctx.parentTelemetryId ? { parentTelemetryId: ctx.parentTelemetryId } : {}),
    service:     service.name,
    method:      ctx.method as string,
    transport:   ctx.transport ?? 'internal',
    userId:      ctx.user?.id ?? null,
    ...(isDelegated(ctx.user) ? { delegateId: String(delegateOf(ctx.user)!.id) } : {}),
    id:          ctx.id,
  } satisfies CallStartEvent)
}

// Fired after every call, success or error, so a thrown pipeline still emits.
function emitCallEnd(
  t: EventEmitter, service: Service, ctx: ServiceContext, start: number, pipelineError: unknown
): void {
  // `ctx.error` alone is not what failed. hooks.ts sets it inside runCore, so
  // it covers a before hook, the method and an after hook — and an AROUND hook
  // wraps all three, which means its throw never reaches that assignment.
  // gateAuth is an around hook, so every auth refusal an app makes was emitted
  // as `status: 'ok'`: the console whose whole job is what happened to this
  // call agreed with the app that nothing had gone wrong, and a 401 was
  // indistinguishable from a 200 in the feed.
  const failed = ctx.error ?? (pipelineError ? toFrameworkError(pipelineError, ctx.app) : null)
  const event: TelemetryEvent = {
    telemetryId: ctx.telemetryId,
    service:     service.name,
    method:      ctx.method as string,
    transport:   ctx.transport ?? 'internal',
    userId:      ctx.user?.id ?? null,
    id:          ctx.id,
    durationMs:  Date.now() - start,
    status:      failed ? 'error' : 'ok',
    ...(failed ? {
      error: {
        name:    failed.name,
        message: failed.message,
        status:  failed.status,
      }
    } : {}),
  }
  t.emit('junction.call.end', event)
}

// What the method returned, as the call's result.
function settleResult(ctx: ServiceContext, service: Service, raw: unknown): void {
  // - null/undefined     → null (transport returns 204)
  // - already an envelope → as-is (cache hit, hook-set result)
  // - anything else       → wrap
  //
  // The passthrough test was `'object' in raw`, which is true of any record
  // with a column called `object` — such a row was mistaken for an envelope
  // and its (nonexistent) .data served instead. isServiceResult() checks
  // the `kind` discriminant.
  if (raw === null || raw === undefined) {
    // A find promises a list, and nothing is not an empty list. Left to
    // fall through it answered 204, which reaches the browser as an empty
    // body — indistinguishable from a page with no rows, and the screen
    // then renders nothing while the service is the thing at fault.
    if (ctx.method === 'find') wrapResult(raw, service.name, 'find')
    ctx.result = null
  } else if (isServiceResult(raw)) {
    ctx.result = raw
  } else {
    // `object` names the SERVICE, so a client can key a cache or a type off
    // it without first working out which kind it is holding. The METHOD is
    // what decides list vs single — see wrapResult.
    ctx.result = wrapResult(raw, service.name, ctx.method)
  }
}

// A write of many that wrote no row is a refusal carrying the rows, on every
// service (`FJS-D2535`): answered 2xx with `data: []`, a caller reading the
// status alone was told it worked.
function nothingWritten(ctx: ServiceContext, service: Service): Unprocessable | null {
  const result = ctx.result as ServiceResult | null
  if (!result || result.kind !== 'list' || !result.errors.length || (result.data as unknown[]).length) return null
  return new Unprocessable(
    `${service.name}.${String(ctx.method)}: none of the ${result.errors.length} row(s) could be written.`,
    { errors: result.errors })
}

/*
 * A declared stream's frames, each through the protect hooks and out to the
 * wire that asked for them; the last is the call's answer. With no wire
 * listening the frames are only drained, which is the buffering a transport
 * that cannot stream gets (FJS-D853). The transport puts its sender in the
 * call's slots, so the context carries no connection.
 */
async function drainFrames(ctx: ServiceContext, service: Service, raw: unknown, after: Hook[]): Promise<unknown> {
  const method = ctx.method as string
  if (!raw || typeof (raw as Record<symbol, unknown>)[Symbol.asyncIterator] !== 'function') {
    throw new ResultShapeError(service.name, method, raw,
      `declares stream: true and answered ${describeStream(raw) ?? describeShape(raw)}, not an async ` +
      `iterable. A streaming method is an async generator: yield each frame, and the last is the answer.`)
  }
  const send = callSlots(ctx).frames
  const protects = after.filter(isFrameHook)
  let last: unknown = null
  for await (const frame of raw as AsyncIterable<unknown>) {
    last = frame
    if (send) {
      const each = Object.create(ctx) as ServiceContext
      each.type   = 'after'
      each.result = frame === null || frame === undefined ? null : wrapResult(frame, service.name, method)
      for (const hook of protects) await hook(each)
      // false is the wire saying its caller left; breaking calls the generator's
      // return(), so the method stops instead of running to the end for nobody.
      if (await send(each.result as ServiceResult | null) === false) break
    }
    if (ctx.signal?.aborted) break
  }
  return last
}

async function _callService(
  service:    Service,
  ctx:        ServiceContext,
  key:        string | undefined,
  appHooks?:  HookMap,
  events?:    EventEmitter,
  telemetry?: EventEmitter
): Promise<void> {

  const start  = Date.now()
  const method = ctx.method
  const isCustom = !CRUD_METHOD_SET.has(method as string)
  const isRead   = isReadMethod(service, method as string)
  if (isCustom && isRead && ctx.locals) ctx.locals.readCall = true
  // Assigned either way: `locals` is a caller's to state on an in-process call,
  // and the method's own declaration is the only thing that may say this.
  if (ctx.locals) ctx.locals.platformCall = !!service._platformMethods?.includes(method as string)

  admitCall(service, ctx, method as string, isCustom)

  // ── Idempotency-Key ──────────────────────────────────────────────────
  // Claimed HERE for the same reason the method selection is: callService is the
  // one path every caller takes, and a guarantee that holds over HTTP but not
  // over a socket is not a guarantee. A replay answers the FIRST call's result
  // without running the pipeline, so nothing after this line happens twice —
  // no hook, no write, no announcement.
  //
  // Nothing is claimed unless the request carried a key, so an app that never
  // sends one is on exactly the path it was on before.
  // A read keeps no answer: the one a declared read gives back is what the
  // method was declared a read to keep out of every store (`FJS-D505`).
  //
  // The claim itself waits for the app's data hook, which is what settles the
  // tenant, and the tenant is part of WHO the key belongs to. No other hook has
  // run by then, so a replay still repeats no effect.
  const claimKey = isRead ? undefined : key
  let idem: IdempotencyClaim | null = null
  const claimHook: AroundHook = async (_ctx, next) => {
    idem = claimIdempotency(
      ctx, claimKey,
      (ctx.app as { config?: { idempotency?: import('./idempotency.ts').IdempotencyConfig } } | undefined)
        ?.config?.idempotency
    )
    if (idem?.replay) { ctx.result = idem.result as ServiceContext['result']; return }
    await next()
  }

  // Skipped entirely (no UUID, no allocations) when nothing subscribes.
  const t = telemetryEnabled(telemetry) ? telemetry : undefined
  if (t) emitCallStart(t, service, ctx)

  // Before the pipeline, not inside it: a reserved key must be off ctx.query by
  // the time ANY hook reads it — the app's own leading hook as much as the
  // derived autoFilter behind it — and a custom method runs neither.
  liftReservedQuery(ctx, service.name, service.reservedQuery)

  // One owner, memoized on the app hooks it was HANDED — so a call always runs
  // the hooks its caller passed, which the old compiled-cache rung could not
  // promise.
  const pipelineSource = service.pipelines(appHooks)

  // Hook-less custom methods fall back to the '*' pipeline (app/service
  // 'all' hooks only) — never to an empty one, which would silently skip
  // Litestone scoping and every other app-level hook.
  const declaredPipeline = pipelineSource[method as string]
    ?? pipelineSource['*']
    ?? { around: [], before: [], validated: [], after: [], error: [] }
  const resolvedPipeline = claimKey
    ? { ...declaredPipeline, around: afterDataHook(declaredPipeline.around, claimHook) }
    : declaredPipeline

  const methodFn = (isCustom
    ? customMethodFn(service, method as string)
    : service[method as ServiceMethod]) as (ctx: ServiceContext) => Promise<unknown>

  // Every context the three builders make arrives with one. A hand-built
  // context — a test, an app calling a service method with a literal — does
  // not, and a hook that queues an effect must not be the thing that throws.
  if (typeof ctx.afterCommit !== 'function') withCallEffects(ctx)

  // Every method that is not a read, by the line the announcement draws:
  // `restore` and a custom method write as `patch` does.
  const bustCache = !isRead && service._bustCache ? () => service._bustCache!(ctx) : undefined

  let pipelineError: unknown  = null
  let methodSucceeded         = false
  let methodRan               = false
  let openScope: CommitScope | undefined = undefined
  const coverage: CallCoverage = { name: service.name, ids: null, deferred: [] }
  // Before the pipeline, so a directive a hook writes is not the caller's.
  const sent = isCustom ? [] : isRead ? sentDirectives(ctx) : narrowingDirectives(ctx)
  // A write's rows are there by the time its body returns, so one by id that left
  // a narrowing directive unread is refused last, once the after hooks have shaped the answer: the call then
  // fails as one whose later hook threw (`FJS-688`), marked `committed: true`, and a
  // transaction still takes the write back.
  let unread: { error: unknown; result?: unknown } | undefined
  const running = isRead || !sent.length || isDerivedHook(methodFn) ? resolvedPipeline : {
    ...resolvedPipeline,
    after: [...resolvedPipeline.after, function refuseUnreadDirective() {
      if (!unread) return
      unread.result = ctx.result
      throw unread.error
    } as Hook],
  }

  try {
    // Marked for the whole pipeline, hooks included: a write from an `after`
    // hook belongs to this call and is covered by the announcement below.
    // Anything the Litestone tap sees OUTSIDE this scope is a write no service
    // announced, which is what it exists to catch.
    await runInServiceCall(coverage, () => runPipeline(ctx, running, async () => {
      if (!isRead) refuseNarrowedBulk(ctx, sent)
      // The body must read every filter autoFilter admitted — see
      // watchFilterReads. Around the method alone, so a hook's reads do not count.
      // Not around the base find and get: their parseListQuery reads everything, and
      // the two Proxies cost ~9 µs a find for a check that cannot fire (FJS-3754).
      const watched = !isCustom && !isDerivedHook(methodFn)
      const settleFilterReads    = watched ? watchFilterReads(ctx) : undefined
      const settleDirectiveReads = watched ? watchDirectiveReads(ctx, sent) : undefined
      methodRan = true
      // Rows written under a transaction are visible to other callers at its
      // commit, so the cache is cleared there too: a read in between stored the old ones.
      if (bustCache) commitScope()?.busts.push(bustCache)
      const answered = await methodFn(ctx)
      const raw = isStreamMethod(service, method as string)
        ? await drainFrames(ctx, service, answered, resolvedPipeline.after)
        : answered
      settleFilterReads?.()
      if (isRead) settleDirectiveReads?.()
      else try { settleDirectiveReads?.() } catch (error) { unread = { error } }   // held: refuseUnreadDirective throws it
      // The method returned, so any write it made is real. Recorded here rather
      // than inferred from `pipelineError` below, because with no transaction
      // open a LATER hook throwing does not undo it (`FJS-688`).
      methodSucceeded = true
      // Captured HERE and not at the announcement point below, which runs after
      // the pipeline has returned — by which time the transaction hook's ALS
      // scope has closed and every call would read `undefined`. That is not a
      // detail: it made a rolled-back write announce, because the deferral
      // looked unnecessary.
      openScope = commitScope()
      settleResult(ctx, service, raw)
      // No row is there, so this throw is not one after a write that stands.
      const none = nothingWritten(ctx, service)
      if (none) { methodSucceeded = false; throw none }
    }, t))   // gated: undefined when no telemetry subscribers → per-hook fast path
    // Only the METHOD's answer went through wrapResult. A hook that assigned a
    // Response would leave over HTTP as itself, past every after hook that
    // protects a result, and over a socket as `{}`.
    refuseStream(ctx.result, service.name, method as string, 'was answered by a hook with')
  } catch (err) {
    pipelineError = err
  } finally {
    // Run per-request cleanup callbacks (e.g. litestone $tapQuery stop)
    const held = callSlots(ctx)
    if (held.cleanups.length) {
      const cleanups = held.cleanups
      held.cleanups = []
      for (const fn of cleanups) { try { fn() } catch {} }
    }
  }

  // Not only an after hook: a later one throwing skips the rest of the stage, and
  // with no transaction the row it wrote is committed anyway (`FJS-688`).
  if (methodRan || !pipelineError) bustCache?.()

  if (t) emitCallEnd(t, service, ctx, start, pipelineError)

  // Assigned inside the pipeline, where tsc cannot see it, as `openScope` is.
  const claim = idem as IdempotencyClaim | null
  // The first call already announced this result and ran its effects.
  if (claim?.replay && !pipelineError) return

  // ── Real-time: ONE origin ─────────────────────────────────────────
  // Every mutation announcement is decided here, once, and fans out to both
  // consumers: the in-process bus (server-side reactions) and the channel
  // manager (browsers).
  //
  // They used to be independent. callService emitted 'posts:created' on
  // app.events while a separately-wired announce() after-hook put
  // 'posts created' on the wire, which meant:
  //   • two places derived the event name, and they disagreed (fixed earlier)
  //   • ctx.dispatch = false suppressed the socket but not the bus
  //   • an app that forgot the hook had a silent half of its real-time layer
  //
  // Fires when the call succeeded and the method is a write. Reads never
  // announce — which is why this is per-method and not an `all` hook.
  // A CRUD write announces under its past-tense name; a CUSTOM method announces
  // under its own (`orders pay`), because it is a write too — `db.order
  // .transition(id,'pay')` changes the row exactly as a patch does. Until
  // 2026-08-06 only the map counted, so a custom method changed a row and told
  // nobody: the browser client had listened for those events since it was
  // written (client/index.ts), and the server had never sent one. Apps hid it by
  // re-issuing find() after every call.
  //
  // Reads never announce, and a read is known by name or by declaration rather
  // than by shape: a custom method that only reads (search, stats, export) is
  // indistinguishable from one that writes at this layer, so it says so with
  // `read: true` in `methods:` (`FJS-D505`).
  const eventName = AUTO_EVENT_MAP[method as string]
    ?? (isCustom && !isRead ? (method as string) : undefined)

  // ── When is a write DONE, and who says so ─────────────────────────────
  //
  // Two different answers, and this used to use neither. With a transaction
  // open the rows are durable when the OUTERMOST one commits, which is not
  // here; without one they are durable the moment the method returned, so a
  // later `after` hook throwing does not take them back — the row was
  // committed, the caller was told 500, and nothing announced (`FJS-688`).
  //
  // `ctx.error` is an app deliberately failing the call and stays fatal to the
  // announcement in both readings: a hook that sets it is saying the call did
  // not happen, whatever the database did.
  // `methodSucceeded` decides WHETHER — a hook that answered before the method
  // ran wrote nothing. The scope decides WHEN: with one open the work is handed
  // over and the commit drains it, so a rollback discards it and there is no
  // second condition to keep in step.
  //
  // `ctx.error` is deliberately NOT consulted. `runPipeline` sets it on every
  // throw, so it cannot tell an app failing the call apart from a later hook
  // blowing up — and without a transaction the row is committed either way, so
  // suppressing the announcement leaves the database, the caller and every open
  // tab holding three different beliefs about one write (`FJS-688`).
  // The OWNER drains its own scope the moment its transaction commits, which is
  // before this line — so it announces here as an untransacted call would, and
  // only the calls nested inside it hand their work over.
  const owned    = _commitScopeOwners.has(ctx)
  // The cast is TypeScript's control-flow analysis, not a claim: `openScope` is
  // assigned only inside the callback `runPipeline` is handed, which tsc cannot
  // prove ever runs, so it narrows the reference back to its `undefined`
  // initializer and every use below collapses to `never`.
  // A call the transaction did not wait for can settle after the commit drained
  // the scope it captured: nobody drains it again, so it announces here.
  const captured = openScope as CommitScope | undefined
  const opened   = owned || captured?.closed === 'committed' ? undefined : captured
  const durable  = methodSucceeded && !_rolledBack.has(ctx)
  const announce = durable && eventName
  // The transaction itself is asked first: it alone knows of a savepoint that
  // rolls back inside a commit that lands, and of a `$.db.$transaction` the app
  // opened, which opens no commit scope.
  const claimed: Array<[string, 'row' | 'reread' | undefined]> = []
  const held = announce || bustCache || callSlots(ctx).afterCommit.length
    ? heldCommitScope(ctx, drainCommitScope, () => {
        const ids = opened?.announced.get(service.name)
        for (const [id, was] of claimed) { if (was) ids?.set(id, was); else ids?.delete(id) }
      })
    : undefined
  if (held && bustCache) held.busts.push(bustCache)
  const scope = held ?? opened

  // The model the announced row belongs to: the one the method declared it
  // answers, else the service's own (`FJS-D914`). The completeness check, the
  // re-read and the per-recipient grade all read this one answer.
  const answered = service._answers?.[method as string]
  const announcedAccessor = answered ?? serviceAccessor(service)
  const announcedIdField  = answered
    ? answeredKey(ctx, answered)
    : service.idField ?? 'id'

  const doAnnounce = async () => {
    const past = eventName as string

    // ctx.dispatch is the ONE suppression/override switch, honored by both
    // consumers: `false` announces nothing, any other value replaces the
    // payload (redaction, shaping). Previously only the socket obeyed it, so
    // a hook that suppressed a broadcast still leaked the record to every
    // server-side subscriber — including the webhook fan-out.
    if (ctx.dispatch !== false) {
      let payload = ctx.dispatch !== undefined ? ctx.dispatch : resultData(ctx.result)

      // An announcement is about a ROW, so it carries one — see
      // announcementPayload. A method free to answer a partial row is not free
      // to broadcast one: the subscriber has nowhere to put it and says nothing
      // about that. Skipped when the app stated the payload itself; ctx.dispatch
      // is a declaration of what to send, and second-guessing it would make the
      // switch mean two things.
      // A bulk write answers a LIST, and a list is not a row with every column
      // missing: each element is graded on its own (`FJS-2157`).
      if (ctx.dispatch === undefined && announcedAccessor !== null) {
        const accessor = announcedAccessor
        const gradeOne = (p: unknown) => announcementPayload(ctx, p, accessor, announcedIdField, answered !== undefined)
        payload = Array.isArray(payload)
          ? await Promise.all(payload.map(gradeOne))
          : await gradeOne(payload)
      }

      // null means announce nothing — and it has to skip the fan-out WITHOUT
      // leaving callService, or the pipeline error below is never re-thrown.
      if (payload !== null) {
        // A bulk write announces once PER RECORD, as Feathers does. One event
        // carrying an array would reach a client store as a single malformed
        // upsert — the browser's created/patched/removed handlers each take one
        // record. Bulk create only started working recently, so this path is
        // newly reachable.
        const rows = Array.isArray(payload) ? payload : [payload]

        for (const row of rows) {
          events?.emit(`${service.name}:${past}`, row)
          await announceToChannels(service, ctx, `${service.name} ${past}`, row, answered)
        }
      }
    }
  }

  // The rows this call's announcement covers, and so the only writes under its
  // name the tap may stay quiet about. A call that announces nothing covers
  // nothing: a method that wrote and then threw left durable rows no payload
  // carries.
  // A row of another model covers nothing here: its id is that model's, and
  // would silence this service's own row of the same number.
  const covered = announce && !answered ? announcedIds(ctx, announcedIdField) : new Map() as CoveredIds
  try {
    if (announce) {
      if (scope) {
        // The ids go in before the drain, not at it: litestone buffers a
        // transaction's write events to the commit, so the tap sees them with
        // the OUTERMOST call's span in force and this call's own coverage is
        // not the one it reads. `announced` is what it asks instead.
        const names = (opened ?? scope).announced
        const ids: CoveredIds = names.get(service.name) ?? new Map()
        names.set(service.name, ids)
        for (const [id, how] of covered) {
          const was = ids.get(id)
          if (was === 'row' || was === how) continue
          ids.set(id, how)
          claimed.push([id, was])
        }
        scope.announcements.push(bindToCall(ctx, doAnnounce))
      } else {
        await doAnnounce()
      }
    }
  } finally {
    settleCoverage(coverage, covered)
  }

  // ── after commit ──────────────────────────────────────────────────
  //
  // The phase an `after` hook is not. `after` runs in sequence with the other
  // after hooks, so an email sent from one goes out and a later hook throwing
  // still fails the call — and under `transactional:` rolls the write back with
  // the email already gone (`FJS-089`). What is queued here runs once, here,
  // and only on the success path.
  //
  // AFTER the transaction, without knowing one existed: `transactional:` is an
  // `around` hook, so `runPipeline` has already returned by the time this line
  // is reached — the commit happened when `$transaction` resolved. Without one,
  // the same condition means the pipeline finished, which is the guarantee
  // being offered and the same one the announcement above uses.
  //
  // Before `idem.settle` for the reason the announcement is: a replay must not
  // be told the call is finished while its effects are still running.
  // `pipelineError`, not `durable`: an effect follows the CALL's verdict, which
  // is `FJS-089`'s ruling and is the opposite of the announcement's. A client
  // told the call failed must not also get the email — where a SUBSCRIBER must
  // still be told the row moved, because it did. Two different questions about
  // one throw, and they take different answers.
  const slots = callSlots(ctx)
  if (!ctx.error && !pipelineError && slots.afterCommit.length) {
    const queued = slots.afterCommit
    slots.afterCommit = []
    // Under a transaction these belong to the commit, not to this call. Handed
    // over rather than run: a nested call's effect used to fire while the outer
    // transaction was still open, and on the rollback path it fired for a row
    // that no longer exists — an email sent about a cancelled order
    // (`FJS-682`). The scope discards them if the transaction rolls back.
    if (scope) { scope.effects.push(...queued.map(fn => bindToCall(ctx, fn))) }
    else for (const fn of queued) {
      try {
        await runAfterCommitEffect(`${service.name}.${method as string}`, fn)
      } catch (err) {
        // Observer tier (FJS-D06): the write is committed and the announcement
        // is out, so this cannot be reported as the call failing — a 500 here
        // would tell the client a write failed that did not. Loud, though: a
        // swallowed effect with no signal is the defect this phase exists to
        // stop, wearing different clothes.
        const e = err as Error
        console.error(
          `[Junction] afterCommit callback threw in '${service.name}.${method as string}': ${e?.message}. ` +
          `The call succeeded and was announced; this effect did not run.`
        )
        t?.emit('junction.aftercommit.error', {
          telemetryId: ctx.telemetryId,
          service:     service.name,
          method:      method as string,
          error:       { name: e?.name, message: e?.message },
        })
      }
    }
  }

  // ── outbox handoff ────────────────────────────────────────────────
  //
  // The rows are committed, so the relay's own timer would find them; this
  // only buys the latency between committing an effect and queueing it.
  // Deliberately NOT awaited — the caller is waiting on a response, the work
  // is already durable, and the sweep is the backstop that makes that safe.
  if (!ctx.error && !pipelineError && slots.outbox.length) {
    slots.outbox = []
    // Named DATABASE, not a walk. The row was written through this call's own
    // client, so under `strategy database` the kick is one query against one
    // tenant — where an unnamed pass resolves the whole registry to find the
    // file it already had in hand (`FJS-778`).
    void ((ctx.app && 'outbox' in ctx.app ? ctx.app.outbox : undefined) as OutboxRelay | undefined)?.deliver({
      db:     callDb(ctx),
      tenant: ctx.locals?.tenantId ?? null,
    }).catch((err: unknown) => {
      // A failed pass is not a failed call: the row is committed and owed, and
      // the next sweep will try again. Loud, because a relay that cannot reach
      // its queue at all is silent otherwise.
      ctx.app?.logger?.error?.('[Junction] outbox delivery kick failed', {
        service: service.name,
        method:  method as string,
        error:   (err as Error)?.message,
      })
    })
  }

  // Settle the key AFTER the announcement, so a replay cannot arrive between
  // the write and the broadcast and be told the call is finished while the
  // open tabs have not heard about it. A failed call releases the key.
  // One refused for an unread directive over a write that stands keeps it: the
  // same key sent again is answered with that row and does not write a second.
  const refused = unread as { error: unknown; result?: unknown } | undefined
  if (refused?.result !== undefined && durable && !scope) claim?.settle(true, refused.result)
  else claim?.settle(!ctx.error && !pipelineError, ctx.result)

  // Re-throw any pipeline error AFTER telemetry / cleanups have run.
  //
  // A throw AFTER the method, with no transaction to take the write back, is
  // the one failure whose row is still there — so the error says so. A client's
  // natural answer to a 500 is to retry, and retrying a create that succeeded
  // writes a second row; `committed: true` is what lets it re-read instead
  // (`FJS-688`). Only where it is TRUE: a hook that failed the call before the
  // method ran wrote nothing, and a transaction rolled its write back.
  if (pipelineError) {
    if (durable && !scope && pipelineError && typeof pipelineError === 'object') {
      const e = pipelineError as { data?: Record<string, unknown> }
      e.data = { ...(e.data ?? {}), committed: true }
    }
    throw pipelineError
  }
}

// ─── Base service — Litestone adapter ─────────────────────────────────────
// One per model. Litestone's db client is the actual implementation.

export interface BaseServiceOptions {
  /**
   * Litestone accessor — `'user'` for `model User`.
   *
   * OPTIONAL. Omitted, it resolves at call time from the service name, which
   * the autoloader derives from the filename. A plural spelling resolves too,
   * so all three of these reach `model Post`:
   *
   *   createService({})                  // via 'posts' (the filename)
   *   createService({ model: 'posts' })  // plural
   *   createService({ model: 'post' })   // the accessor itself
   *
   * The literal spelling is always tried first, so an `@@external` model
   * mirroring a genuinely-plural foreign table still resolves to itself.
   *
   * `null` says the service is over NO model, and its name is never resolved
   * to one. Without it a service whose name happens to reach a model — auth's
   * `sessions` and `model Session`, its `account` and an app's `model Account`
   * — is graded by that model's `@@gate`, and a `gate:` declared on its CRUD
   * verbs is refused as a second number beside it (`FJS-D408`, `FJS-1795`).
   */
  model?:    string | null

  /**
   * Service name. Optional — the autoloader derives it from the filename
   * ('leads.service.ts' → 'leads'), so it's only needed for services
   * registered by hand.
   */
  name?:     string

  /**
   * Per-method levels, already read off a `methods:` list.
   *
   * `buildService` reads them off `methods:` and hands over the levels, since
   * the base owns no custom function and would refuse every name it was given.
   */
  methodGates?: Record<string, number>
  /** Per-method required claims, read off a `methods:` list the same way. */
  methodClaims?: Record<string, string[]>
  /**
   * The methods whose declared `input:` stands in for the model-derived
   * validator, read off `methods:` by `buildService`. The base omits
   * `autoValidate` from each, since it would refuse a key the input names and
   * the model does not before the declaration ran.
   */
  inputMethods?: readonly string[]

  /**
   * The CRUD verbs the service wrote itself. A create among them that is
   * refused for a missing column tells the author how to step the model check
   * aside, since the handler that would compute the column never ran.
   */
  ownMethods?: readonly string[]

  /**
   * Hook pipeline. Merged with the derived layer and carried onto the returned
   * object; dropping it runs a service declaring `authenticate` with no hooks.
   */
  hooks?:    HookMap
  /**
   * Getter returning the db client. OPTIONAL — when omitted, the base
   * resolves the client at call time, in order:
   *   1. $.db           — request-scoped client (withLitestoneDb)
   *   2. ctx.app.db     — the app's database
   * so the minimal service file is just createService({ model: 'posts' }).
   */
  db?:       () => unknown
  /** Omitted, the app's `config.paginate`, else `{ default: 20, max: 100 }`. */
  paginate?: PageBounds
  // Must be explicitly true to allow DELETE/PATCH without an id.
  // Protects against accidental whole-table wipes from a missing id param.
  allowBulk?: boolean

  /**
   * How many rows one filtered bulk patch/remove may touch. Default 1000.
   *
   * Those run one statement per row so that `@@transitions` and `@version` are
   * enforced and each row gets its own outcome — which means an unbounded
   * filter is an unbounded number of statements under the write lock.
   */
  bulkMax?: number

  /**
   * Primary key field. Default 'id'.
   */
  idField?:  string

  /**
   * Soft-delete column override.
   *
   * Not usually needed: a Litestone model declaring `@@softDelete` is handled
   * by the runtime, which filters deleted rows and makes remove() stamp rather
   * than delete. This is the escape hatch for models whose schema does not
   * declare it.
   */
  softDelete?: string

  /**
   * Response caching. `true` for defaults, or `{ ttl, keyBy }`.
   *
   * A Junction concept, not a database one — the cache lives on the app and is
   * destroyed with it.
   */
  cache?:    CacheDeclaration

  /**
   * Explicit validation schema, in Litestone JSON-schema form.
   *
   * Rarely needed. When the database client carries its own `$schema` — every
   * Litestone client does — validation is derived from it automatically, so
   * this is only for a service whose accepted input should differ from its
   * table definition.
   *
   * Supplying it REPLACES the derived validator rather than stacking with it:
   * two validators on one payload produces a confusing 400 from whichever
   * happens to run first.
   */
  schema?:   import('./litestone.ts').LitestoneJsonSchema
}

/**
 * What a key neither factory declares may hold — a custom method, or an option
 * a plugin reads.
 *
 * Spelled as a union rather than `unknown` for one reason. Under `unknown`
 * nothing contextually types a custom method's parameter, so the documented
 * shape
 *
 *   createService({ name: 'servers', async reboot(ctx) { … } })
 *
 * gives `ctx` an implicit `any` — a hard error in any app with `noImplicitAny`
 * on, and a silently untyped `ctx` in every app without it. A union carrying
 * exactly ONE function type contextually types the function-valued keys and
 * still accepts every option value, which `unknown` and `| unknown` both
 * cannot: a union with `unknown` in it collapses back to `unknown`.
 */
export type ServiceDefinitionValue =
  | ((ctx: ServiceContext) => Promise<unknown>)
  | string | number | boolean | bigint | symbol | object | null | undefined

// ─── Reserved keys — the single source of truth ───────────────────────────
// A service is "options + methods" in one object, so every consumer needs the
// same answer to "is this key configuration or a callable method?". These sets
// used to be copy-pasted in five places (both factories here, createLitestoneService,
// the manifest plugin, the openapi plugin) and had already drifted — the plugin
// copies were missing `update`/`_update`, so every service reported `update` as
// a custom method. Import these instead of writing a sixth list.

/** Option keys consumed by the service factories — never custom methods. */
export const SERVICE_OPTION_KEYS: ReadonlySet<string> = new Set([
  'name', 'model', 'db', 'paginate', 'allowBulk', 'bulkMax',
  'idField', 'softDelete', 'cache', 'schema', 'hooks',
  // `channel` accepts a function, so without this a service declaring
  // `channel: (rows, ctx) => …` would have had it copied on as a callable
  // custom method and routed over HTTP as one.
  'channel',
  'methods',
  'scope',
  'transactional',
  'reservedQuery',
])

/** Keys present on a *built* Service — CRUD, bypass twins, and internals. */
export const SERVICE_RUNTIME_KEYS: ReadonlySet<string> = new Set([
  'find', 'get', 'aggregate', 'create', 'update', 'patch', 'remove', 'restore',
  'declaredFields',
  '_find', '_get', '_create', '_update', '_patch', '_remove', '_restore',
  '_hookMap', '_meta', '_schemas', '_methods', '_unserved', '_customMethods', '_transactional', '_bustCache',
  'pipelines', 'describe',
])

// ─── Custom methods: the one parse step ───────────────────────────────────
//
// A custom method used to be recognized by EXCLUSION — a function whose key is in
// neither reserved set — and six consumers re-applied that rule: dispatch twice,
// the method selection, the manifest, the OpenAPI spec and /metrics. Six copies of
// one question, none of them able to answer it any better than the deny-lists
// happened to be that day, and the deny-lists had already drifted across five
// copies once.
//
// It is answered once now, at construction, and everything downstream reads the
// resulting table. The exclusion rule survives as this function's fallback, so
// nothing written today changes shape — but `methods:` DECLARES, and a
// declaration beats a guess:
//
//   methods: ['find', 'get', 'reboot']   → 'reboot' is a custom method, stated
//   (no methods:)                        → scan, exactly as before
//
// A name in SERVICE_OPTION_KEYS is REFUSED here, and the claim that declaring
// one made it work was measured false. `methods: ['cache']` beside `async
// cache(ctx)` put the name in `_customMethods` and in `describe().methods`, so
// it was routed over HTTP and advertised by the manifest — while
// `app.service('posts').cache` stayed undefined, `describe().cache` answered
// FALSE, and `if (def.cache)` read the FUNCTION as a truthy cache declaration
// and installed `checkCache` on find and get. A row added between two `find()`
// calls was then invisible to the second, from a service reporting that it does
// not cache. One name, three answers, none of them the author's.

export type CustomMethodFn  = (ctx: ServiceContext) => Promise<unknown> | unknown
export type CustomMethodMap = Record<string, CustomMethodFn>

/**
 * The custom methods a definition declares, resolved to functions.
 *
 * `declared` is the `methods:` list when there is one. Names in it that are not
 * CRUD are custom methods and are resolved off the source.
 *
 * **A name that cannot work is REPORTED, never dropped and never thrown here.**
 * `report` receives a KEY and one sentence. The key is what the finding is
 * ABOUT — this service and that name — because two graders read the one
 * `methods:` list and a name refused here is then also missing from the table
 * `resolveMethodSelection` grades against, so the author saw their one typo
 * described twice in two vocabularies. First finding per key wins, and this
 * one runs first because it has the more specific reading. `start()`'s
 * `check-authoring` phase refuses with all of them together — an app has a config, N service
 * files and a hook table, so throwing on the first makes fixing them serial,
 * one boot per typo (`FJS-D199`). A reported name is left OUT of the map: it is
 * a 405 either way, and shipping it would be the wrong half of the answer.
 */
export function collectCustomMethods(
  source:      object,
  serviceName: string,
  declared?:   MethodSelection,
  report?:     (key: string, finding: string) => void,
): CustomMethodMap {
  const src = source as Record<string, unknown>
  const out: CustomMethodMap = {}

  if (Array.isArray(declared)) {
    for (const entry of declared) {
      const name = methodEntryName(entry, serviceName)
      if (CRUD_METHOD_SET.has(name)) continue
      // Own keys. `src['toString']` answers an inherited function, so six names
      // — toString, valueOf, constructor, hasOwnProperty, isPrototypeOf,
      // propertyIsEnumerable — passed the `typeof fn !== 'function'` check below
      // and were REGISTERED, publishing a route the service never wrote and
      // advertising it in describe(), /health and the OpenAPI document. The
      // branch exists to refuse a name that is not defined here, and those six
      // are the ones it could not refuse (`FJS-1003`). The scan branch below
      // already walks Object.entries, which is why only this one was wrong.
      const fn = Object.hasOwn(src, name) ? src[name] : undefined

      // Name what IS on offer. A typo'd allow-list entry (`'fnid'`) is the
      // common case, and the message that only repeats what the caller wrote
      // is the least useful moment to be terse.
      const available = () => [
        ...CRUD_METHODS,
        ...Object.entries(src).filter(([k, v]) => isCustomMethod(k, v)).map(([k]) => k),
      ].sort().join(', ')

      if (typeof fn !== 'function') {
        report?.(`${serviceName}:${name}`,
          `service '${serviceName}': methods lists '${name}', which is ` +
          (fn === undefined
            ? `not defined on this service.`
            : `a ${typeof fn}, not a method — rename the option or the method, ` +
              `a name cannot be both.`) +
          ` Available: ${available()}`
        )
        continue
      }

      // An option key is not available as a method name, and declaring it does
      // not make it one. The option is still read: `if (def.cache)` takes the
      // FUNCTION as a truthy cache declaration and caches find and get, while
      // `describe().cache` answers false and the in-process caller has no
      // `cache` at all. Refused rather than silently preferred either way,
      // because both readings are ones somebody wrote down.
      if (SERVICE_OPTION_KEYS.has(name)) {
        report?.(`${serviceName}:${name}`,
          `service '${serviceName}': methods lists '${name}', which is a service ` +
          `OPTION and cannot also be a method — the option is still read, so ` +
          `'${name}' would be routed and advertised while the option it names ` +
          `stayed in force. Rename the method. Available: ${available()}`
        )
        continue
      }

      out[name] = fn as CustomMethodFn
    }
    return out
  }

  // No declaration — the historical scan. Kept because 60-odd services in this
  // repo alone are written that way and none of them is wrong.
  for (const [key, val] of Object.entries(src)) {
    if (isCustomMethod(key, val)) out[key] = val as CustomMethodFn
  }
  return out
}

/** The custom method names on a built service (or, for a definition, by scanning). */
export function customMethodNames(svc: object): string[] {
  const table = (svc as { _customMethods?: CustomMethodMap })._customMethods
  return table ? Object.keys(table) : scanCustomMethods(svc)
}

// ─── The transaction scope ────────────────────────────────────────────────
//
// `around` is the only phase that wraps the after hooks, which is what makes
// this a commit scope rather than a longer before hook: the transaction covers
// before → method → after, so a later `after` hook throwing rolls the write
// back instead of leaving a committed row behind a rejected response.
//
// Two orderings carry it, and both already hold:
//
//   · `withLitestoneDb` is an APP-level around hook and app hooks merge first,
//     so it runs outside this one — `$.db` is already the caller-scoped
//     client, and `$setAuth(u).$transaction(…)` passes its own proxy through, so
//     row policies and auth() survive into the transaction.
//   · the announcement happens in callService AFTER runPipeline, so the write
//     lock is released before anything fans out to a socket.
//
// A nested `app.service('x')` call needs no propagation: every client flavor
// shares one write connection and one depth counter, so its writes land inside
// this transaction and its reads see them (litestone `FJS-237` is what keeps
// that true under concurrency).
//
// Reads are excluded BY NAME rather than by guessing from the method's shape —
// the same rule the announcement uses. A read taking BEGIN IMMEDIATE would
// serialize every reader behind every other. A custom method declared `read`
// is NOT excluded: one that meters as it answers keeps its write's transaction.

export function resolveTransactional(
  decl:    TransactionalDeclaration | undefined,
  methods: readonly string[]
): readonly string[] {
  if (decl === undefined || decl === false) return []
  const wanted = decl === true ? methods : decl
  return wanted.filter(m => !CRUD_READ_METHODS.has(m))
}

// The ids of the rows a call's announcement carries: the rows it answered and
// the rows a hook stated in `ctx.dispatch`. Keyed as strings because a route's
// id arrives as one and the row's is a number. `ctx.dispatch = false` still
// covers the call's rows -- the app declined to announce THEM, which says
// nothing about a sibling.
//
// The id the call was addressed to counts only where the announcement falls
// back to it: a payload naming no row is re-read by it (`announcementPayload`).
// A method that writes row N and answers row M carries M alone, so N is a
// sibling like any other and the tap announces it.
function announcedIds(ctx: ServiceContext, idField: string): CoveredIds {
  const ids: CoveredIds = new Map()
  const idOf = (row: unknown) =>
    row && typeof row === 'object' ? (row as Record<string, unknown>)[idField] : undefined
  const rowsOf = (value: unknown) => Array.isArray(value) ? value : [value]

  const result = resultData(ctx.result)
  for (const row of [...rowsOf(result), ...rowsOf(ctx.dispatch)]) {
    const id = idOf(row)
    if (id != null) ids.set(String(id), 'row')
  }

  if (ctx.id != null && !ids.has(String(ctx.id))) {
    const stated  = ctx.dispatch !== undefined
    const payload = stated ? ctx.dispatch : result
    // A payload the app stated is sent as it is, never re-read, so one naming no
    // row is the app's whole answer about the row the call was addressed to.
    if (rowsOf(payload).some(row => idOf(row) == null)) ids.set(String(ctx.id), stated ? 'row' : 'reread')
  }
  return ids
}

// The call whose transaction hook OPENED the commit scope. The owner drains the
// scope itself the moment the commit returns, so its own announcement is not
// deferred into a queue that has already been emptied.
//
// Kept here rather than as a `__` field on `ctx.locals`: this is junction's own
// bookkeeping and nothing above it has any business reading it.
const _commitScopeOwners = new WeakSet<object>()

// The calls whose own transaction rolled back, a nested one's savepoint
// included. `methodSucceeded` is true either way and the rows are gone, and a
// caller or an error hook that caught the refusal lets the outer commit drain
// an announcement about them.
const _rolledBack = new WeakSet<object>()

async function drainCommitScope(scope: CommitScope): Promise<void> {
  const { announcements, effects } = scope
  scope.announcements = []
  scope.effects       = []
  for (const announce of announcements) {
    try { await announce() }
    catch (e) { console.error(`[Junction] a deferred announcement threw after commit: ${(e as Error)?.message}`) }
  }
  for (const effect of effects) {
    try { await runAfterCommitEffect('transaction', effect) }
    catch (e) {
      console.error(
        `[Junction] afterCommit callback threw after the transaction committed: ${(e as Error)?.message}. ` +
        `The call succeeded and was announced; this effect did not run.`)
    }
  }
}

function transactionScopeHook(serviceName: string, decl: TransactionalDeclaration): AroundHook {
  return markDerived(async function transactionScope(ctx: ServiceContext, next: () => Promise<void>) {
    // Registered on `all` and filtered here rather than expanded into a
    // per-method map at construction: the full method list is not resolved until
    // after the hooks are pushed, and one runtime check is cheaper than keeping
    // two derivations of "which methods" in step.
    const method = ctx.method as string
    if (CRUD_READ_METHODS.has(method)) return next()
    if (Array.isArray(decl) && !decl.includes(method)) return next()

    const db = callDb(ctx) as { $transaction?: (fn: (tx: unknown) => Promise<void>) => Promise<void> } | undefined
    if (typeof db?.$transaction !== 'function')
      throw new Error(
        `Service '${serviceName}' declares transactional: but its client ($.db) has no $transaction. ` +
        `The scope comes from the Litestone client — build the app with createApp({ db }), or drop the declaration. ` +
        `Silently running without one would report a transaction nobody opened.`
      )
    const runTransaction = db.$transaction.bind(db)
    const outer = callDb(ctx)
    const slots = callSlots(ctx)
    const effectsBefore = slots.afterCommit.length
    let pipelineThrew = false
    let refused: { error: unknown } | undefined
    try {
      // The scope is opened OUTSIDE `$transaction` so a throw inside it still
      // finds one to discard — and reused where one is already open, which is
      // what makes the outermost transaction the owner of every effect and
      // every announcement below it (`FJS-682`).
      await runInCommitScope(async (scope, owns) => {
        if (owns) _commitScopeOwners.add(ctx)
        const committing = runTransaction(async (tx) => {
          // The whole trick, and the reason this is a framework hook rather than a
          // recipe: the method and every later hook must WRITE through the tx
          // client. Omit this by hand and the transaction is empty, the writes
          // commit outside it, and every test still passes.
          setCallDb(ctx, tx)
          try { await next() }
          catch (error) { pipelineThrew = true; throw error }
          // A bulk write catches each row's failure to report it, so the method
          // returns normally and the rows that succeeded would commit beside the
          // ones that did not — the partial success this declaration is how a
          // caller trades away (`FJS-D11`). Throwing here is the rollback.
          const errors = (ctx.result as { errors?: unknown } | null)?.errors
          if (Array.isArray(errors) && errors.length)
            throw new Unprocessable(
              `${serviceName}.${method}: ${errors.length} row(s) failed, so none were written — ` +
              `the service declares transactional:, which makes a bulk write all or nothing.`,
              { errors })
        })
        if (!owns) return committing
        try { await committing }
        catch (error) { scope.closed = 'rolledBack'; throw error }
        // Closed before the drain: a call made from a drained effect or listener
        // is a call of its own, and settles on its own clock.
        scope.closed = 'committed'

        // Committed. Announce first, then run the effects — the same order
        // `callService` uses outside a transaction, so a subscriber and an
        // effect see one sequence however the write was wrapped.
        for (const bust of scope.busts.splice(0)) bust()
        await drainCommitScope(scope)
      })
    } catch (error) {
      _rolledBack.add(ctx)
      // What next() threw has been through the error hooks already.
      if (pipelineThrew) throw error
      refused = { error }
    } finally {
      // Put the request's own client back. It was left assigned, so anything
      // reading `$.db` after the transaction settled — an
      // `afterCommit` effect, a timer a hook scheduled — held a client whose
      // transaction was closed, and it still accepted writes (`FJS-687`).
      //
      // RESTORED rather than nulled: an effect running after the commit
      // legitimately wants a working client, and that is exactly the one it
      // should get — the request's, outside the transaction that has finished.
      setCallDb(ctx, outer)
    }
    if (!refused) return
    // The transaction's own refusal: an @@exclude or a relation count graded at
    // the commit, a lock it could not take, a bulk row that failed. The result
    // and the queued effects go first, since both speak of rows that were rolled
    // back and an error hook may recover the call (`FJS-4718`).
    ctx.result = null
    slots.afterCommit.length = Math.min(slots.afterCommit.length, effectsBefore)
    slots.outbox = []
    await runErrorStage(ctx, refused.error)
  })
}

// ─── One announcement per mutation ────────────────────────────────────────
//
// Two mechanisms broadcast, and a service can carry both: `channel:` is
// announced by callService at the single announcement point, and the exported
// `announce()` hook sends its own frame from `after`. Together they put the same
// record on the wire twice — every subscribed tab applies it twice, and a
// non-idempotent client handler (an append, a counter, a toast) shows it twice.
//
// It was tracked as "grep before merging" (FJS-045), which is a rule nobody can
// be relied on to follow and which no test can check. This is the same question
// asked where it can be answered: the resolved pipeline is the only place the
// FULL effective chain is known — service hooks, and the app-level hooks a
// `after: { all: [announce(…)] }` would apply to every service at once.
//
// Marked hooks, never names: an app is free to call its own hook `announce`, and
// suppressing a real one on a name match would silently stop broadcasting.
function refuseDoubleBroadcast(
  name:      string,
  channel:   ChannelDeclaration | undefined,
  pipelines: Record<string, ResolvedPipeline>
): void {
  if (channel === undefined || channel === false) return
  for (const [method, p] of Object.entries(pipelines)) {
    if (!p.after?.some(isAnnounceHook)) continue
    throw new Error(
      `Service '${name}' declares channel: and also runs a announce() hook on '${method}'. ` +
      `Both broadcast, so every mutation would go out twice and each subscriber would apply it twice. ` +
      `Keep channel: and drop the hook, or drop channel: and keep the hook — not both.`
    )
  }
}

// A ChannelDeclaration is a string, `false`, or a function — and a function
// cannot cross the wire, so describe() answers a summary rather than the value.
// `null` is a service that declares nothing, which is not the same as `false`:
// one asks the app-level default, the other refuses it.
function describeChannel(decl: ChannelDeclaration | undefined): string | boolean | null {
  if (decl === undefined) return null
  if (decl === false)     return false
  return typeof decl === 'string' ? decl : true
}

// ─── The method selection (FJS-004 / FJS-D07) ────────────────────────────────
//
// A model service answers every CRUD verb through the base, WITH validation,
// whether or not the file declares one. That is opt-OUT safety with no warning:
// Basecamp's `/audit` is an append-only trail and an admin could forge a row
// into it — verified over HTTP — until four MethodNotAllowed stubs were written
// by hand. Writing those stubs is the workaround this replaces.
//
// One key, two forms:
//
//   methods: ['find', 'get']    an allow-list — the general form
//   methods: 'readOnly'         shorthand for exactly that list
//
// Absent means every method is allowed, so nothing that exists today changes.
//
// The allow-list is the general form because a narrower method set is not only
// ever "read only": `['find','get','create','approve']` says "no patch, no
// remove, one custom method", which a boolean cannot express and which otherwise goes
// back to a hand-written hook. `'readOnly'` is sugar on the same key rather than
// a second option, so there is still one place to look.

/** What `methods: 'readOnly'` expands to. */
export const READ_ONLY_METHODS: readonly string[] = ['find', 'get', 'aggregate']

/**
 * Seed `type` name → its interface, for `input:` and `defineMethod`.
 *
 * Empty until an app augments it, which `litestone types --augment junction`
 * writes (Invariant 5):
 *
 *   declare module '@frontierjs/junction' {
 *     interface SeedTypes extends GeneratedSeedTypes {}
 *   }
 */
export interface SeedTypes {}

/** A `type` name `input:` may carry: the registry's keys, or any string while it is empty. */
export type SeedTypeName = keyof SeedTypes extends never ? string : Extract<keyof SeedTypes, string>

type SeedData<T extends string> = T extends keyof SeedTypes ? SeedTypes[T] : Record<string, unknown>

/** The context a `defineMethod` body receives: the call's, with `data` as the seed type. */
export type MethodContext<T extends string> = Omit<ServiceContext, 'data'> & { data: SeedData<T> }

/** The mark `defineMethod` leaves, read by `collectMethodInputs`. */
export const METHOD_INPUT = Symbol.for('junction.methodInput')

/**
 * A custom method whose payload is the seed `type` named here.
 *
 * The name is the method's `input:`: the validator that runs before the body and
 * the type `ctx.data` has in it are one declaration, so the body cannot assert a
 * shape the validator never checked. A `methods:` entry for it needs no `input:`.
 */
export function defineMethod<const T extends SeedTypeName, R>(
  input: T,
  fn:    (ctx: MethodContext<T>) => R,
): (ctx: ServiceContext) => R {
  return Object.assign((ctx: ServiceContext) => fn(ctx as unknown as MethodContext<T>), { [METHOD_INPUT]: input })
}

/**
 * One entry of a `methods:` list, where the method needs more said about it
 * than its name.
 *
 * `input` names a `type T { … }` declared in the app's own seed — the payload
 * this method accepts. The seed stays the one owner of what a shape is: the
 * declaration reaches JSON Schema through `generateJsonSchema` exactly as a
 * model does, so `@trim`, `@length` and the author's `x-messages` all apply and
 * the 400 a custom method throws renders in `<Form>` like a CRUD one.
 *
 * Without it a custom method has NO declared input at all — `ctx.data` is
 * whatever arrived, which is the one thing `autoValidate` never covered.
 */
/** The tool classes a method may declare as `ai:`, least to most guarded but `never`. */
export const TOOL_CLASSES = ['read', 'draft', 'approve', 'never'] as const
export type ToolClass = (typeof TOOL_CLASSES)[number]

export interface MethodDeclaration {
  method: string
  input?: SeedTypeName
  /**
   * The `type` in the seed this method ANSWERS with.
   *
   * A custom method's answer is neither a model row nor derivable from one, so
   * without a declaration the shape a Resource or `<Table>` binds to lived only
   * in the method body and drifted from the seed's `type` with nothing noticing.
   * Stated here, it is reported by `describe().outputs`, the surface snapshot
   * and the OpenAPI response. It documents the answer; it does not reshape or
   * validate it.
   */
  output?: string
  /**
   * The standing this method requires, on the 0–9 ladder.
   *
   * A custom method's authority is the one thing about it that cannot be
   * derived: `availability` and `refund` sit on the same service over the same
   * model, and nothing in the schema separates them. So the floor is derived —
   * a caller must at least be able to READ the model, which is what `find`
   * already requires — and anything above that floor is stated here.
   *
   * Absent means the floor. It is not *unguarded*: a method that writes is
   * still refused at the Data boundary by the model's own `@@gate`. What
   * stating it buys is the refusal happening BEFORE the method body runs,
   * which for anything with a side effect ahead of its first write is the
   * whole difference (`FJS-826`).
   */
  gate?: number
  /**
   * What an in-app agent may do with this method without asking the person
   * (`FJS-D2433`): `read` runs, `draft` runs and sends nothing, `approve` waits
   * for the person's Approve, `never` is not offered. Read by mcp's projection,
   * which supplies a default per verb where nothing is declared; it grants and
   * refuses nothing here.
   */
  ai?: ToolClass
  /**
   * Claims the caller must HOLD, beside the level (`FJS-D514`).
   *
   * A method whose work touches no row is invisible to every `@@allow` in the
   * schema, so the only declaration that could admit a guest holding a pass and
   * refuse one holding nothing was `gate: 0` — which admits both (`FJS-1437`).
   * Each name must be present and non-null on what the principal resolver
   * answered; `gateAuth` grades it where it grades the level.
   */
  claims?: string[]
  /**
   * The API-key scope this method requires, overriding the service's `scope:`
   * (`FJS-D916`). A key issued with scopes reaches only the methods naming one
   * it holds; `false` admits any key, for a method that grants nothing, such as
   * one that tells a key who holds it.
   */
  scope?: string | false
  /**
   * `false` says the method spans tenants under `tenancy { strategy row }`
   * (`FJS-D2320`): a weekly run over every shop, or opening a new
   * account. The call names no tenant and is not refused for it; `$.db` and
   * `$.user` carry no tenant claim, so `$.db.asSystem()` reaches every tenant
   * and `$.db` alone reaches none.
   *
   * The caller must hold `<claim>Platform`, which the principal resolver
   * answers for the app's own operators. A level is not enough: a shop's own
   * admin can hold the top one. The gate still grades them as well. A custom
   * method only, and refused at boot where no resolver describes that claim.
   */
  tenant?: boolean
  /**
   * The method answers without writing a record, so its answer is kept and
   * announced as `find`'s is: never (`FJS-D505`). Without it a custom method is
   * a write, and a search whose answer echoes its query had that query kept
   * for 24 hours under an Idempotency-Key and published on the bus.
   *
   * A write inside the method still happens, and is not made exactly-once: a
   * keyed retry runs it again, because keeping the answer is what a key would
   * have cost.
   */
  read?: boolean
  /**
   * `false` keeps a SUCCESSFUL call out of `requestLogger`'s per-call line, over
   * HTTP and over the socket (`FJS-D2129`). For a method a client calls dozens
   * of times a second, where the line is the whole log. A call that answers
   * 400 or more still logs: the line is what a refused call leaves behind
   * (`FJS-1301`). A custom method only; a CRUD verb is not addressable by name
   * on the HTTP side.
   */
  log?: boolean
  /**
   * The method is an async generator and each value it yields is a FRAME
   * (`FJS-D1031`). Every frame goes through the `protect()` hooks; the after
   * chain runs once, on the last frame, which is the call's answer (`FJS-D854`).
   * A wire that can stream sends each frame as it is yielded; one that cannot --
   * an in-process call, MCP, HTTP without `Accept: text/event-stream` -- answers
   * the last frame alone. Undeclared, an async generator is refused by name.
   */
  stream?: boolean
  /**
   * Which callers may reach the method, from `ctx.transport`'s values
   * (`FJS-D2237`). `['internal']` is a method an internal route or a job calls
   * through `app.service()`, which `methods:` must list to admit at all; absent,
   * listing it answers HTTP, the socket and an agent's tool call too. Any other
   * transport is a 405, and an advertiser asking `isMethodAllowed` for its own
   * wire leaves it out.
   */
  transports?: Transport[]
  /**
   * The model whose row this method answers, when it is not the service's own
   * (`FJS-D914`). `messages.promote()` answers the Task a message became; the
   * announcement's completeness check, its re-read and its per-recipient grade
   * then use Task's columns, key and policy rather than Message's. Without it
   * the answer is judged against the service's model: a Task row is "missing"
   * Message's columns and re-read as a Message by the task's id.
   * A model name, checked against the schema at boot.
   */
  answers?: string
}

export type MethodEntry  = string | MethodDeclaration
export type MethodSelection = MethodEntry[] | 'readOnly'

/**
 * The method name an entry declares.
 *
 * Both forms mean the same to the POLICY — `{ method: 'pay' }` narrows a service
 * exactly as `'pay'` does, and that is the sharp edge: a service declaring no
 * `methods:` answers every verb, so adding one object entry to turn validation
 * on narrows it to that entry alone. Name the whole surface. The failure is not
 * left to production — `app.snapshot.md` carries the policy-applied method
 * list per service and the `snapshots` CI phase fails a stale one, so the
 * verbs that stopped being answered are a diff.
 */
export function methodEntryName(entry: MethodEntry, serviceName: string): string {
  if (typeof entry === 'string') return entry
  if (entry && typeof entry === 'object' && typeof entry.method === 'string' && entry.method.trim())
    return entry.method
  throw new TypeError(
    `[Junction] service '${serviceName}': every methods entry must be a method name ` +
    `or { method, input, output, gate }, got ${JSON.stringify(entry)}`
  )
}

/**
 * The `gate:` declarations in a `methods:` list, keyed by method name.
 *
 * Refused rather than coerced: a gate is a number on the 0–9 ladder, and a
 * string or a level outside it is a statement about access that does not mean
 * anything, which is the one kind of typo that must not be guessed at.
 */
export function collectMethodGates(
  declared:    MethodSelection | undefined,
  serviceName: string,
): Record<string, number> {
  const out: Record<string, number> = {}
  if (!declared || declared === 'readOnly') return out

  for (const entry of declared) {
    if (typeof entry === 'string' || entry?.gate === undefined) continue
    const name = methodEntryName(entry, serviceName)
    const gate = entry.gate
    if (typeof gate !== 'number' || !Number.isInteger(gate) || gate < 0 || gate > 9)
      throw new TypeError(
        `[Junction] service '${serviceName}': ${name} declares gate ${JSON.stringify(gate)}, ` +
        `which is not a level. It is a whole number 0–9, the same ladder @@gate uses.`
      )
    out[name] = gate
  }
  return out
}

/**
 * The `ai:` declarations in a `methods:` list, keyed by method name.
 *
 * Refused rather than ignored: a misspelled class would fall back to the verb's
 * default, and for `remove` declared `aprove` that default is the opposite of
 * what was written.
 */
export function collectMethodClasses(
  declared:    MethodSelection | undefined,
  serviceName: string,
): Record<string, ToolClass> {
  // No prototype: mcp indexes this by method name, and 'constructor' on a plain
  // object answers a function (`FJS-690`).
  const out: Record<string, ToolClass> = Object.create(null)
  if (!declared || declared === 'readOnly') return out

  for (const entry of declared) {
    if (typeof entry === 'string' || entry?.ai === undefined) continue
    const name = methodEntryName(entry, serviceName)
    if (!(TOOL_CLASSES as readonly unknown[]).includes(entry.ai))
      throw new TypeError(
        `[Junction] service '${serviceName}': ${name} declares ai ${JSON.stringify(entry.ai)}, ` +
        `which is not a tool class. Tool classes: ${TOOL_CLASSES.join(', ')}.`)
    out[name] = entry.ai
  }
  return out
}

/** The `claims:` each `methods:` entry declares, keyed by method name. */
export function collectMethodClaims(
  declared:    MethodSelection | undefined,
  serviceName: string,
): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  if (!declared || declared === 'readOnly') return out

  for (const entry of declared) {
    if (typeof entry === 'string' || entry?.claims === undefined) continue
    const name   = methodEntryName(entry, serviceName)
    const claims = entry.claims
    if (!Array.isArray(claims) || !claims.length || claims.some(c => typeof c !== 'string' || !c.trim()))
      throw new TypeError(
        `[Junction] service '${serviceName}': ${name} declares claims ${JSON.stringify(claims)}, ` +
        `which is not a list of claim names.`)
    // A CRUD verb reads rows, and which rows a claim reaches is @@allow's to say.
    if (isCrudGatedMethod(name))
      throw new TypeError(
        `[Junction] service '${serviceName}': ${name} declares claims, but ${name} reads or writes rows, ` +
        `and which rows a claim reaches is the schema's @@allow. claims: is for a method that touches no row.`)
    out[name] = [...claims]
  }
  return out
}

/** The custom methods a `methods:` list declares `log: false`. */
export function collectUnloggedMethods(
  declared:    MethodSelection | undefined,
  serviceName: string,
): string[] {
  const out: string[] = []
  if (!declared || declared === 'readOnly') return out

  for (const entry of declared) {
    if (typeof entry === 'string' || entry?.log === undefined) continue
    const name = methodEntryName(entry, serviceName)
    if (typeof entry.log !== 'boolean')
      throw new TypeError(
        `[Junction] service '${serviceName}': ${name} declares log ${JSON.stringify(entry.log)}, ` +
        `which is not true or false.`)
    // The HTTP line learns its method from X-Service-Method, which a CRUD verb
    // never rides, so the flag would silence the socket and not the request.
    if (CRUD_METHOD_SET.has(name))
      throw new TypeError(
        `[Junction] service '${serviceName}': ${name} declares log, but ${name} is a CRUD verb. ` +
        `log: is for a custom method.`)
    if (!entry.log) out.push(name)
  }
  return out
}

/** The `transports:` each `methods:` entry declares, keyed by method name. */
export function collectMethodTransports(
  declared:    MethodSelection | undefined,
  serviceName: string,
): Record<string, Transport[]> {
  // No prototype: callService indexes this by the caller's method name, and
  // 'constructor' on a plain object answers a function (`FJS-690`).
  const out: Record<string, Transport[]> = Object.create(null)
  if (!declared || declared === 'readOnly') return out

  for (const entry of declared) {
    if (typeof entry === 'string' || entry?.transports === undefined) continue
    const name = methodEntryName(entry, serviceName)
    const list = entry.transports as unknown
    // An empty list is a method nothing may call, which is leaving it out of methods:.
    if (!Array.isArray(list) || list.length === 0)
      throw new TypeError(
        `[Junction] service '${serviceName}': ${name} declares transports ${JSON.stringify(list)}, ` +
        `which is not a non-empty list of ${TRANSPORTS.join(', ')}.`)
    const unknown = list.filter(t => !(TRANSPORTS as readonly unknown[]).includes(t))
    if (unknown.length)
      throw new TypeError(
        `[Junction] service '${serviceName}': ${name} declares transports ${JSON.stringify(unknown)}, ` +
        `which ${unknown.length === 1 ? 'is not one' : 'are not'}. Transports: ${TRANSPORTS.join(', ')}.`)
    out[name] = [...new Set(list as Transport[])]
  }
  return out
}

/** The custom methods a `methods:` list declares `stream: true`. */
export function collectStreamMethods(
  declared:    MethodSelection | undefined,
  serviceName: string,
): string[] {
  const out: string[] = []
  if (!declared || declared === 'readOnly') return out

  for (const entry of declared) {
    if (typeof entry === 'string' || entry?.stream === undefined) continue
    const name = methodEntryName(entry, serviceName)
    if (typeof entry.stream !== 'boolean')
      throw new TypeError(
        `[Junction] service '${serviceName}': ${name} declares stream ${JSON.stringify(entry.stream)}, ` +
        `which is not true or false.`)
    if (CRUD_METHOD_SET.has(name))
      throw new TypeError(
        `[Junction] service '${serviceName}': ${name} declares stream, but ${name} is a CRUD verb, ` +
        `whose answer is a record or a page. stream: is for a custom method.`)
    if (entry.stream) out.push(name)
  }
  return out
}

/** The custom methods a `methods:` list declares `read: true`. */
export function collectReadMethods(
  declared:    MethodSelection | undefined,
  serviceName: string,
): string[] {
  const out: string[] = []
  if (!declared || declared === 'readOnly') return out

  for (const entry of declared) {
    if (typeof entry === 'string' || entry?.read === undefined) continue
    const name = methodEntryName(entry, serviceName)
    if (typeof entry.read !== 'boolean')
      throw new TypeError(
        `[Junction] service '${serviceName}': ${name} declares read ${JSON.stringify(entry.read)}, ` +
        `which is not true or false.`)
    // A CRUD verb is a read or a write by its name, and a declaration that
    // could disagree with the name is one nothing would honor.
    if (CRUD_METHOD_SET.has(name))
      throw new TypeError(
        `[Junction] service '${serviceName}': ${name} declares read, but ${name} is a CRUD verb, ` +
        `whose name already says whether it reads. read: is for a custom method.`)
    if (entry.read) out.push(name)
  }
  return out
}

/** The custom methods a `methods:` list declares `tenant: false`. */
export function collectPlatformMethods(
  declared:    MethodSelection | undefined,
  serviceName: string,
): string[] {
  const out: string[] = []
  if (!declared || declared === 'readOnly') return out

  for (const entry of declared) {
    if (typeof entry === 'string' || entry?.tenant === undefined) continue
    const name = methodEntryName(entry, serviceName)
    if (typeof entry.tenant !== 'boolean')
      throw new TypeError(
        `[Junction] service '${serviceName}': ${name} declares tenant ${JSON.stringify(entry.tenant)}, ` +
        `which is not true or false.`)
    if (CRUD_METHOD_SET.has(name) || name === DECLARED_FIELDS)
      throw new TypeError(
        `[Junction] service '${serviceName}': ${name} declares tenant, but ${name} is a CRUD verb, ` +
        `and every CRUD call is one tenant's. tenant: is for a custom method.`)
    if (!entry.tenant) out.push(name)
  }
  return out
}

/** The `answers:` each `methods:` entry declares, keyed by method name. */
export function collectMethodAnswers(
  declared:    MethodSelection | undefined,
  serviceName: string,
): Record<string, string> {
  const out: Record<string, string> = {}
  if (!declared || declared === 'readOnly') return out

  for (const entry of declared) {
    if (typeof entry === 'string' || entry?.answers === undefined) continue
    const name = methodEntryName(entry, serviceName)
    const answers = entry.answers
    if (typeof answers !== 'string' || !answers.trim())
      throw new TypeError(
        `[Junction] service '${serviceName}': ${name} declares answers ${JSON.stringify(answers)}, ` +
        `which is not a model name.`)
    // A CRUD verb answers the service's own model by definition.
    if (CRUD_METHOD_SET.has(name))
      throw new TypeError(
        `[Junction] service '${serviceName}': ${name} declares answers, but ${name} is a CRUD verb, ` +
        `which answers the service's own model. answers: is for a custom method.`)
    out[name] = answers
  }
  return out
}

// ─── Scopes ───────────────────────────────────────────────────────────────
// A key's scopes are a second axis beside its level (`FJS-D407`): what the
// credential may ask for, whatever its issuer may do. The names are the app's;
// which method needs which is declared on the service, and the refusal is
// `scopeRefusal`'s alone, so the call and every list an agent is offered read
// one answer (`FJS-D916`).

export type ServiceScope = string | { read: string; write: string }

function isScopeName(v: unknown): v is string {
  return typeof v === 'string' && v.trim() !== '' && v === v.trim()
}

/** A service's scope declaration: its `scope:`, and each `methods:` entry's own. */
export interface ScopeDeclaration { wide?: ServiceScope; methods: Record<string, string | false> }

/** Read a service's `scope:` and its entries' `scope:`, refusing a malformed one where it is written. */
export function collectMethodScopes(
  declared:    MethodSelection | undefined,
  wide:        ServiceScope | undefined,
  serviceName: string,
): ScopeDeclaration {
  if (wide !== undefined && !isScopeName(wide) &&
      !(wide && typeof wide === 'object' && isScopeName(wide.read) && isScopeName(wide.write)))
    throw new TypeError(
      `[Junction] service '${serviceName}': scope ${JSON.stringify(wide)} is not a scope name ` +
      `or { read, write } naming two.`)

  const methods: Record<string, string | false> = {}
  if (Array.isArray(declared)) for (const entry of declared) {
    if (typeof entry === 'string' || entry?.scope === undefined) continue
    const name = methodEntryName(entry, serviceName)
    if (entry.scope !== false && !isScopeName(entry.scope))
      throw new TypeError(
        `[Junction] service '${serviceName}': ${name} declares scope ${JSON.stringify(entry.scope)}, ` +
        `which is not a scope name or false.`)
    methods[name] = entry.scope
  }
  return { ...(wide !== undefined ? { wide } : {}), methods }
}

/**
 * The scope a method requires of a scoped key, or undefined when it states none.
 *
 * Read at call time rather than resolved at build: a move method is added when
 * the app serves its schema, and a split `{ read, write }` takes the read line
 * from `isReadMethod`, which is the line idempotency and the announcement draw.
 */
export function requiredScope(svc: object, method: string): string | false | undefined {
  const decl = (svc as Service)._scope
  if (!decl) return undefined
  const own = method === DECLARED_FIELDS ? decl.methods[method] ?? decl.methods.find : decl.methods[method]
  if (own !== undefined) return own
  const wide = decl.wide
  if (wide === undefined) return undefined
  return typeof wide === 'string' ? wide : isReadMethod(svc as Service, method) ? wide.read : wide.write
}

/**
 * Why a key's scopes refuse this call, or null when they do not.
 *
 * A principal with no scopes is held to none: a session, a guest, a key issued
 * whole. A scoped key reaches a method only when the method states a scope the
 * key holds, or states `false`.
 */
export function scopeRefusal(
  svc:     object,
  method:  string,
  user:    { scopes?: string[] } | null | undefined,
): string | null {
  for (const side of standingsOf(user) ?? []) {
    const refused = scopeRefusal(svc, method, side as { scopes?: string[] })
    if (refused) return refused
  }
  const held = user?.scopes
  if (!held?.length) return null
  const need = requiredScope(svc, method)
  if (need === false) return null
  const name = (svc as Service).name
  if (need === undefined)
    return `${name}.${method} states no scope, so a key issued with scopes (${held.join(', ')}) cannot call it`
  return held.includes(need) ? null : `${name}.${method} needs the '${need}' scope`
}

/** The method declared `stream: true`, whose answer is frames (`FJS-D1031`). */
export function isStreamMethod(service: Service | undefined, method: string): boolean {
  return !!service?._streamMethods?.includes(method)
}

/**
 * Whether a service's method declared `log: false`, so `requestLogger` writes
 * no line for a call that succeeds. The one answer both transports take; the
 * status test stays in `requestLogger`, which owns the line (`FJS-D2129`).
 */
export function isUnloggedMethod(service: Service | undefined, method: string): boolean {
  return !!service?._unloggedMethods?.includes(method)
}

/**
 * Whether this call answers without writing a record — the reads by name, and
 * the custom methods declared `read: true`. The one answer idempotency and the
 * announcement both take.
 */
export function isReadMethod(service: Service, method: string): boolean {
  return CRUD_READ_METHODS.has(method) || method === DECLARED_FIELDS || !!service._readMethods?.includes(method)
}

/**
 * A stated `model:` owns its CRUD verbs through `@@gate`, so a `gate:` on one
 * is refused where it is written (`FJS-D408`). Over no model the declaration is
 * the only grade the verb has and `gateAuthAround` enforces it. A service
 * naming its model only through its own name is known at the first call, and
 * refused there.
 */
function refuseModelCrudGates(gates: Record<string, number>, model: unknown, serviceName: string): void {
  if (!model) return
  const crud = Object.keys(gates).filter(isCrudGatedMethod)
  if (crud.length)
    throw new TypeError(
      `[Junction] service '${serviceName}': ${crud.join(', ')} declares a gate, but the service is over ` +
      `model '${model}', whose @@gate grades every CRUD verb. Move the level into @@gate, or drop it from methods:.`)
}

/**
 * The `input:` declarations in a `methods:` list, keyed by method name.
 *
 * A CRUD name may carry one, and it REPLACES the model-derived validator —
 * the only way a create accepts a payload the model does not describe. A name
 * appearing twice is refused rather than last-wins: two declarations of one
 * method's input is a merge conflict, not an intention.
 */
export function collectMethodInputs(
  declared:    MethodSelection | undefined,
  serviceName: string,
  source?:     object,
): Record<string, string> {
  const out = collectTypeNames(declared, serviceName, 'input')
  if (!source) return out

  // A `defineMethod` handle carries its own input. Stated again in the entry it
  // must agree; two names for one payload is the disagreement the handle exists
  // to rule out.
  for (const [name, fn] of Object.entries(source)) {
    const input = typeof fn === 'function' ? (fn as unknown as Record<symbol, unknown>)[METHOD_INPUT] : undefined
    if (typeof input !== 'string') continue
    if (out[name] !== undefined && out[name] !== input) throw new TypeError(
      `[Junction] service '${serviceName}': '${name}' is defined with defineMethod('${input}', …) ` +
      `but methods declares its input as '${out[name]}'. Drop the entry's input: or make them agree.`
    )
    out[name] = input
  }
  return out
}

/** The `output:` declarations in a `methods:` list, keyed by method name. */
export function collectMethodOutputs(
  declared:    MethodSelection | undefined,
  serviceName: string,
): Record<string, string> {
  return collectTypeNames(declared, serviceName, 'output')
}

function collectTypeNames(
  declared:    MethodSelection | undefined,
  serviceName: string,
  key:         'input' | 'output',
): Record<string, string> {
  if (!Array.isArray(declared)) return {}

  const out:  Record<string, string> = {}
  const seen: Set<string> = new Set()

  for (const entry of declared) {
    const name = methodEntryName(entry, serviceName)
    if (seen.has(name)) throw new TypeError(
      `[Junction] service '${serviceName}': methods names '${name}' twice — ` +
      `a method has one declaration.`
    )
    seen.add(name)

    if (typeof entry === 'string' || entry[key] === undefined) continue
    const type = entry[key]
    if (typeof type !== 'string' || !type.trim()) throw new TypeError(
      `[Junction] service '${serviceName}': methods['${name}'].${key} must name a ` +
      `\`type\` declared in the schema, got ${JSON.stringify(type)}`
    )
    out[name] = type
  }

  return out
}

/**
 * Refuse a `methods:` that is not a selection, before anything iterates it.
 *
 * A function there is a custom method named `methods`, which the option takes
 * (`FJS-4821`). Thrown rather than reported: with no list to read, no other
 * finding about this service would mean anything.
 */
function assertMethodSelection(declared: unknown, serviceName: string): void {
  if (declared === undefined || declared === 'readOnly' || Array.isArray(declared)) return
  throw new TypeError(
    `[Junction] service '${serviceName}': ` +
    (typeof declared === 'function'
      ? `'methods' is a service OPTION and cannot also be a method. Rename the method.`
      : `methods must be an array of method names or the string 'readOnly', got ${JSON.stringify(declared)}`)
  )
}

/**
 * Normalize a declared policy to the set of callable method names.
 *
 * Returns `null` for "no policy declared", which is NOT the same as an empty
 * set — an empty `methods: []` is a service that answers nothing, and saying so
 * explicitly is allowed.
 *
 * `available` is every name this service could legitimately answer: CRUD plus
 * its own custom methods. A name outside it is REPORTED rather than ignored,
 * because the failure mode of a silent typo is the one this whole feature
 * exists to prevent — `methods: ['find', 'gett']` would block `get` and read as
 * "the allow-list is broken" only after a 405 in production.
 *
 * `report` is the same keyed sink `collectCustomMethods` writes to, and both
 * are read by `start()`'s `check-authoring` phase. Two functions grade the one
 * list — that one for a name that cannot BE a method, this one for a name the
 * service cannot ANSWER — and a name refused there is missing here too, so the
 * key is what stops one typo being described twice. Without a sink it still
 * throws, which is what a direct caller of this exported function gets.
 */
export function resolveMethodSelection(
  policy:      MethodSelection | undefined,
  available:   readonly string[],
  serviceName: string,
  report?:     (key: string, finding: string) => void,
): Set<string> | null {
  assertMethodSelection(policy, serviceName)
  if (policy === undefined) return null

  if (policy === 'readOnly') return new Set(READ_ONLY_METHODS)

  const names   = policy.map(entry => methodEntryName(entry, serviceName))
  const known   = new Set(available)
  const unknown = names.filter(m => !known.has(m))
  if (unknown.length) {
    const sentence =
      `service '${serviceName}': methods lists ${unknown.map(m => `'${m}'`).join(', ')}, ` +
      `which this service does not have. Available: ${[...known].sort().join(', ')}`
    if (!report) throw new TypeError(`[Junction] ${sentence}`)
    for (const m of unknown) report(`${serviceName}:${m}`, sentence)
    // The unanswerable names are dropped rather than kept: the policy is what
    // the transport offers, and offering a name nothing implements is the 405
    // this feature exists to prevent.
    return new Set(names.filter(m => known.has(m)))
  }

  return new Set(names)
}

/**
 * Every method name a service could answer — CRUD plus its own custom methods.
 *
 * Through `customMethodNames`, so a DECLARED one counts: `methods: ['find','cache']`
 * puts `cache` in the table, and validating the same list against a scan that
 * cannot see it would refuse the declaration for not matching the guess.
 */
export function serviceMethodNames(svc: object): string[] {
  return [...CRUD_METHODS, ...customMethodNames(svc)]
}

/**
 * Is this method callable on this service?
 *
 * The single predicate. `callService` enforces it and the three advertisers
 * (manifest, OpenAPI, /metrics) filter by it, so what a service answers and
 * what it says it answers cannot drift. With a `transport`, the method's
 * declared `transports:` must also name it (`FJS-D2237`): an advertiser asks for
 * its own wire, and without one the answer is the in-process caller's.
 */
export function isMethodAllowed(svc: object, method: string, transport?: Transport): boolean {
  if ((svc as { _unserved?: ReadonlySet<string> })._unserved?.has(method)) return false
  const over = transport && (svc as { _methodTransports?: Record<string, Transport[]> })._methodTransports?.[method]
  if (over && !over.includes(transport)) return false
  const allowed = (svc as { _methods?: Set<string> | null })._methods
  // Offered wherever a list can be read: a `readOnly` service is exactly the
  // one whose screen needs the columns it can filter on.
  return !allowed || allowed.has(method) || (method === DECLARED_FIELDS && allowed.has('find'))
}

/**
 * The methods a caller can reach on the wire -- HTTP or the socket -- in the
 * order `describe()` lists them. What `/manifest` and `GET /_services`
 * advertise; a verb this omits answers 405. A generated client calls whatever
 * it is told exists, so advertising a refused verb is worse than silence.
 */
export function offeredMethods(svc: Service): string[] {
  return svc.describe().methods.filter(m => isMethodAllowed(svc, m, 'http') || isMethodAllowed(svc, m, 'websocket'))
}

/** One row of `GET /_services`: which services exist and what each offers. */
export interface ServiceOffer {
  name:    string
  methods: string[]
}

/**
 * Every service and the methods it offers, for a caller that cannot read the
 * services directory -- a browser deciding whether to draw Save, or a picker
 * deciding whether to ask (`FJS-4666`, `FJS-4667`). Not filtered by caller:
 * whether THIS caller may make the call is the gate's answer, not this one's.
 */
export function serviceOffers(services: { values(): Service[] }): ServiceOffer[] {
  return services.values().map(svc => ({ name: svc.describe().name, methods: offeredMethods(svc) }))
}

/**
 * The HTTP verbs a service takes at its collection or at one record, for the
 * `Allow` a 405 owes. A method of the service's own is reached by POST.
 */
export function httpVerbsOf(svc: object, atRecord: boolean): string[] {
  const names = allowedMethodNames(svc, 'http')
  const has   = (m: string) => names.includes(m)
  const verbs: string[] = []
  if (has(atRecord ? 'get' : 'find')) verbs.push('GET', 'HEAD')
  if ((!atRecord && has('create')) || names.some(m => !(CRUD_METHODS as readonly string[]).includes(m))) verbs.push('POST')
  if (atRecord && has('update')) verbs.push('PUT')
  if (has('patch'))  verbs.push('PATCH')
  if (has('remove')) verbs.push('DELETE')
  return verbs
}

/** The callable method names, policy applied. Ordered as CRUD then custom. */
export function allowedMethodNames(svc: object, transport?: Transport): string[] {
  return serviceMethodNames(svc).filter(m => isMethodAllowed(svc, m, transport))
}

/**
 * The one predicate for "is this a custom service method?".
 * Used by both factories to decide what to copy onto the service, and by the
 * manifest/openapi plugins to decide what to advertise.
 */
export function isCustomMethod(key: string, value: unknown): boolean {
  return typeof value === 'function'
    && !SERVICE_OPTION_KEYS.has(key)
    && !SERVICE_RUNTIME_KEYS.has(key)
}

/**
 * Custom method names found by SCANNING own keys — the fallback rule, not the
 * table. `customMethodNames` is what a built service answers with.
 */
export function scanCustomMethods(obj: object): string[] {
  return Object.keys(obj).filter(
    k => isCustomMethod(k, (obj as Record<string, unknown>)[k])
  )
}

/**
 * What `buildBase` hands back — the generated CRUD, the merged hook map and
 * the metadata `buildService` reads, and nothing else. It is not a service
 * definition: a file exports `createService(def)`, never a spread of this.
 */
export type BaseServiceDefinition =
  Required<Pick<ServiceDefinition,
    'find' | 'get' | 'aggregate' | 'create' | 'update' | 'patch' | 'remove' | 'restore' | 'declaredFields' | 'hooks'>> & {
    _meta:     { softDelete: string | null; cache: boolean; idField: string }
    _schemas?: { create: unknown; patch: unknown }
  }

export function buildBase(
  opts: BaseServiceOptions
): BaseServiceDefinition {

  // ── Single CRUD code path ─────────────────────────────────────────────
  // DELEGATES to createLitestoneBase — one implementation, one query dialect —
  // and adapts plain db clients to the litestone table surface where needed
  // (see adaptPlainClient).
  //
  //   • allowBulk defaults to FALSE here (explicit opt-in for bulk writes),
  //     while createLitestoneBase's own default is true.
  //   • The db() thunk is honored per call: `$.db` is seeded from
  //     it unless a request-scoped client is already there (withLitestoneDb
  //     always wins).

  const { model, name, hooks, db, paginate, allowBulk, bulkMax, idField, softDelete, cache, schema, methodGates, methodClaims, inputMethods, ownMethods } = opts

  const base = model === null ? overNoModel(name) : createLitestoneBase({
    model,
    idField,
    softDelete,
    ...(paginate !== undefined ? { paginate } : {}),
    allowBulk: allowBulk ?? false,
    ...(bulkMax !== undefined ? { bulkMax } : {}),
  })

  type Method = (ctx: ServiceContext) => Promise<unknown>
  const withDb = (fn: Method): Method => (ctx) => {
    if (!callDb(ctx)) {
      // Resolution order: explicit db() thunk → the app's database.
      // (A client already set — e.g. by withLitestoneDb — always wins.)
      const source = db ? db() : (ctx.app as { db?: unknown } | undefined)?.db
      if (!source) {
        throw new Error(
          `Service base for model '${model}': no database available — ` +
          `pass db: () => client, or createApp({ db })`
        )
      }

      // Reaching app.db for a Litestone client means per-request scoping never
      // ran. That used to fall through silently and hand the service the ROOT
      // client: policies then compared against a null auth() and matched
      // nothing, so the service returned empty results and looked broken rather
      // than misconfigured.
      //
      // createApp({ db }) installs the scoping automatically, so there is no
      // longer a legitimate way to arrive here with a Litestone client.
      if (typeof (source as { $setAuth?: unknown }).$setAuth === 'function') {
        throw new Error(
          `Service base for model '${model}': reached app.db without request scoping. ` +
          `A Litestone client must be scoped per request or row policies see no auth. ` +
          `Pass the client as createApp({ db }) — it installs the scoping hook — ` +
          `or add withLitestoneDb(db) to your app around hooks.`
        )
      }

      setCallDb(ctx, adaptPlainClient(source))
    }
    return fn(ctx)
  }

  // Schema validation, derived rather than declared.
  //
  // When the resolved client is a Litestone client it carries its own parsed
  // schema, so the field rules already exist — @length, @email, @gte. These
  // hooks read them at call time and reject bad input with a 400 naming the
  // field, instead of letting it reach the database and surface as a driver
  // error. A non-Litestone client resolves to no schema and they no-op.
  //
  // Everything is lazy because the client is not known when this service module
  // is imported.
  //
  // The derived layer is in two phases and the split is the ordering rule
  // (`FJS-403`):
  //
  //   gateAuth (around)  →  the app's before hooks  →  autoValidate/Filter/Sort
  //
  // `gateAuth` is an AROUND hook because that is the only position that leads
  // everything. It used to be a per-method before hook appended after the app's,
  // so the run order was `<app hooks> → gateAuth → autoValidate` and an app rule
  // that read the database read it for strangers: on `example`, an
  // unauthenticated POST naming a customer that does not exist answered 400
  // `That customer is no longer on file` and the same request naming a real one
  // answered 401 — an existence oracle over a gated table, spelled out. Leading
  // the per-method list is not enough either: `resolvePipelines` runs
  // `before.all` ahead of `before.<method>`, so a service declaring
  // `before: { all: [...] }` would keep the hole. An around hook wraps every
  // before hook there is, and a service-level one sits inside the app-level
  // `withLitestoneDb` that scopes the client the gate reads.
  //
  // The validators still trail, and for the reason the whole layer used to: a
  // before/create hook shapes `ctx.data`, and it is the SHAPED payload that must
  // satisfy the validator. An app rule that needs the coerced payload — or a
  // caller the gate has already graded — belongs in `validated:`, which runs
  // after this half.
  //
  // Auth is derived from the model's @@gate, per operation, so a model
  // declaring `@@gate(0.4)` has public reads and authenticated writes with no
  // service-level declaration at all.
  //
  // Marked as they are built, so EVERY branch of the merge below emits marked
  // hooks — an unmarked one is invisible to the dedupe and installs itself a
  // second time.
  const derived = (...fns: Hook[]): Hook[] => fns.map(markDerived)
  // A declared input replaces the row validator on its verb; the filter and
  // sort hooks are not validators and stay.
  const rowValidator = (method: string, mode: 'create' | 'patch'): Hook[] =>
    inputMethods?.includes(method) ? [] : derived(autoValidate(model as string | undefined, mode, ownMethods?.includes(method)))

  // The per-method levels a `methods:` list declares. The floor `gateAuthAround`
  // derives needs no declaration; this is only what sits above it.
  const levels = methodGates ?? {}
  refuseModelCrudGates(levels, model, name ?? model ?? 'service')
  const claims = methodClaims ?? {}
  const gateHook = markDerived(gateAuthAround(model, levels, claims))

  // Over no model the gate is the whole derived layer: every other hook here
  // resolves a model from the service's name, which is what `null` refuses.
  const derivedHooks: HookMap = model === null ? { around: { all: [gateHook] } } : {
    around: { all: [gateHook] },
    before: {
      find:   derived(autoFilter(model), autoSort(model)),
      get:    derived(autoFilter(model)),
      // The same filter and NOT the same sort. `autoFilter` is what puts a
      // hook's narrowing on ctx.query, which `parseAggregate` merges into the
      // where — without it an aggregate answers over rows the same caller's
      // find cannot see. `autoSort` grades a COLUMN order by; a groupBy sorts
      // by group keys and aggregates, which litestone validates itself.
      aggregate: derived(autoFilter(model)),
      create: rowValidator('create', 'create'),
      patch:  rowValidator('patch', 'patch'),
      // `'patch'` and not `'create'` (`FJS-663`, ruled `FJS-D179`). The create
      // document omits `@version`, so a create-mode validator STRIPPED the
      // version a PUT carried and the Data boundary then refused the write for
      // not carrying one — `FJS-335` exactly, one method along, and it made
      // every PUT to a versioned model a 400 naming the field the request had
      // just sent. What create mode bought was requiredness, which the write
      // does not honor: `table.update` merges, so demanding a field that will
      // not be replaced enforces a discipline nothing delivers.
      update: rowValidator('update', 'patch'),
    },
  }

  // A hook map reaching here may already carry this layer. Appending
  // unconditionally ran the gate and the validator twice on every request
  // (`FJS-231`). Skip a derived hook whose name is already present among the
  // MARKED hooks — a user hook of the same name is not one of ours and does not
  // suppress it.
  const alreadyDerived = (list: unknown[] | undefined, name: string) =>
    (list ?? []).some(h => isDerivedHook(h) && (h as Function).name === name)

  const mergedHooks: HookMap = hooks
    ? {
        ...hooks,
        around: (() => {
          const out: Record<string, unknown[]> = { ...(hooks.around as Record<string, unknown[]> ?? {}) }
          // Prepended, not appended: an app's own around hook may open a
          // resource, and the gate has to refuse before it does.
          out.all = alreadyDerived(out.all, 'gateAuth')
            ? out.all!
            : [gateHook, ...(out.all ?? [])]
          return out
        })() as HookMap['around'],
        before: (() => {
          const out: Record<string, unknown[]> = { ...(hooks.before as Record<string, unknown[]> ?? {}) }
          // Over no model the layer is the gate alone, and has no `before`.
          for (const [method, fns] of Object.entries(derivedHooks.before ?? {})) {
            out[method] = [
              ...(out[method] ?? []),
              ...(fns as Hook[]).filter(h => !alreadyDerived(out[method], h.name)),
            ]
          }
          return out
        })() as HookMap['before'],
      }
    : derivedHooks

  // An explicit schema replaces the derived validator for create/patch.
  let explicitSchemas: { create: unknown; patch: unknown } | null = null
  if (schema) {
    // `model` may be omitted (resolved per-request from the service name), so
    // fall back to `name` here — an explicit schema is compiled once, up front,
    // and has no ctx to read.
    const accessor = model ?? name
    const defsKey =
      schema.$defs[name ?? '']         ? (name as string) :
      (accessor && schema.$defs[accessor]) ? accessor :
      accessor                         ? resolveDefsKey(schema, accessor)
                                       : null

    if (defsKey) {
      try {
        const create = createSchema(jsonSchemaToJunctionSchema(defsKey, schema, 'create'))
        const patch  = createSchema(jsonSchemaToJunctionSchema(defsKey, schema, 'update'))
        // Replaces the DERIVED validator and nothing else: the app's own before
        // hooks stay, and lead it (`FJS-D124`). Over no model with no hooks the
        // merged map has no `before` yet.
        const before = (mergedHooks.before ??= {}) as Record<string, unknown[]>
        const own = (method: string) => (before[method] ?? []).filter(h => !isDerivedHook(h))
        if (!inputMethods?.includes('create')) before.create = [...own('create'), create.hook()]
        if (!inputMethods?.includes('patch'))  before.patch  = [...own('patch'), patch.hook()]
        explicitSchemas = { create, patch }
      } catch (err) {
        console.warn(
          `[Junction] service '${name ?? model}': the supplied schema has no usable ` +
          `definition for '${defsKey}' (${(err as Error).message}). Falling back to ` +
          `the schema derived from the database client.`
        )
      }
    } else {
      console.warn(
        `[Junction] service '${name ?? model}': the supplied schema has no definition ` +
        `matching '${model}'. Falling back to the schema derived from the database client.`
      )
    }
  }

  return {
    // Marked so _callService skips the unread watchers (FJS-3754). Not
    // aggregate: parseAggregate reads two directives, so its watch can fire.
    find:      markDerived(withDb(base.find)),
    get:       markDerived(withDb(base.get)),
    aggregate: withDb(base.aggregate as Method),
    create:  withDb(base.create),
    update:  withDb(base.update),
    patch:   withDb(base.patch),
    remove:  withDb(base.remove),
    restore: withDb(base.restore as Method),
    declaredFields: withDb(base.declaredFields as Method),
    hooks: mergedHooks,
    ...(explicitSchemas ? { _schemas: explicitSchemas } : {}),
    // Consumed by the devtools/manifest plugins, which read service metadata.
    _meta: {
      softDelete: softDelete ?? null,
      cache:      !!cache,
      idField:    idField ?? 'id',
    },
  // Two-step because this literal is a service DEFINITION on its way into
  // buildService, not a built Service: it carries no `_methods` and no
  // `pipelines`, and those are what buildService adds. A one-step
  // assertion claims an overlap the compiler is right to refuse.
  } as unknown as BaseServiceDefinition
}

// ─── Plain-client adapter ─────────────────────────────────────────────────
// A service's documented db contract is a plain object of tables
// exposing findMany/count/findUnique/create/update/updateMany/delete/
// deleteMany. createLitestoneBase codes against the richer litestone table
// surface (findManyAndCount, remove/removeMany, $setAuth on the client).
// Real litestone clients pass through untouched; plain clients get a thin
// per-table adapter that fills the gaps.

function adaptPlainClient(client: unknown): unknown {
  const c = client as Record<string, unknown> & { $setAuth?: unknown }
  if (!c || typeof c !== 'object') return client
  if (typeof c.$setAuth === 'function') return client   // real litestone client

  const tableCache = new Map<PropertyKey, unknown>()
  return new Proxy(c, {
    get(target, prop) {
      const val = (target as Record<PropertyKey, unknown>)[prop]
      if (!val || typeof val !== 'object') return val
      let adapted = tableCache.get(prop)
      if (!adapted) {
        adapted = adaptPlainTable(val as Record<string, (...a: unknown[]) => Promise<unknown>>)
        tableCache.set(prop, adapted)
      }
      return adapted
    },
  })
}

function adaptPlainTable(t: Record<string, (...a: unknown[]) => Promise<unknown>>) {
  return {
    ...t,
    findManyAndCount: t.findManyAndCount ?? (async (args: Record<string, unknown> = {}) => {
      const { where, limit, offset, orderBy, select, include } = args as {
        where?: unknown; limit?: number; offset?: number
        orderBy?: unknown; select?: unknown; include?: unknown
      }
      const q: Record<string, unknown> = { where, take: limit, skip: offset }
      if (orderBy) q.orderBy = orderBy
      if (select)  q.select  = select
      if (include) q.include = include
      const [rows, total] = await Promise.all([
        t.findMany(q),
        t.count({ where }),
      ])
      return { rows, total }
    }),
    remove:     t.remove     ?? t.delete,
    removeMany: t.removeMany ?? t.deleteMany,
  }
}

// ─── Service factory ──────────────────────────────────────────────────────
// Composes base + custom overrides + hooks into a full Service.

export interface ServiceDefinition {
  /**
   * Service name — the URL segment, and the key in the registry.
   *
   * OPTIONAL when the service is autoloaded: the loader derives it from the
   * filename ('leads.service.ts' → 'leads') and assigns it after construction.
   * Required for a service you register by hand, which has no filename to
   * derive from.
   */
  name?:      string

  /**
   * Litestone accessor — `'user'` for `model User`.
   *
   * OPTIONAL: omitted, it resolves per call from the service name, so `createService({ name: 'leads' })` reaches
   * `model Lead` and `createService({})` in leads.service.ts does too. `null`
   * is a service over no model, whatever its name reaches.
   */
  model?:     string | null
  db?:        () => unknown
  /** Omitted, the app's `config.paginate`, else `{ default: 20, max: 100 }`. */
  paginate?:  PageBounds
  allowBulk?: boolean
  bulkMax?:   number

  /**
   * Query keys this service owns, which are NOT filters.
   *
   *   createService({ model: 'servers', reservedQuery: ['workspace_id'] })
   *   GET /servers?workspace_id=ws_7&status=live
   *     → ctx.reserved = { workspace_id: 'ws_7' }
   *     → ctx.query    = { status: 'live' }
   *
   * `$`-names are directives (Invariant 10) and everything else is graded
   * against the model's columns, so a service had no third answer: a documented
   * `?workspace_id=` fallback was refused by `autoFilter` with a 400 naming it,
   * before the hook that reads it ever ran, and the app could not fix it from
   * its own side either.
   *
   * The keys are moved off `ctx.query` in `callService`, before the pipeline —
   * so every hook, derived or the app's own, sees a query that is columns
   * alone, and every method sees the reservation in one place.
   *
   * A `$`-name is refused here, at construction, because that one is decidable
   * without a client: `$` is transport syntax and the directive table owns it.
   * A name that is also a COLUMN is refused on first use instead — the client
   * is not known when a service module is imported, so there is nothing to ask
   * at construction. It is refused rather than resolved because the two
   * readings cannot both be right, and picking one silently is how a filter
   * stops filtering.
   */
  reservedQuery?: readonly string[]

  /**
   * Narrow what this service answers. Absent = everything.
   *
   *   methods: ['find', 'get']                     an allow-list
   *   methods: 'readOnly'                          shorthand for the above
   *   methods: ['find', 'get', 'create', 'approve'] CRUD and custom together
   *
   * A method left out answers **405**, on every transport and to an in-process
   * `app.service(name).create()` alike. A name the service does not have throws
   * at construction rather than silently blocking the one you meant.
   *
   * Without this a `createService({ model })` answers every verb through the
   * base *with validation*, so a well-formed payload is written — an admin
   * could forge a row into an append-only audit trail. Opt-out safety, no
   * warning; this is the opt-in.
   */
  methods?:   MethodSelection

  /**
   * The API-key scope every method of this service requires (`FJS-D916`).
   *
   *   scope: 'clock'                                  every method
   *   scope: { read: 'clock:read', write: 'clock:write' }   split as `isReadMethod` splits
   *
   * A key issued with scopes is refused, 403, at any method whose scope it does
   * not hold, and at any method that states none: an unscoped key would
   * otherwise carry its issuer's whole standing past every service nobody
   * thought to narrow. A `methods:` entry's own `scope:` overrides this. The
   * names are the app's; a key issued with no scopes is held to none of them.
   */
  scope?:     ServiceScope

  /**
   * Broadcast this service's mutations to a WebSocket channel.
   *
   *   channel: 'posts'                              a channel name
   *   channel: (row, ctx) => app.channel(`w:${row.workspaceId}`)  dynamic target;
   *                                                 ctx is null outside a service call
   *   channel: false                                declared opt-out
   *
   * Replaces the three-step wiring this used to require — import announce(),
   * build the hook, attach it per write method (and remember `after: { all }`
   * would broadcast every READ to every socket).
   *
   * Off unless declared. `fli make:*` scaffolds declare it, so a generated app
   * is live out of the box — the same split Feathers has between its core
   * (publishes nothing without a publisher) and its generator (writes one).
   */
  channel?:   ChannelDeclaration

  /**
   * Run every mutating method inside one database transaction that spans the
   * WHOLE pipeline — before hooks, the method, and the after hooks.
   *
   *   transactional: true                every mutating method
   *   transactional: ['create', 'pay']   these, named
   *
   * So an `after` hook that throws rolls the write back, instead of leaving a
   * committed row behind a rejected response. Requires a Litestone client on
   * `$.db`; a service declaring it without one throws by name rather
   * than quietly doing nothing.
   *
   * **It does not make side effects atomic.** An email an earlier `after` hook
   * already sent stays sent — a transaction rolls back rows, not SMTP. Turning
   * the effect into a row is what makes it coverable (`FJS-089`).
   *
   * **Cost:** `BEGIN IMMEDIATE` holds SQLite's single write lock for the whole
   * pipeline, `after` hooks included, so an `after` hook doing network I/O
   * serializes every write in the app behind it. Off by default for that reason.
   */
  transactional?: TransactionalDeclaration

  /**
   * Enable response caching for read methods (find, get).
   * Writes (create, patch, remove) automatically bust all keys for this service.
   *
   * @example
   * cache: true                           // 30s TTL, auto auth- and tenant-scoped
   * cache: { ttl: '2 minutes' }           // custom TTL (uses parseTtl format)
   * cache: { keyBy: (ctx) => ctx.id }     // custom key; still tenant-scoped
   * cache: { shared: true }               // one entry for every tenant
   */
  cache?: CacheDeclaration

  // CRUD method overrides
  find?:      (ctx: ServiceContext) => Promise<unknown>
  get?:       (ctx: ServiceContext) => Promise<unknown>
  create?:    (ctx: ServiceContext) => Promise<unknown>
  update?:    (ctx: ServiceContext) => Promise<unknown>
  patch?:     (ctx: ServiceContext) => Promise<unknown>
  remove?:    (ctx: ServiceContext) => Promise<unknown>
  restore?:   (ctx: ServiceContext) => Promise<unknown>
  declaredFields?: (ctx: ServiceContext) => Promise<unknown>
  aggregate?: (ctx: ServiceContext) => Promise<unknown>

  // Custom methods — defined directly alongside CRUD methods
  // e.g. { name: 'servers', reboot: async (ctx) => { ... } }
  // Hook config uses the method name as key: hooks: { before: { reboot: [...] } }
  [method: string]: ServiceDefinitionValue

  hooks?:     HookMap
}

// ── Bypass wrapper — emits lightweight telemetry for _find/_get etc. ───────
function makeBypass(
  serviceName: string,
  method:      string,
  fn:          (ctx: ServiceContext) => Promise<unknown>
): (ctx: ServiceContext) => Promise<unknown> {
  return async (ctx: ServiceContext) => {
    const start     = Date.now()
    const rawTelemetry = ctx.app?.telemetry
    const telemetry = telemetryEnabled(rawTelemetry) ? rawTelemetry : undefined
    try {
      refuseNarrowedBulk(ctx, sentDirectives(ctx))
      return await fn(ctx)
    } finally {
      if (telemetry) {
        telemetry.emit('junction.call.end', {
          telemetryId: undefined,   // no pipeline correlation for bypass calls
          service:     serviceName,
          method,
          transport:   ctx.transport ?? 'internal',
          userId:      ctx.user?.id ?? null,
          id:          ctx.id,
          durationMs:  Date.now() - start,
          status:      ctx.error ? 'error' : 'ok',
        } satisfies TelemetryEvent)
      }
    }
  }
}

// The hooks the FRAMEWORK installs on a model-backed service, by name.
// Exported because two tests asserted on the total length of a compiled
// `before` list and broke the day a second derived hook appeared — the count is
// a framework detail a test about USER hooks does not own. Filter by this.
// The framework's own before-hooks, BY NAME — for tests filtering them out of a
// telemetry waterfall, which carries a hook's name and not the function. Name
// matching is what it can do and it is not sound: an app hook called
// `autoFilter` reads as derived here. `isDerivedHook(fn)` is the identity-based
// answer and is what anything holding the function should ask.
export const DERIVED_HOOKS = new Set(['gateAuth', 'autoValidate', 'validateInput', 'autoFilter', 'autoSort'])

// Stamped on a service buildService has already built. Non-enumerable, so a
// spread does NOT carry it — which is the correct answer: `{...svc}` is a copy
// of the fields, not a built service, and the loader has to be able to tell.
const BUILT = Symbol.for('junction.service')

// Where a built service keeps the step that re-resolves its method table with
// the moves its model declares. A symbol, so no spread carries it onto a
// definition and no scan mistakes it for a method.
const SERVE_MOVES = Symbol.for('junction.serveMoves')

/**
 * Serve every `@@transitions` move the service's model declares as a method
 * named for the move (`FJS-1255`). Called by the registry, the first place a
 * built service and the app's parsed schema meet. Idempotent; a no-op for an
 * object createService did not build, and for a model with no machine.
 */
export function serveDeclaredTransitions(svc: object, schema: unknown): void {
  const serve = (svc as { [SERVE_MOVES]?: (schema: unknown) => void })[SERVE_MOVES]
  if (typeof serve === 'function' && schema) serve(schema)
}

/** Has buildService already built this? */
export function isBuiltService(value: unknown): boolean {
  return !!value && typeof value === 'object' && (value as Record<symbol, unknown>)[BUILT] === true
}

/**
 * State a service. Returns the definition it is handed — a service file
 * `export default`s it, and the registry builds it (`FJS-D1079`):
 *
 *   export default createService({ model: 'Post', async publish(ctx) { … } })
 *
 * Nothing is built here, so a definition is inert data: importing a service
 * file runs no hook setup and reads no app, and one definition registered on
 * two apps is two services. A method reaches the app through `ctx.app`.
 */
export function createService(def: ServiceDefinition): ServiceDefinition {
  return def
}

/**
 * The registry's builder — composes the definition's hooks, the derived layer
 * and the CRUD base into a `Service`. An app never calls it; `register()` does.
 */
export function buildService(def: ServiceDefinition): Service {
  // Idempotent, the way Feathers' wrapService is. Building twice would re-run
  // buildBase and rebuild the hook state around an object that already has one.
  if (isBuiltService(def)) return def as unknown as Service


  // db is optional — the base falls back to ctx.app.db at call time, so
  // `{ name: 'posts', model: 'posts' }` is a complete service.
  //
  // def.hooks is forwarded so buildBase can merge the model's derived
  // hooks (gateAuth from @@gate, autoValidate from field rules) after the
  // user's — the returned base.hooks carries both. Reading def.hooks here
  // instead used to silently drop the derived layer on the direct
  // createService({ model }) path: gates and validation then surfaced as raw
  // driver errors (500) instead of 401/400 pre-checks.
  // EVERY base option must be forwarded. This list used to stop at `hooks`,
  // silently dropping idField, softDelete and schema — so
  // `{ model, softDelete: 'deleted_at' }` HARD DELETED rows. Keep this in sync with
  // SERVICE_OPTION_KEYS; nothing here may be dropped on the way through.
  //
  // `model` is OPTIONAL: the accessor resolves per call from
  // `model ?? ctx.service`, so the base is built unconditionally —
  // `createService({})` in leads.service.ts is a complete service.
  //
  // A service with no model at all (custom methods only) is unaffected: the
  // derived hooks no-op when the accessor resolves to nothing (gateAuth reads
  // null levels and grades only a declared `gate:`, autoValidate finds no
  // definition), and calling the unused CRUD
  // methods now fails with the base's diagnostic — which names the spellings
  // tried and what the client actually has — instead of a bare sentence.
  assertMethodSelection(def.methods, (def.name as string) ?? '(unnamed)')
  const declaredGates  = collectMethodGates(def.methods, (def.name as string) ?? '(unnamed)')
  const declaredClaims = collectMethodClaims(def.methods, (def.name as string) ?? '(unnamed)')
  const declaredClasses = collectMethodClasses(def.methods, (def.name as string) ?? '(unnamed)')
  const declaredReads  = collectReadMethods(def.methods, (def.name as string) ?? '(unnamed)')
  const declaredStreams = collectStreamMethods(def.methods, (def.name as string) ?? '(unnamed)')
  const declaredUnlogged = collectUnloggedMethods(def.methods, (def.name as string) ?? '(unnamed)')
  const declaredTransports = collectMethodTransports(def.methods, (def.name as string) ?? '(unnamed)')
  const methodInputs   = collectMethodInputs(def.methods, (def.name as string) ?? '(unnamed)', def)
  const base = buildBase({
    inputMethods: Object.keys(methodInputs),
    ownMethods:   ['create', 'patch', 'update'].filter(m => typeof def[m] === 'function'),
    model:      def.model,
    name:       def.name,
    db:         def.db,
    paginate:   def.paginate,
    allowBulk:  def.allowBulk,
    bulkMax:    def.bulkMax,
    idField:    def.idField    as string | undefined,
    softDelete: def.softDelete as string | undefined,
    schema:     def.schema     as import('./litestone.ts').LitestoneJsonSchema | undefined,
    hooks:      def.hooks,
    cache:      def.cache,
    // The GATES only, never the methods list: the base carries none of the
    // custom functions, so handing it `methods:` makes it refuse every name the
    // outer definition owns. What it needs is the levels, for the hook it
    // builds — without them the declaration parsed, was reported, and enforced
    // nothing.
    methodGates: declaredGates,
    methodClaims: declaredClaims,
  })
  const baseHooks = (base as unknown as { hooks?: HookMap }).hooks

  // Reserved query keys, normalized once. A `$`-name is the one collision
  // decidable with no client: `$` is transport syntax and the directive table
  // owns every name under it (Invariant 10), so reserving one would put two
  // owners on a single spelling. The COLUMN collision is checked on first use
  // instead — there is no client here to ask.
  const reservedQuery: readonly string[] = Object.freeze([...new Set(
    ((def.reservedQuery ?? []) as readonly string[])
      .map(k => {
        if (typeof k !== 'string' || !k.trim())
          throw new Error(`createService(${def.name ?? '?'}): reservedQuery takes non-empty strings`)
        if (k.startsWith('$')) throw new Error(
          `createService(${def.name ?? '?'}): cannot reserve '${k}' — a $-name is a directive, ` +
          `and @frontierjs/toolbelt/directives is its one owner. Reserve a name without the $.`)
        return k
      }))])

  // `def.name` is optional in the type because the autoloader assigns it after
  // construction ('leads.service.ts' → 'leads'). Everything below that needs a
  // string reads this. A hand-registered service without a name is the one case
  // this cannot cover — the registry would key it on undefined — so the loader
  // fills it in before register() is reached.
  const defName = def.name as string

  const hookMaps: HookMap[] = []

  // ── Cache hook injection ──────────────────────────────────────────────────
  // checkCache goes last of `validated`, in pipelinesFor: a hook that scopes or
  // refuses a read must run on a warm cache too, one `hooks()` added later included.
  // The rest are pushed here:
  //   after  pipeline: [...userAfterHooks, storeResult]  — stores final result
  //   after  pipeline: [...userAfterHooks, bustCache]    — busts after all transforms
  // callService busts again (`_bustCache`), since it sees every way a write ends.
  let cacheHooks: ReturnType<typeof buildCacheHooks> | null = null
  if (def.cache) {
    cacheHooks = buildCacheHooks(defName, def.cache)
  }

  if (def.hooks) {
    // An anonymous hook shows as 'anonymous' in the telemetry waterfall, which
    // is worth saying — once. It used to print a full sentence per PHASE per
    // METHOD, so a service with one inline hook on `all` and five methods
    // produced five identical lines, and an app produced dozens before it had
    // served anything. That is a style note competing with real warnings for the
    // same scrollback.
    //
    // Now: one line per service, naming the positions, and only under DEBUG=1.
    // Nothing is lost — the count and the positions are what a person acts on,
    // and the advice is the same for all of them.
    if (isDiagnosticMode()) {
      const positions: string[] = []
      for (const phase of ['before', 'after', 'around', 'error'] as const) {
        const phaseHooks = def.hooks[phase]
        if (!phaseHooks) continue
        for (const [method, hooks] of Object.entries(phaseHooks)) {
          if (!Array.isArray(hooks)) continue
          for (const hook of hooks)
            if (typeof hook === 'function' && !hook.name) positions.push(`${phase}.${method}`)
        }
      }
      if (positions.length)
        diagnostic(
          `[Junction] ${positions.length} anonymous hook(s) on ${def.name} ` +
          `(${positions.join(', ')}) — name them for telemetry`
        )
    }
  }
  // base.hooks already contains def.hooks merged with the derived hooks —
  // push it (not def.hooks) so both layers survive. The `?? def.hooks` is a
  // belt-and-braces fallback: buildBase always returns a hooks map.
  const effectiveHooks = baseHooks ?? def.hooks
  if (effectiveHooks) hookMaps.push(effectiveHooks)

  // The declared inputs, one derived before-hook each. Pushed AFTER the user's
  // layer for the same reason the model-derived hooks are: a before hook may
  // still shape ctx.data, and it is the shaped payload that must satisfy the
  // declaration. On a CRUD name the base left autoValidate out, so this is the
  // only validator the verb has.
  const inputEntries = Object.entries(methodInputs)
  if (inputEntries.length) {
    hookMaps.push({
      before: Object.fromEntries(inputEntries.map(([method, type]) =>
        [method, [markDerived(validateInput(type, defName ?? '(unnamed)', method))]])),
    })
  }

  // Pushed LAST of the service's own layers so it is the innermost service-level
  // around hook — outside every before/after hook it must cover, inside the
  // app-level withLitestoneDb that scopes the client it opens the transaction on.
  if (def.transactional !== undefined && def.transactional !== false) {
    hookMaps.push({ around: { all: [transactionScopeHook(defName ?? '(unnamed)', def.transactional)] } })
  }

  if (cacheHooks) {
    // Push after-cache hooks LAST — storeResult sees the fully transformed result
    hookMaps.push({
      after: {
        find:   [cacheHooks.storeResult],
        get:    [cacheHooks.storeResult],
        create: [cacheHooks.bustCache],
        update: [cacheHooks.bustCache],
        patch:  [cacheHooks.bustCache],
        remove: [cacheHooks.bustCache],
      },
    })
  }

  let mergedMap = mergeHookMaps(...hookMaps)

  // ── The pipeline, and its one owner ───────────────────────────────────────
  //
  // Memoized on BOTH inputs: the app's hook map by identity, and the service's
  // own by a version that `hooks()` bumps. That is what makes staleness
  // impossible rather than remembered — there used to be a `_compiledPipelines`
  // cache with four writers, a hand invalidation, a registry that monkey-patched
  // `hooks()` to recompile, and a three-way ladder in callService where the
  // cache beat the app hooks the transport had just handed over. A stale entry
  // was therefore a wrong answer, not a slow one.
  //
  // `app.hooks()` REASSIGNS app._appHooks to a fresh map rather than mutating
  // it, so identity is a sound key. Anything that starts mutating it in place
  // silently defeats this.
  let hookVersion = 0
  let memoKey:     HookMap | null = null
  let memoVersion  = -1
  let memo:        Record<string, ResolvedPipeline> | null = null

  function pipelinesFor(appHooks?: HookMap | null): Record<string, ResolvedPipeline> {
    const key = appHooks ?? null
    if (memo && memoVersion === hookVersion && memoKey === key) return memo
    memoKey     = key
    memoVersion = hookVersion
    memo = resolvePipelines(key ? mergeHookMaps(key, mergedMap) : mergedMap)
    if (cacheHooks) for (const read of ['find', 'get']) memo[read]!.validated.push(cacheHooks.checkCache)
    refuseDoubleBroadcast(defName, def.channel as ChannelDeclaration | undefined, memo)
    return memo
  }

  const service: Service = {
    name:  defName,
    model: def.model === null ? null : def.model ?? def.name,
    // Seeded empty and REPLACED below, once collectCustomMethods has resolved the
    // table off the built object. Declared here because Service requires it and
    // a literal that omits it is not one.
    _customMethods: {},
    // Carried through so callService can find it after the pipeline. Reserved
    // in SERVICE_OPTION_KEYS, so a function form never becomes a custom method.
    ...(def.channel !== undefined ? { channel: def.channel as ChannelDeclaration } : {}),
    ...(cacheHooks ? { _bustCache: cacheHooks.bustCache as (ctx: ServiceContext) => void } : {}),
    // Same reason: declared, honored internally, but previously not carried
    // onto the built service, so anything reading it back saw undefined.
    allowBulk: def.allowBulk ?? false,
    bulkMax:   def.bulkMax   ?? 1000,
    ...(def.idField !== undefined ? { idField: def.idField as string } : {}),
    ...(def.model === null || def.paginate === undefined ? {} : { paginate: def.paginate }),
    ...(reservedQuery.length ? { reservedQuery } : {}),

    find:    def.find    ?? base.find,
    get:     def.get     ?? base.get,
    aggregate: def.aggregate ?? base.aggregate,
    create:  def.create  ?? base.create,
    update:  def.update  ?? base.update,
    patch:   def.patch   ?? base.patch,
    remove:  def.remove  ?? base.remove,
    restore: def.restore ?? base.restore,
    declaredFields: def.declaredFields ?? base.declaredFields,

    // ── Hook-bypass methods ────────────────────────────────────────────────────
    // Direct method access — skips the hook pipeline entirely.
    // Emits a lightweight junction.call.end on app.telemetry (no start, no hooks).
    _find:    makeBypass(defName, 'find',    def.find    ?? base.find),
    _get:     makeBypass(defName, 'get',     def.get     ?? base.get),
    _aggregate: makeBypass(defName, 'aggregate', (def.aggregate ?? base.aggregate) as (ctx: ServiceContext) => Promise<unknown>),
    _create:  makeBypass(defName, 'create',  def.create  ?? base.create),
    _update:  makeBypass(defName, 'update',  def.update  ?? base.update),
    _patch:   makeBypass(defName, 'patch',   def.patch   ?? base.patch),
    _remove:  makeBypass(defName, 'remove',  def.remove  ?? base.remove),
    _restore: makeBypass(defName, 'restore', (def.restore ?? base.restore) as (ctx: ServiceContext) => Promise<unknown>),

    // Push, merge, bump. One merge and no resolve — the resolve happens on the
    // next read, for whichever app hooks that read carries. Nothing here has to
    // remember to invalidate anything.
    hooks(map: HookMap): void {
      hookMaps.push(map)
      mergedMap        = mergeHookMaps(...hookMaps)
      service._hookMap = mergedMap
      hookVersion++
    },

    pipelines: pipelinesFor,

    describe(): ServiceDescription {
      const meta = ((service as unknown as { _meta?: Record<string, unknown> })._meta) ?? {}
      const schemas = (service as unknown as { _schemas?: { create?: unknown; patch?: unknown } })._schemas
      return {
        name:       service.name,
        model:      serviceAccessor(service),
        customMethods: customMethodNames(service),
        // Policy applied: advertising a verb the service answers 405 to is
        // worse than not advertising it, because a generated client calls it.
        methods:    allowedMethodNames(service),
        allowBulk:  !!service.allowBulk,
        bulkMax:    service.bulkMax ?? 1000,
        reservedQuery: [...(service.reservedQuery ?? [])],
        softDelete: (meta.softDelete as string | null) ?? null,
        cache:      !!meta.cache,
        idField:    (meta.idField as string) ?? 'id',
        transactional: [...(service._transactional ?? [])],
        inputs:        { ...(service._inputs ?? {}) },
        outputs:       { ...(service._outputs ?? {}) },
        methodGates:   { ...(service._methodGates ?? {}) },
        methodClasses: { ...(service._methodClasses ?? {}) },
        methodClaims:  Object.fromEntries(Object.entries(service._methodClaims ?? {}).map(([k, v]) => [k, [...v]])),
        readMethods:   [...(service._readMethods ?? [])],
        streamMethods: [...(service._streamMethods ?? [])],
        platformMethods: [...(service._platformMethods ?? [])],
        answers:       { ...(service._answers ?? {}) },
        transports:    Object.fromEntries(Object.entries(service._methodTransports ?? {}).map(([k, v]) => [k, [...v]])),
        scopes:      Object.fromEntries(allowedMethodNames(service)
          .map(m => [m, requiredScope(service, m)] as const)
          .filter((e): e is readonly [string, string | false] => e[1] !== undefined)),
        channel:    describeChannel(service.channel as ChannelDeclaration | undefined),
        hooks:      service._hookMap,
        ...(schemas ? { schemas } : {}),
      }
    },

    _hookMap: mergedMap,

    // Metadata buildBase computes. Not copied through, /manifest reports
    // softDelete:false / idField:'id' for every service regardless of its
    // config, and the openapi plugin never sees an explicit schema.
    ...(() => {
      const b = base as unknown as Record<string, unknown>
      return {
        ...(b._meta    !== undefined ? { _meta:    b._meta }    : {}),
        ...(b._schemas !== undefined ? { _schemas: b._schemas } : {}),
      }
    })(),
  }

  // The custom methods, resolved. A base reached through the loader's spread has
  // already built its own table and put it on `def`; taking that over rescanning
  // matters because by then `def` also carries CRUD, the bypass twins and
  // `_meta`, and the scan would have to be right about all of them again.
  // One sink for both graders — `collectCustomMethods` for a name that cannot
  // be a method, `resolveMethodSelection` for one this service cannot answer.
  //
  // A FUNCTION because it runs twice. The moves a model's `@@transitions`
  // declares are methods of this service too (`FJS-1255`), and the schema that
  // names them is not known here — a service module is imported before any
  // client exists. The registry knows it, and hands it to `serveDeclaredTransitions`
  // at register(), which re-resolves this whole table with the moves as one
  // more SOURCE. Everything downstream — dispatch, the 405 and its list, the
  // manifest, OpenAPI, the findings — then reads one table, and a move listed
  // in `methods:` or keyed in `hooks:` stops being a finding rather than being
  // excused after the fact.
  const resolveTable = (moves: CustomMethodMap, noRestore = false): void => {
    const serviceName = service.name ?? defName ?? '(unnamed)'
    const seen = new Map<string, string>()
    const report = (key: string, f: string) => { if (!seen.has(key)) seen.set(key, f) }

    // A move named for a CRUD verb or a service key was dropped by the scan, so
    // the screen drew its button and the call reached the verb instead: an
    // `archive`/`restore` pair answered restore() with a refusal about
    // @@softDelete, a feature the schema never named (`FJS-1909`).
    for (const [move, fn] of Object.entries(moves)) {
      if (isCustomMethod(move, fn)) continue
      report(`move:${serviceName}:${move}`,
        `service '${serviceName}': the @@transitions move '${move}' is named for ` +
        `what a service already answers, so '${move}' reaches that and never the ` +
        `move. Rename the move in the schema — e.g. 'unarchive' for the inverse of 'archive'.`)
    }

    // The moves sit UNDER the definition: a method the author wrote with a
    // move's name wins, exactly as a written `get` wins over the generated one.
    const custom: CustomMethodMap = {
      ...((def as { _customMethods?: CustomMethodMap })._customMethods ?? {}),
      ...collectCustomMethods({ ...moves, ...def }, serviceName, def.methods, report),
    }

    // On the object as well as in the table: a spread has to carry them, and
    // `svc.reboot` is a shape callers already use.
    for (const [key, fn] of Object.entries(custom)) {
      (service as unknown as Record<string, unknown>)[key] = fn
    }
    ;(service as Service)._customMethods = custom

    // Resolve the method selection AFTER the custom methods are on, because an allow-list
    // may name one and the unknown-name check has to be able to see it.
    ;(service as Service)._methods = resolveMethodSelection(
      def.methods,
      serviceMethodNames(service),
      serviceName,
      report,
    )
    // A model that never soft-deletes has nothing to restore, so the manifest,
    // OpenAPI and MCP must not offer it. A restore the author wrote, or a
    // `softDelete` column stated on the service, keeps it.
    ;(service as Service)._unserved = noRestore && !def.softDelete && !def.restore
      ? new Set(['restore'])
      : new Set()
    // A hook map keyed on a method this service does not have, or on a phase that
    // is not a phase. Both were silent: `before: { creat: [requireAuth] }` built a
    // pipeline nothing ever ran, the service answered normally, and the hook that
    // was supposed to guard it simply did not exist — junction's own CLAUDE.md
    // claimed this warned, and measured it did not.
    //
    // Graded against the service's OWN answerable names rather than CRUD, so a
    // custom method is a legal key and a `methods:` policy that narrows the
    // surface does not make a hook on a real method look like a typo.
    if (def.hooks) {
      const legal = new Set(['all', ...serviceMethodNames(service)])
      for (const [phase, byMethod] of Object.entries(def.hooks)) {
        if (!HOOK_STAGES.includes(phase as (typeof HOOK_STAGES)[number])) {
          report(`hooks:${serviceName}:${phase}`,
            `service '${serviceName}': hooks declares the phase '${phase}', which is not ` +
            `one — nothing reads it. Phases: ${HOOK_STAGES.join(', ')}`)
          continue
        }
        if (!byMethod || typeof byMethod !== 'object') continue
        for (const key of Object.keys(byMethod)) {
          if (legal.has(key)) continue
          report(`hooks:${serviceName}:${phase}.${key}`,
            `service '${serviceName}': hooks.${phase} is keyed on '${key}', which this ` +
            `service does not answer — those hooks never run. ` +
            `Available: ${['all', ...serviceMethodNames(service)].sort().join(', ')}`)
        }
      }
    }

    ;(service as Service)._authoringFindings = [
      ...((def as { _authoringFindings?: string[] })._authoringFindings ?? []),
      ...seen.values(),
    ]

    // Resolved for describe() only — the hook itself filters at call time. Read
    // off the policy so the answer is what the service will actually answer.
    ;(service as Service)._transactional = resolveTransactional(
      def.transactional,
      [...((service as Service)._methods ?? serviceMethodNames(service))],
    )
  }

  ;(service as Service)._inputs = methodInputs
  ;(service as Service)._outputs = collectMethodOutputs(def.methods, defName ?? '(unnamed)')
  ;(service as Service)._methodGates = declaredGates
  ;(service as Service)._methodClasses = declaredClasses
  ;(service as Service)._methodClaims = declaredClaims
  ;(service as Service)._readMethods = declaredReads
  ;(service as Service)._streamMethods = declaredStreams
  ;(service as Service)._platformMethods = collectPlatformMethods(def.methods, defName ?? '(unnamed)')
  ;(service as Service)._unloggedMethods = declaredUnlogged
  ;(service as Service)._methodTransports = declaredTransports
  ;(service as Service)._answers = collectMethodAnswers(def.methods, defName ?? '(unnamed)')
  ;(service as Service)._scope = collectMethodScopes(def.methods, def.scope, defName ?? '(unnamed)')
  resolveTable({})

  Object.defineProperty(service, SERVE_MOVES, {
    value: (schema: unknown) => {
      const accessor = serviceAccessor(service)
      if (accessor === null) return resolveTable({})
      resolveTable(
        declaredTransitionMethods(schema, accessor, service.name, (def.idField as string | undefined) ?? 'id'),
        declaresNoSoftDelete(schema, accessor))
    },
  })

  Object.defineProperty(service, BUILT, { value: true, enumerable: false })

  return service
}

// ─── Service registry ─────────────────────────────────────────────────────

/** `product-variants` → `productVariants`: the one spelling a service has. */
export function canonicalServiceName(name: string): string {
  return name.replace(/[-_]+([a-zA-Z0-9])/g, (_, c: string) => c.toUpperCase())
}

export class ServiceRegistry {

  // A service answers to one name, with no second spelling mounted beside it
  // (`FJS-D1317`).
  private _map:      Map<string, Service> = new Map()
  // Set by app.start() after all plugins have registered — used to
  // immediately compile pipelines for services registered late (e.g. inside
  // a plugin's boot() or ready() hook) so they never fall back to per-request
  // mergeHookMaps(). Also handles app.hooks() calls made after start().
  private _appHooks: HookMap | null = null
  // Moves on every register(). A reader that indexes the registry keys its
  // index on this rather than on when it first looked: a write before the
  // start phases froze an empty model → service index for good (`FJS-1739`).
  private _version = 0

  get version(): number {
    return this._version
  }

  // True once app.start() (or a post-start app.hooks() call) has provided
  // the app-level hook map — i.e. compiled pipelines exist and must be
  // recompiled when hooks change.
  get hasAppHooks(): boolean {
    return this._appHooks !== null
  }

  // Called by app.start() once all plugins and app-level hooks are finalized.
  setAppHooks(hooks: HookMap): void {
    this._appHooks = hooks
    // Warm every registered service so the first request after start() does not
    // pay for the resolve. A warm, not a write: the service owns its own memo
    // and keys it on both inputs, so warming the wrong thing is impossible
    // rather than merely unlikely.
    this._warmAll()
  }

  private _warmAll(): void {
    if (!this._appHooks) return
    for (const svc of this._map.values()) svc.pipelines(this._appHooks)
  }

  /**
   * `schema` answers the app's parsed schema, or nothing. A thunk because a
   * tenanted app's is on its registry, and because a registry built without an
   * app (a test's) has none and serves no moves.
   */
  constructor(private _schema: () => unknown = () => null) {}

  /**
   * Build a definition and hold it under its name (`FJS-D1079`). Every way a
   * service reaches an app — the loader, a plugin, a test env — comes through
   * here, so this is the one place a definition becomes a `Service`.
   */
  register(def: ServiceDefinition | Service): Service {
    if (!def.name)
      throw new Error(`a service registered by hand needs a name — createService({ name: 'posts', … })`)
    // A STATED kebab name is the same fourth spelling a kebab filename was
    // (`FJS-D159`): sierra asks for `backupDestinations` and a service held as
    // 'backup-destinations' left every picker onto it empty (`FJS-3477`).
    const name = canonicalServiceName(def.name)
    if (name !== def.name && !isBuiltService(def))
      def = { ...def, name } as ServiceDefinition
    const service = buildService(def as ServiceDefinition)
    // HERE, because this is the first place a built service and the schema meet:
    // a service module is imported before any client exists. Before the warm
    // below, so the pipelines are built for the table the service will answer with.
    serveDeclaredTransitions(service, this._schema())
    this._map.set(service.name, service)
    this._version++
    // Registered after start() — warm it here so it is on the same footing as
    // everything registered before. This used to also monkey-patch hooks() on
    // the instance, because a late svc.hooks() left a compiled cache that
    // silently outranked it; the version key in pipelines() is what removed the
    // need, and with it the double merge-and-resolve every hooks() call paid.
    if (this._appHooks) service.pipelines(this._appHooks)
    return service
  }

  get(name: string): Service | undefined {
    return this._map.get(name)
  }

  has(name: string): boolean {
    return this._map.has(name)
  }

  list(): string[] {
    return Array.from(this._map.keys())
  }

  /** Returns all registered Service objects — use list() for names only */
  values(): Service[] {
    return Array.from(this._map.values())
  }

  async call(name: string, ctx: ServiceContext, appHooks?: HookMap, events?: { emit(e: string, d: unknown): void }, telemetry?: { emit(e: string, d: unknown): void }): Promise<void> {
    const service = this.get(name)
    if (!service)
      throw new NotFound(`Service '${name}' not found`)
    await callService(service, ctx, appHooks, events, telemetry)
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────

/**
 * The accessor a service is over: its declared `model`, else its own name, and
 * `null` for one declared `model: null`. Every reader asks here, because a
 * `model ?? name` written at the reader turns `null` back into the name and
 * grades a model-less service by whatever model that name reaches.
 */
export function serviceAccessor(service: { name: string; model?: string | null }): string | null {
  if (service.model === null) return null
  return service.model ?? service.name
}

/**
 * The key column of the model a method declared it answers, `id` where the
 * client cannot say or the key is a tuple (a tuple names no single row to
 * re-read by).
 */
function answeredKey(ctx: ServiceContext, accessor: string): string {
  const db = callDb(ctx) as { $primaryKey?: (a: string) => string[] } | undefined
  if (typeof db?.$primaryKey !== 'function') return 'id'
  for (const candidate of accessorCandidates(accessor)) {
    try {
      const key = db.$primaryKey(candidate)
      if (key.length) return key.length === 1 ? key[0]! : 'id'
    } catch { /* not this spelling */ }
  }
  return 'id'
}

/**
 * The CRUD half of a service over no model: each verb it did not write is a
 * 405 naming why, rather than a lookup of a model by the service's name.
 */
function overNoModel(name: string | undefined) {
  const refuse = (verb: string) => async () => {
    throw new MethodNotAllowed(`'${name ?? 'service'}' is over no model and does not implement ${verb}`)
  }
  return {
    find: refuse('find'), get: refuse('get'), aggregate: refuse('aggregate'),
    create: refuse('create'), update: refuse('update'), patch: refuse('patch'),
    remove: refuse('remove'), restore: refuse('restore'), declaredFields: refuse('declaredFields'),
  } as unknown as ReturnType<typeof createLitestoneBase>
}


// (wrapResult moved to core/envelope.ts — the envelope is built, inspected and
// unwrapped in one module now. It used to be built here and taken apart in
// twelve other places, each with its own rules.)

// ─── Channel fan-out ──────────────────────────────────────────────────────

/**
 * The channel manager for a call, or undefined where the plugin is not loaded.
 * `ctx.locals.__channels` is what a hand-built context carries; a real call
 * reaches it through `ctx.app`. Read `app.channels` bare and an app without the
 * plugin throws from the slot guard, so the probe is `'channels' in app`.
 */
export function channelsOf(ctx: ServiceContext): unknown {
  const stamped = ctx.locals?.__channels
  if (stamped) return stamped
  const app = ctx.app as unknown as object | undefined
  return app && 'channels' in app ? (app as { channels: unknown }).channels : undefined
}

/**
 * Broadcast one record to the channels a service declares.
 *
 * No-ops unless BOTH are true: the channels plugin is loaded (`app.channels`), and the service declared `channel:`. Broadcasting
 * is opt-in because a channel name is a decision about WHO is listening that
 * only the app can make, not because a frame would be ungraded: a broadcast is
 * not a SELECT, so `@@allow` — which compiles into a WHERE — cannot reach one,
 * and every frame is graded per recipient at the Data boundary instead
 * (`gradeRecipients`, `db.$readAs`). Feathers has the same split: its core
 * publishes nothing without a publisher, and its *generator* writes one for
 * you. Junction's `fli make:*` scaffolds do the same.
 *
 * A service declaring NOTHING falls through to the app-level default
 * (`app.channels.announceDefault(fn)`), which is null unless an app registered
 * one — so the opt-in above is unchanged, and an app that wants one scoping
 * rule for twenty services writes it once (FJS-334). `channel: false` is the
 * declared opt-out and is not asked; it means this service broadcasts nothing,
 * default included.
 */
async function announceToChannels(
  service:  Service,
  ctx:      ServiceContext,
  event:    string,
  payload:  unknown,
  accessor?: string
): Promise<void> {
  const decl = service.channel as ChannelDeclaration | undefined
  if (decl === false) return

  const manager = channelsOf(ctx) as {
    channel:  (name: string) => unknown
    announce: (event: string, data: unknown, ctx: ServiceContext, fn: (d: unknown, c: ServiceContext) => unknown, accessor?: string) => Promise<void>
    defaultAnnouncer?: ((data: unknown, ctx: ServiceContext) => unknown) | null
  } | undefined
  if (!manager) return

  // The manager has to be resolved before this question can be asked, which is
  // why the undefined case is not an early return beside `false` any more.
  const target = decl ?? manager.defaultAnnouncer ?? undefined
  if (target === undefined || target === null) return

  const resolve = typeof target === 'string'
    ? () => manager.channel(target)
    : target

  try {
    await manager.announce(event, payload, ctx, resolve as never, accessor)
  } catch {
    // A broadcast failure must not fail the write. The record is already
    // committed; a dead socket is not the caller's problem.
  }
}

// (parseSortParam / parseSelectParam removed — the merged base delegates
// query parsing to litestone.ts's parseSort / parseSelect, one dialect.)
