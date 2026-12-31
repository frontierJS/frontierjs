// core/app.ts
// The framework entry point — createApp() wires all subsystems together.
// Lifecycle: configure → start → ready → (running) → shutdown
// Plugin system: Option C hybrid — simple fn or full lifecycle object.

import { delegated } from '@frontierjs/toolbelt/gate'
import { delegateOf, isDelegated } from '../auth/delegation.ts'
import { HttpTransport }            from '../transport/http.ts'
import type { WsRouteOptions, HttpTransportOptions } from '../transport/http.ts'
import { resolveTrustProxy }        from '../transport/forwarded.ts'
import { mountLocalFiles }          from '../transport/local-files.ts'
import { bridge, errorResponse, errorBody, refuseBadDirectives } from '../transport/bridge.ts'
import { callSlots } from './context.ts'
import { freezeUser, enterRequest, reenterAs, requestMeta, NEVER_ABORTED, currentCall, enterCall, callDb, resolvePrincipal, inheritedCaller, withCallEffects, type ServiceContext, type ServiceMethod, type CallOptions, type Attester, type RequestMeta } from './context.ts'
import { hookContext } from '@frontierjs/toolbelt/hooks'
import { DEV_ENV, formatDevLine } from '@frontierjs/toolbelt/devline'
import { ServiceRegistry, callService, isStreamMethod, serviceOffers } from './service.ts'
import { unwrapResult } from './envelope.ts'
import { declaredCallHeaders, checkPrincipalSetting, withLitestoneDb, withTenantDb, tenantClaimGuard, platformMethodFindings, describeDataRealm, dataRealmFacts, announceDataWrites, installLogContext, installMadeAt,installQueryTelemetry, registerAuditMetrics, PRINCIPAL_RESOLVER, TENANT_REGISTRY, TENANT_CLIENT_OBSERVERS, accessorIfModel, resolveRawCaller } from './litestone.ts'
import { configFor, createTenantConfigStore } from './config-scope.ts'
import type { TenantConfigOptions, TenantConfigStore } from './config-scope.ts'
import { createEventBus }           from '../events/index.ts'
import { createMemoryCache }        from '../cache/index.ts'
import { createScheduler }          from '../scheduler/index.ts'
import { autoloadServices, autoloadRoutes, watchForNewServices, findServiceFiles } from './loader.ts'
import { resolveAppRoot, configDirOf, resolveServicesDir, resolveRoutesDir, describeServicesDir, type ServicesDirResolution } from './app-root.ts'
import { checkAttachments, formatAttachmentRefusal, formatAttachmentSkips } from './attachments.ts'
import { resolveBuildId } from './build-id.ts'
import { mergeHookMaps, type HookMap } from './hooks.ts'
import { Forbidden, NotFound, toFrameworkError, type ErrorMapper } from './errors.ts'
import { helmet, cors, csrf, bodyLimit, correlationId, requestLogger, rateLimit, originListed, schemeEntry } from '../transport/middleware.ts'
import type { HelmetOptions } from '../transport/middleware.ts'
import { defaultConfig, deepMerge, loadConfig, publicUrlMisfit, shutdownBudgets, unknownKeys, unknownSections } from '../config/index.ts'
import type { DeepPartial }                     from '../config/index.ts'
import { createLogger }             from './logger.ts'
import type { ILogger }          from './logger.ts'
import type { AppConfig }                          from '../config/index.ts'
import type { SessionVerifier } from '../auth/types.ts'
import type { IEventBus }           from '../events/index.ts'
import type { RouteHandler, RouteOptions, WsHandlerSet, HttpMethod } from '../transport/types.ts'

// ─── Shutdown ─────────────────────────────────────────────────────────────

/**
 * Wait for `work`, or give up after `ms` and carry on.
 *
 * Nothing in JavaScript cancels a promise, so a step that eventually settles
 * does so into a void. That is the honest shape and it is why `onTimeout` says
 * so out loud — a step silently not running is the failure this exists for.
 *
 * The timer is REF'd. An unref'd one is the bug itself: with every remaining
 * timer unref'd the loop empties and node exits **0**, which is what an
 * orchestrator reads as a clean stop (`FJS-693`).
 */
/** The most of `shutdown.timeout` a crash spends on its `app:crash` listeners (`FJS-D2185`). */
const CRASH_PING_MS = 3_000

async function withDeadline(work: Promise<unknown>, ms: number, onTimeout: () => void): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), ms) })
  try {
    if (await Promise.race([work.then(() => 'done' as const), deadline]) === 'timeout') onTimeout()
  } finally {
    if (timer) clearTimeout(timer)
  }
}

// ─── Plugin interface ─────────────────────────────────────────────────────

/**
 * The simplest plugin: a function. `app.configure(app => { ... })`.
 *
 * Returns `void`, not `void | Promise<void>` — see Plugin.register below for why.
 */
export type PluginFn = (app: App) => void

export interface Plugin {
  name:       string

  /**
   * Synchronous setup, run immediately by configure().
   *
   * Declared `=> void` deliberately. configure() does NOT await this — the
   * documented contract is "configure() runs register() synchronously", so
   * routes and middleware are visible the moment configure() returns. The
   * signature used to say `void | Promise<void>`, advertising exactly the
   * opposite of what happens: an async register()'s side effects might not
   * have landed before the next configure() ran or before start() read state.
   *
   * TypeScript's void-return rule still *permits* passing an async function
   * here, so configure() refuses at runtime a register() that returns a
   * thenable (`FJS-D2665`).
   *
   * Anything async belongs in boot().
   */
  register?:  (app: App) => void

  /** Make the plugin callable: open stores, mount routes, register handlers.
   *  Nothing started here may act unasked — that is work(). */
  boot?:      (app: App) => void | Promise<void>
  /**
   * Start what the plugin does on its own clock: workers, pollers, timers.
   *
   * Split from boot() because a one-shot boot (`junction call`, the snapshot
   * tools, `_startOnce()`) must be able to queue a job without this process
   * running it. A timer left in boot() ticks in every one of those processes,
   * and a worker claims jobs the serving process was owed.
   */
  work?:      (app: App) => void | Promise<void>
  /**
   * Runs after `listen`, so the app is already answering requests while it
   * runs, and a throw is logged while `start()` resolves (`FJS-D973`). For work
   * that must not hold the first request — devtools binds its own port here, and
   * a held port must not stop the app. Anything that must finish, or succeed,
   * before the first request goes in boot().
   */
  ready?:     (app: App) => void | Promise<void>
  shutdown?:  (app: App) => void | Promise<void>

  /**
   * Names of plugins that must already be configured when this one boots.
   *
   * Checked once at startup against app._plugins, before any boot() runs, and
   * throws naming both the dependent and what is missing. Ordering used to be
   * nothing but the sequence of configure() calls, so a requirement like
   * "mail must be configured before notifications" could only
   * live in prose — and was discovered at first send, not at startup.
   *
   * @example requires: ['mailer']
   */
  requires?:  string[]

  /**
   * The keys of the `junction.config.js` section named like this plugin — the
   * only list of what it reads there. start() refuses any other key in that
   * section by name, which is how `caravan: { pollIntervel: 1000 }` stops
   * booting on the default (`FJS-940`, `FJS-D483`). Export the same array the
   * reader loops over, so the check and the read cannot disagree.
   */
  configKeys?: readonly string[]
}

export type PluginInput = PluginFn | Plugin

// ─── App interface ────────────────────────────────────────────────────────

/**
 * The shape of `app.conduit`.
 *
 * Junction must not depend on @frontierjs/conduit. That package augments this
 * interface with its full `IConduit`, so a project that installs conduit gets
 * real types on `app.conduit` everywhere, and a project that doesn't sees only
 * the one member junction's own code reads.
 *
 * Augment it, don't redeclare `App.conduit` — see the note on the field.
 */
export interface AppConduit {
  /**
   * The forward for a model a connector's mirror claim holds (`FJS-D1125`),
   * by accessor (`post`), or undefined. The generated create/update/patch/remove
   * ask it at call time; conduit's `IConduit` must stay assignable to it, which
   * the augmentation's compile checks.
   */
  mirrored(accessor: string): MirrorForward | undefined
}

/**
 * The Provider half of a claimed model's write. Each verb answers the row
 * parsed from the Provider's response, or null where it carries none; a verb
 * the claim does not export is absent and the generated verb runs as it would
 * on any model. Landing the row is the generated verb's.
 */
export interface MirrorForward {
  provider: string
  model:    string
  key:      string
  create?(input: unknown): Promise<Record<string, unknown> | null>
  update?(key: string, patch: unknown): Promise<Record<string, unknown> | null>
  remove?(key: string): Promise<Record<string, unknown> | null>
}

/**
 * The shape of `app.db`.
 *
 * Empty here for the same reason as `AppConduit` above and with the opposite
 * problem: Junction genuinely does not know what the client is — a Litestone
 * client and a plain table-shaped object are both valid, and the service base
 * adapts the latter. It was `unknown`, which is honest and unusable: an app
 * cannot narrow it, because Invariant 5 rules that a property is typed by
 * AUGMENTING an exported interface and never by redeclaring it (declaration
 * merging requires identical types, so a redeclaration silently loses). So the
 * largest app in this repo claimed a SECOND name for the identical object —
 * `app.data` — and read it 29 times against `app.db`'s three (`FJS-532`).
 *
 * Empty accepts any object, so assignment stays as permissive as `unknown` was.
 * The augmenter here is usually the APP rather than a package, which changes
 * nothing about how it works:
 *
 *   declare module '@frontierjs/junction' {
 *     interface AppDb extends MyLitestoneClient {}
 *   }
 */
export interface AppDb {}

/**
 * The shape of `app.jobs`.
 *
 * Same contract as AppConduit above: empty here so Junction keeps no dependency
 * on @frontierjs/caravan, and that package augments this interface with its
 * full `CaravanInstance`. Augment it, don't redeclare `App.jobs`.
 */
export interface AppJobs {}

/**
 * The shape of `app.notify`.
 *
 * Same contract as AppConduit / AppJobs: empty here so Junction keeps no
 * dependency on @frontierjs/notifications, and that package augments this
 * interface with its real call signature. Augment it, don't redeclare
 * `App.notify`.
 *
 * It is an interface rather than a function type because only an interface can
 * be augmented across packages — the augmenting package adds a call signature:
 *
 *   declare module '@frontierjs/junction' {
 *     interface AppNotify {
 *       (user: User, notification: Notification): Promise<void>
 *     }
 *   }
 *
 * Until something augments it, calling `app.notify(...)` is a type error
 * (TS2349, "this expression is not callable") — verified, not assumed. That is
 * the honest result: an app that has not installed the notifications package
 * has no notify to call, and the empty interface says so rather than widening
 * to `any` and letting a wrong call through.
 */
export interface AppNotify {}

/**
 * The shape of `app.mcp`: the agent surface's one request, answered as a
 * principal the caller names. Empty here so Junction keeps no dependency on
 * @frontierjs/mcp; devtools' `/api/mcp` is its reader (`FJS-D1428`).
 */
export interface AppMcp {}

/**
 * The shape of `app.oauth`: a grant flow (`FJS-D1313`) started from an app's
 * own route on the auth plugin's callback and state cookie (`FJS-D2317`).
 * Empty here so Junction keeps no dependency on @frontierjs/auth.
 */
export interface AppOAuth {}

/**
 * The slots of the batteries junction ships itself (`FJS-D639`, `FJS-D640`).
 *
 * The AppJobs contract, for the same reason: each battery augments its own slot
 * from its own module, so the core names no battery's type, and `app.mail` in an
 * app that never imported `@frontierjs/junction/mail` is a type error rather than
 * a property typed by a module nobody loaded. `createApp` constructs the cache
 * and the scheduler (`FJS-D640`), so those two augmentations are always present.
 */
export interface AppCache {}
export interface AppScheduler {}
export interface AppMail {}
export interface AppAI {}
export interface AppOutbox {}
export interface AppCommitments {}
export interface AppWebhooks {}

/** What `app.runAs` may be told beyond the principal. */
export interface RunAsOptions {
  /**
   * WHICH TENANT this work is for.
   *
   * Absent inherits the tenant in scope; `null` states that the work belongs
   * to no tenant, which is the app's own work — the same absent-is-not-null
   * rule `auth` follows one field over.
   */
  tenant?: string | null

  /**
   * WHO vouched for this person, where the voucher is not a User with a
   * session — a kiosk tablet that checked a PIN.
   *
   * The audit trail files the attester as `actorId` and the person as
   * `subjectId`, the pair support mode uses, so *what did this tablet attest,
   * across every model* is one indexed query. `method` becomes the principal's
   * `authMethod`, readable as `auth().authMethod` in a policy. The standing is
   * still re-resolved through `sessionFor`, so someone disabled this morning
   * does not clock in. Needs a userId: the app's own principal has nobody to
   * be vouched for.
   */
  attestedBy?: Attester

  /**
   * WHO is at the keyboard, where an operator's prompt runs work as the app's
   * own principal — `junction call`'s `sys`. The trail files it as `actorId`
   * and `type` as `actorType`, so a console write reads apart from the app's
   * own (`FJS-D1534`). Only beside `runAs(null, …)`: with a person in scope the
   * person is the actor, and an attester already names who stood behind them.
   */
  operator?: RequestMeta['operator']

  /**
   * A bot acting for this person (`FJS-D2589`): the work goes through only where
   * both may do it. Resolved now, as the person is, by `withDelegate`. Absent
   * inherits the bot in scope where it is acting for this same person; `null`
   * runs the work as the person alone, and a stated `undefined` throws. Needs a userId, and is held apart from
   * `attestedBy` and `operator`, which name another actor.
   */
  delegate?: string | null
  /**
   * The support episode this work belongs to, as recorded from a session's
   * `support`. Absent: kept from the call in scope when it is the same person.
   * `null`: the person alone. One past `endsAt` still names its operator.
   */
  support?: import('../auth/types.ts').SessionContext['support']
}

/**
 * A second listener the app started beside itself — announced, never managed.
 *
 * `note` is what a person does with it once they have the URL, in the app's own
 * words: an inbox to open, the one endpoint worth curling. Nothing parses it.
 */
export interface DevService {
  name:  string
  url:   string
  note?: string
}

export interface App {
  // Config
  config:    AppConfig

  /**
   * The directory `createApp({ root })` named, or null. A battery's folder is
   * derived from it — caravan's `jobs/`, notifications' `notifications/` —
   * and never probed (`FJS-D1080`).
   */
  root:      string | null

  /**
   * The application's database client.
   *
   * Whatever was passed as `createApp({ db })`. Typed loosely because both a
   * Litestone client and a plain table-shaped object are valid —
   * the service base adapts the latter.
   *
   * Augment `AppDb`, don't redeclare this field.
   */
  db?:       AppDb

  /** The tenant registry, when `createApp({ tenants })` was given one. */
  tenants?:  import('./litestone.ts').TenantRegistryLike

  // Subsystems — accessed directly
  logger:    ILogger
  services:  ServiceRegistry
  events:    IEventBus
  telemetry: IEventBus   // low-level instrumentation bus — subscribe to 'junction.call.end'
  cache:     AppCache
  scheduler: AppScheduler
  http:      HttpTransport

  // A plugin's slot is typed present, and reading one nothing installed throws
  // naming the plugin (`APP_SLOTS` below). `'jobs' in app` asks whether it is
  // there (`FJS-D1138`).
  auth:      SessionVerifier
  mail:      AppMail
  ai:        AppAI
  // Conduit is provided by @frontierjs/conduit. Typed as the augmentable
  // AppConduit below rather than `unknown`, so in-tree code can read
  // app.conduit without a hard dep AND the conduit package can
  // contribute the real type.
  //
  // This must stay an interface reference, not a redeclared property:
  // declaration merging requires every declaration of a property to have
  // an identical type, so `conduit?: unknown` here plus `conduit?: IConduit`
  // in the augmenting package is an error (TS2717) and the augmentation
  // silently loses.
  conduit:   AppConduit

  // Job queue is provided by @frontierjs/caravan. Same augmentable-interface
  // rule as `conduit` above — never redeclare this property in the plugin.
  jobs:      AppJobs

  // The agent surface, from @frontierjs/mcp. Same augmentable-interface rule.
  mcp:       AppMcp
  oauth:     AppOAuth

  // The outbox relay. `ctx.enqueue` refuses when it is absent — a row nothing
  // delivers is worse than a refusal.
  outbox:    AppOutbox

  commitments: AppCommitments

  // Notifications are provided by @frontierjs/notifications, which attaches
  // app.notify in its register(). Same augmentable-interface rule: the plugin
  // adds the call signature to AppNotify, it does not redeclare this property.
  //
  // Without this field the plugin had no typed seam at all, so it declared its
  // OWN `App` shape instead — which is how its `MailMessage` came to disagree
  // with junction's `IMail` (authoring shape `{subject, lines}` vs wire shape
  // `{subject, html, text}`) with no compiler anywhere to notice. Every
  // notification email went out with an empty body.
  notify:    AppNotify

  channels:     ReturnType<typeof import('../transport/channels.ts').createChannelManager>
  channel:      (name: string) => import('../transport/channels.ts').Channel
  // On this node only: a socket held by another instance is absent (FJS-D686).
  localPresence:    (channelId: string) => import('../transport/channels.ts').PresenceMember[]
  localPresenceOf:  (userId: string | number) => import('../transport/channels.ts').PresenceMember[]
  addOpenApiPaths:  (paths: Record<string, unknown>) => void

  webhooks:  AppWebhooks

  // ── Internal plugin/subsystem attachment points (typed, not casts) ──
  /** OpenAPI extra paths registered via addOpenApiPaths(). */
  _openapiExtraPaths?: Record<string, unknown>
  /** This app's service cache -- created lazily by cache-declaring services,
   *  or swapped in before the first cached call with
   *  `app.own('serviceCache', cache)` (`FJS-D580`). Destroyed by stop(). */
  serviceCache?: AppCache

  /** The error mappers this app declared, in declaration order; read by
   *  `toFrameworkError(err, app)`. Add through `errorMapper()`. */
  readonly errorMappers: readonly ErrorMapper[]

  /** Declare an error mapper on this app (see `AppOptions.errorMappers`).
   *  @returns an unregister function */
  errorMapper: (mapper: ErrorMapper) => () => void

  // ── Service caller — Feathers-style internal service calls ────────
  //
  // Call any registered service from inside a hook, another service,
  // a scheduler job, or anywhere else that has access to app.
  //
  // Passing params threads the caller's context through (user, workspaceId,
  // query, etc.) — same as Feathers's default behavior.
  // The principal PROPAGATES: a call that names none inherits the one in scope,
  // at any depth. There is nothing to thread — passing `ctx.params` was the old
  // advice and `ctx.params` is not a thing a ServiceContext has.
  //
  //   // Inherits the caller — the ordinary case:
  //   const owner = await app.service('users').get(ctx.data.userId)
  //
  //   // Deliberately as nobody. Absent is not null:
  //   await app.service('audit').create({ action: 'x' }, { user: null })
  //
  //   // As the app itself (createApp({ system })):
  //   await app.runAs(null, () => app.service('servers').call('reboot', serverId))
  service: (name: string) => ServiceCaller

  /**
   * WHO is in scope right now — the request-wide principal, or null.
   *
   * The same value `ctx.user` shows, asked from somewhere that holds no
   * ctx: a plugin's own route, a scheduler tick, the code that enqueues a job.
   * Reading it is how work that outlives the request records who asked for it.
   */
  principal: () => import('../auth/types.ts').SessionContext | null

  /**
   * WHICH TENANT is in scope right now, or null.
   *
   * The sibling of `principal()` and asked in the same place: the code that
   * enqueues a job records both, because work that outlives the request has to
   * be told both when it runs. Null where the app declares no tenancy.
   */
  tenant: () => string | null

  /**
   * The id of the request in scope right now, or null.
   *
   * Third sibling of `principal()` and `tenant()`, asked in the same place and
   * for the same reason: work that outlives the request has to be able to name
   * the request it came from, or a job and the call that queued it share no id
   * in any log.
   */
  correlationId: () => string | null

  /**
   * What this app is configured with, for a tenant.
   *
   * The no-call half of `$.config`: a job, a boot task, a raw route or a script
   * holds no service call, and `$` refuses outside one by design. Defaults to
   * the tenant in scope.
   *
   * **Read-only, deep.** A write throws by name rather than landing, because a
   * value written into a shared config is visible to the next caller — who may
   * be a different tenant. That is the one rule the whole arrangement rests on,
   * and it is the rule the per-request-rebind implementations of this cannot
   * have (`core/config-scope.ts` has the argument).
   *
   * Today it answers `app.config` for every tenant, identically — where the
   * value comes from is `FJS-D126` and unruled. Adopting it is a statement about
   * WHEN a value is read and none about what it is.
   */
  /** The tenant-config store, or null where the app declared none. Read by
   *  `configFor` and by `junction principal`. */
  tenantConfig: TenantConfigStore | null

  configFor: (tenantId?: string | null) => AppConfig

  /**
   * Resolve and memoize a tenant's configuration.
   *
   * The async half of `configFor`, which is a property read and cannot await.
   * Called for you by the hook that establishes the tenant and by `runAs`, so an
   * ordinary request and an ordinary job both find it warm; call it by hand from
   * anything that reaches a tenant another way.
   */
  loadTenantConfig: (tenantId: string) => Promise<AppConfig>

  /** Resolve a tenant's config, or every tenant's, again on the next load. The
   *  value held stays readable until that load succeeds. */
  invalidateTenantConfig: (tenantId?: string) => void

  /**
   * Run `fn` on behalf of a principal, RESOLVED NOW.
   *
   * The seam deferred work runs through. A job, a retry or a scheduled sweep
   * executes long after the request that asked for it, and until it opens a
   * scope it has no principal at all — which is STRANGER(0), refused by the
   * model's own `@@gate`.
   *
   *   a userId → re-resolved through `auth.sessionFor()`. Deliberately not a
   *              stored snapshot: a caller demoted between asking and running
   *              must be graded at the standing they hold NOW, and a snapshot
   *              is a captured privilege that outlives the revocation.
   *   null     → the app's own system principal, `createApp({ system })`.
   *              Nobody, if the app declared none.
   *
   * Inside, `auth` propagates as it does anywhere else, so a service call made
   * by `fn` names no principal and inherits this one.
   *
   * **`{ tenant }` is the other half of the same question**, and it is a
   * separate argument because it is a separate fact: WHO is re-resolved and
   * WHERE is stated. Under `strategy database` it selects the client every
   * call inside `fn` runs through; under `strategy row` it is what the
   * principal resolver reads when a job has no header to read one from, and
   * the app's own principal holds it as its tenancy claim — a person named
   * here is granted nothing by it. A
   * tenant is a pointer to a set of rows and never an authority — the standing
   * that decides what may be done with them is still re-derived from the
   * principal, which is why storing one alongside a job is not the captured
   * privilege a stored session would be.
   */
  runAs: <T>(
    userId: string | null,
    optsOrFn: RunAsOptions | ((user: import('../auth/types.ts').SessionContext | null) => T | Promise<T>),
    fn?: (user: import('../auth/types.ts').SessionContext | null) => T | Promise<T>,
  ) => Promise<T>

  /**
   * `session` with a bot acting for it: a new principal that every gate, policy
   * and `claims:` asks twice, once as the person and once as the bot under the
   * person's id, and refuses unless both pass (`FJS-D2589`). Pass it as a call's
   * `user`, or use `runAs(personId, { delegate }, fn)`.
   *
   * The bot is read afresh through `auth.sessionFor`. Throws `PRINCIPAL_MISSING`
   * where it does not resolve, and 403 where it is not a `bot`, where the session
   * already has one, or inside a support episode. Whether this person may ask
   * this bot is the caller's to decide.
   */
  withDelegate: (session: import('../auth/types.ts').SessionContext, botId: string) =>
    Promise<import('../auth/types.ts').SessionContext>

  /**
   * Run `fn` with the client a service call made right now would read and
   * write through: the principal in scope, in the tenant in scope, with the
   * principal resolver's claims applied — `$.db`, for work that holds no ctx.
   * `$` inside `fn` is that context, so a resolver and `fn` read one client.
   *
   * The seam for an engine that writes the Data realm directly rather than
   * through a service, inside `runAs`. Scoping a client by hand from
   * `principal()` misses the two things only the app's own hook knows: which
   * tenant's database under `strategy database`, and the claims a resolver adds
   * under `strategy row` — without which every row a tenant owns is refused.
   *
   * The client is leased from the tenant pool for as long as `fn` runs, and no
   * longer, so it must not be kept. An app with no Litestone client gets
   * `fn(app.db, principal())`.
   *
   * `user` is the principal the client is scoped to, claims included. A
   * question the client answers about somebody ELSE's standing —
   * `db.$readAs(accessor, row, toDataPrincipal(user))` — needs it, and
   * `principal()` does not carry what the resolver added, so under `strategy
   * row` it would be refused every tenant-scoped row.
   */
  withDb: <T>(fn: (db: unknown, user: import('../auth/types.ts').SessionContext | null) => T | Promise<T>) => Promise<T>

  /**
   * Who a RAW route's caller is: `createApp({ principal })` resolved for it,
   * and the client scoped to it. A raw route runs below the service pipeline,
   * so nothing resolves the principal unless it asks — a route that never calls
   * this lets a dead bearer key through with a 200 (`FJS-3977`, `FJS-D1856`).
   * Call it before reading a streamed body: a resolver's refusal throws, and a
   * dead key answers the 401 a service would.
   *
   * `user` is `ctx.user` with its claims merged, `null` for a guest, whose
   * claims scope `db` and stay in `claims`. `db` is held until the handler
   * settles, so a tenant client is not closed under a body still being read.
   */
  principalFor: (ctx: import('../transport/types.ts').TransportContext) => Promise<import('./litestone.ts').RawRouteCaller>

  /**
   * An Observer, called once for each tenant client the app opens under
   * `createApp({ tenants })`, with the tenant it serves. What a plugin taps a
   * tenant's writes through, since there is no one app client to tap. Register
   * before the first request: a client already opened is not replayed. A throw
   * is logged, never propagated. Answers a function that stops the calls.
   */
  onTenantClient: (observer: (client: unknown, tenantId: string) => void) => () => void

  // App-level hooks — applied to every service call
  hooks:     (map: HookMap) => void

  // Plugin registration — can be called anytime before start()
  configure: (plugin: PluginInput) => App
  setAuth:   (auth: import('../auth/types.ts').SessionVerifier) => void

  /**
   * Own a namespace on the app, failing loudly if it is already taken.
   *
   * Two plugins attaching one name by plain assignment is a silent
   * last-write-wins, and the loser simply stops working with no error
   * anywhere. This is the runtime complement to the augmentable-interface
   * pattern (AppConduit / AppJobs / AppNotify) that already handles the types.
   *
   * It defines the REAL property, so augmented types keep resolving:
   * `app.own('conduit', c)` still leaves `app.conduit` typed as AppConduit.
   * The property is non-writable, so a later `app.conduit = other` throws.
   *
   *   app.own('conduit', instance)   // throws if anything already owns it
   *
   * Not `provide`, because a Provider is a third party the app speaks to
   * (`FJS-D06`), and not `claim`, which is what a principal carries (`FJS-D1255`).
   */
  own:       (name: string, value: unknown) => void

  /**
   * Contribute a section to `GET /metrics`, keyed by plugin name.
   *
   * The blessed replacement for reaching into `app._metricsSources` — a plugin
   * doing that is guessing at a private field, and the guess fails SILENTLY:
   * caravan and conduit both guarded with `instanceof Map`, so a renamed field
   * meant metrics quietly stopped appearing with no error anywhere.
   */
  registerMetricsSource: (name: string, fn: () => unknown) => void

  /**
   * Contribute a readiness check to `GET /health`, keyed by plugin name.
   *
   * The sibling of `registerMetricsSource`, and it did not exist: `checks` was
   * an option on `health()` alone, so the only thing that could declare a
   * check was the app author — a plugin owning the resource that fails (a job
   * queue's own database, an outbox relay that has stopped passing) had no way
   * to say so, and every app hand-wrote the probe or went without.
   *
   * `false` or a throw is a failing check; a throw's message is reported.
   */
  registerReadiness: (name: string, fn: () => boolean | Promise<boolean>) => void

  /**
   * Announce a SECOND LISTENER this app started — a dev mail catcher, a stand-in
   * payment provider, an identity provider running for the dev flow.
   *
   * The banner is derived from MOUNTED ROUTES, and a second listener has none:
   * it is its own server on its own port, so the one place an app says what it
   * is serving could not name it. `_devtools` is the same problem solved once
   * for one case; this is the general one, because the app itself is the only
   * thing that knows a sidecar exists.
   *
   * Announcing is all it does. Junction does not start, stop, health-check or
   * own the process — a register that implied otherwise would be a supervisor,
   * and the caller already holds the handle it needs to stop it.
   *
   * Keyed by name, so a re-register replaces rather than duplicates — the
   * `(name, value)` shape its two siblings take (`FJS-D1306`).
   */
  registerDevService: (name: string, svc: Omit<DevService, 'name'>) => void

  // Route shortcuts (delegate to http.router)
  get:     (path: string, handler: RouteHandler, opts?: RouteOptions) => App
  post:    (path: string, handler: RouteHandler, opts?: RouteOptions) => App
  put:     (path: string, handler: RouteHandler, opts?: RouteOptions) => App
  patch:   (path: string, handler: RouteHandler, opts?: RouteOptions) => App
  delete:  (path: string, handler: RouteHandler, opts?: RouteOptions) => App

  // WebSocket route — same {param} syntax as HTTP routes
  // Handlers receive WsContext: params, query, headers, user, send(), close()
  // Auth is resolved before open() is called — ctx.user is populated if a
  // token was present and valid, null for anonymous connections.
  //
  //   app.ws('/chat/{roomId}', {
  //     open(ctx)           { ctx.send({ type: 'welcome', room: ctx.route.roomId }) },
  //     message(ctx, msg)   { ... },
  //     close(ctx, code)    { ... },
  //   })
  //
  // The route is the raw door: junction sends it no `connected` frame and no
  // `{type:'error'}`. `limits` overrides config.http.ws for this route (a
  // refused frame closes 1008 with the code as reason); `upgrade(req)` returns
  // a Response to refuse the upgrade. Per-socket state is `ctx.locals`.
  ws: (path: string, handlers: WsHandlerSet, opts?: WsRouteOptions) => App

  // Lifecycle
  start:    () => Promise<void>
  stop:     () => Promise<void>

  // Internal
  _appHooks: HookMap
  _plugins:  string[]   // names of all configured plugins
  /** Plugin-registered metrics sources — keyed by plugin name. Each returns an
   *  object merged into GET /metrics. Write through `registerMetricsSource`;
   *  this is the store, not the seam. */
  _metricsSources: Map<string, () => unknown>
  /** Plugin-registered readiness checks — keyed by plugin name. Write through
   *  `registerReadiness`; this is the store, not the seam. */
  _readiness: Map<string, () => boolean | Promise<boolean>>
  /** The checks the APP declared, through `health({ checks })`. Kept
   *  apart from the plugin registry rather than merged into it, because the
   *  precedence between them is by OWNER and not by who configured first: an
   *  app naming `db` means its own probe, whether it configured the health
   *  plugin before or after the plugin that registered one. Held on the app so
   *  every reader sees the same set — the devtools console answers readiness on
   *  its own port, and an option living in a plugin closure made it answer a
   *  smaller one than `/health` did. */
  _readinessApp: Map<string, () => boolean | Promise<boolean>>
  /** True from the first line of `stop()` until the process goes away.
   *
   *  Readiness has to answer differently while a process is leaving, or a load
   *  balancer keeps sending it traffic: measured, a request arriving during the
   *  drain was answered 200 and `/health` stayed 200 throughout (`FJS-693`).
   *  Held on the APP for `_readinessApp`'s reason — two surfaces answer
   *  readiness, `/health` and the devtools console on its own port, and a flag
   *  in one closure makes them disagree about whether this process is up. */
  draining: boolean
  /** Whether the devtools console is up, and where.
   *
   *  The startup banner is derived from MOUNTED ROUTES, and the console has
   *  none — it runs its own server on its own port — so it was absent from the
   *  one place an app says what it is serving, and an app with it switched off
   *  was indistinguishable from an app whose console had quietly refused to
   *  bind. `off` and `refused` are separate for that reason.
   *
   *  Junction's own plugin, so the banner may name it unprompted; a third-party
   *  sidecar announces itself. */
  _devtools: { status: 'off' | 'on' | 'refused', url?: string, reason?: string }
  /** The second listeners the app announced. Write through
   *  `registerDevService`; this is the store, not the seam. */
  _devServices: Map<string, DevService>
  /** Test-only: runs plugin register(), registerServiceRoutes, and setAppHooks
   *  without binding a port. Call once before the first request() in tests. */
  _startForTest: () => Promise<void>
  /** `_startForTest()` without the `start-work` phase: the app answers calls
   *  and runs nothing on its own clock. For a process that makes one call or
   *  describes the app and exits. */
  _startOnce: () => Promise<void>

  /**
   * Read `junction.config.js` and merge it under `opts.config`.
   *
   * This IS the `load-config` start phase, which every start mode runs for an
   * app with a root (`FJS-D2112`). A rootless app has no file, and runs it
   * only under `start()`, for the env overrides. Call it by hand only to change
   * the merged config before a boot; after one, every plugin's `boot()` has
   * already read it.
   *
   * Applies once; a second call, or the phase after a call, does nothing.
   */
  applyConfigFile: () => Promise<void>
}

// ─── createApp ────────────────────────────────────────────────────────────

export interface AppOptions {
  // Deep-partial because that is what the merge does: `http: { helmet: false }`
  // keeps the rest of the http block. A one-level Partial demanded every key
  // of a section back.
  config?:      DeepPartial<AppConfig>  // merged over defaults + junction.config.js
  /**
   * Where the app's files are: `import.meta.url` of the module calling
   * `createApp`, or a directory. `services/`, `routes/`, `jobs/` and
   * `notifications/` sit beside it and `junction.config.js` in `../config`
   * (`FJS-D1080`). Absent, nothing is read from disk.
   */
  root?:        string | URL
  logger?:     ILogger             // custom logger — defaults to createLogger()
  logLevel?:    import('./logger.ts').LogLevel   // override log level
  auth?:        SessionVerifier
  /**
   * Credentials that are not a bearer token — a signed request — each turned
   * into a principal by the transport, in order, before the bearer path
   * (`FJS-D475`). A machine identity is declared here once instead of guarded
   * per method.
   */
  credentials?: import('../auth/credentials.ts').CredentialVerifier[]

  /**
   * Teach THIS app's error boundary about errors it cannot recognize on its own
   * -- typically a third-party library whose error classes you cannot modify
   * (`FJS-D580`). A mapper returns a FrameworkError, or null to decline; the
   * most recently declared is asked first, so an app overrides a library's
   * mapping, and a mapper that throws is skipped. If you own the error class,
   * give it a numeric `status` instead: that needs no declaration.
   *
   *   createApp({ errorMappers: [e => e instanceof CardError ? new PaymentRequired(e.message) : null] })
   *
   * A plugin adds its own with `app.errorMapper(fn)`.
   */
  errorMappers?: ErrorMapper[]

  /**
   * The principal the app's OWN background work runs as.
   *
   * Deferred work started by nobody — a cron sweep, a boot-time reconciliation
   * — has no caller to inherit, and no caller is STRANGER(0). This is the one
   * place an app says who it is when it acts on its own behalf, and it is
   * graded by the app's own `getLevel` like any other principal:
   *
   *   createApp({ system: { id: 'system', role: 'system', … } })
   *
   * Declaring none is a valid answer — an app whose background work touches
   * nothing gated needs no system identity, and inventing one would hand every
   * app a privileged principal it never asked for.
   */
  system?:      import('../auth/types.ts').SessionContext

  /**
   * The application's database client, exposed as `app.db`.
   *
   * Accepts a Litestone client or any plain table-shaped object —
   * the service base adapts the latter. When the client exposes `$setAuth`,
   * per-request scoping is installed automatically as an app-level around hook,
   * so `$.db` is always the caller-scoped client and row policies see
   * who is asking.
   *
   * That used to be a manual step:
   *
   *   app.hooks({ around: { all: [withLitestoneDb(db)] } })
   *
   * which is an option with exactly one correct answer — omitting it left
   * services running against an unscoped client. Passing `db` here does it.
   */
  db?:          unknown
  /**
   * Claims resolved per REQUEST and put on the principal, before the Data
   * boundary scopes the client from it (`FJS-D361`).
   *
   * A tenant claim and a per-request standing are the same thing — a value this
   * caller holds for THIS call, one read by a tenancy predicate and one by the
   * gate — and until this existed the only route onto the principal was
   * `sessionFields`, fixed at sign-in. That is one tenant per session, which
   * cannot express a person who belongs to several accounts and holds a
   * different authority in each.
   *
   *   createApp({ db, principal: async (ctx, user) => ({ workspaceId, memberRole }) })
   *
   * Runs for every request, a guest's included — `user` is null for one — and
   * may not set `id`: a claim says what a caller holds, never who they
   * are. `membershipClaim()` is the shipped resolver for a session and
   * `bearerClaim()` for a token with no session; neither can emit a claim it
   * did not verify.
   *
   * A LIST runs each in order and merges, refusing a claim name two of them
   * emit (`FJS-D522`); a precedence between two sources is a plain function
   * carrying a `describe()` list of what it composes (`FJS-D694`).
   */
  principal?:   import('./litestone.ts').PrincipalSetting

  /**
   * This tenant's configuration, resolved per tenant and memoized (`FJS-D126`).
   *
   * A resolver rather than a declaration, on `FJS-D361`'s ground: the source is
   * a row for one app, a file for another and a control plane for a third.
   *
   *   createApp({
   *     tenantConfig: {
   *       resolve: id => db.asSystem().tenantSettings.findUnique({ where: { id } }),
   *       keys:    ['name', 'mail.from', 'branding.logo'],
   *     },
   *   })
   *
   * `keys` is required and is the half that makes it safe: only the paths it
   * names apply, a resolver answering anything else is refused by name, and
   * `RESERVED_CONFIG_PATHS` is refused at boot.
   */
  tenantConfig?: TenantConfigOptions
  /**
   * The tenant registry, for a schema declaring `tenancy { strategy database }`
   * — one SQLite file per tenant, so the CLIENT changes per request.
   *
   * Passing it installs `withTenantDb` in place of `withLitestoneDb`: each call
   * resolves its tenant the way the schema's `resolve` declares (a subdomain, a
   * header, a claim), and `$.db` is that tenant's caller-scoped
   * client. A call with no request behind it names its tenant with
   * `{ locals: { tenantId } }`.
   *
   * `db` and `tenants` are alternatives, not a pair: one `$.db` cannot
   * be assigned by two hooks. `strategy row` needs neither — the schema's own
   * policies scope every query — so pass `db` there as usual.
   */
  tenants?:     import('./litestone.ts').TenantRegistryLike
}

// ─── ServiceCaller — returned by app.service(name) ───────────────────────
// The canonical way to call a service from inside a hook, another service,
// a scheduler job, or anywhere else that has access to app.
//
//   ctx.app.service('users').get(userId)               ← inherits the caller
//   ctx.app.service('audit').create({ action: 'x' },
//                   { user: null })          ← deliberately as nobody
//   ctx.app.service('servers').call('reboot', id)      ← call a custom method
//
// The second argument is CallOptions, not Feathers' `params`. What varies per
// call goes there — auth, directives, locals — and identity is not one of those
// things by default, because it belongs to the request rather than the call.
// call() is consistent with client.service(name).call() on the browser client.

// ─── Internal service call options ───────────────────────────────────────
// CallOptions is defined in bridge.ts (single source). Re-exported here
// for the public surface. ServiceParams is GONE — there is no params bag.
export type { CallOptions } from './context.ts'

/**
 * Where `CallOptions` sits in each `ServiceCaller` method's argument list.
 *
 * A fact about the interface below, and it lives beside it because every reader
 * of it is outside this package. A caller that has a principal and a method NAME
 * — `@frontierjs/testing`'s `as(user).service(x)`, an agent surface dispatching a
 * tool — cannot bind one without this, and the shape of the mistake is silent:
 * an option object landing one argument early is read as `data` or as a query,
 * and the call runs as STRANGER. The gate then refuses, the row policy filters
 * to nothing, and an empty list reads as a correct answer (`FJS-097`).
 *
 * A method missing from this table is a method nobody outside can call on
 * somebody's behalf, so `call-options-at.test.ts` grades it against a REAL
 * caller in both directions. That tripwire used to live in the consumer, where
 * it could only fire after the interface had already shipped.
 */
export const CALL_OPTIONS_AT: Readonly<Record<string, number>> = Object.freeze({
  find: 1, get: 1, create: 1, remove: 1, restore: 1,
  // `aggregate(spec, opts)` — the spec is data, so the options sit where find's
  // do (`FJS-D226`).
  aggregate: 1,
  patch: 2, update: 2,
  // `call(name, id, data, opts)` — the method name is the first argument, so
  // everything shifts by one.
  call: 3,
  // Hook-bypass twins — same signatures, minus the pipeline.
  _find: 1, _get: 1, _create: 1, _remove: 1, _restore: 1,
  _patch: 2,
})

export interface ServiceCaller {
  /**
   * Returns the LIST ENVELOPE — `{ kind:'list', object, data, errors, total?, limit?, offset? }`
   * — not a bare array. The rows are `result.data`.
   *
   * Pass directives to paginate:
   *   app.service('posts').find({ status: 'open' }, { directives: { limit: 10 } })
   */
  find(query?: Record<string, unknown>, opts?: CallOptions): Promise<unknown>
  /**
   * Counts, sums and groups. `by` makes it a group-by and the answer is the
   * list envelope; without one it is a single row (`FJS-D226`).
   *
   *   app.service('orders').aggregate({ where: { status: 'paid' }, _sum: { total: true } })
   *
   * The spec is the body an HTTP caller sends, graded by the same allow-list —
   * one shape whether the caller is a hook, a job or a browser.
   */
  aggregate(spec?: Record<string, unknown>, opts?: CallOptions): Promise<unknown>
  get(id: string | number, opts?: CallOptions): Promise<unknown>
  get(query: Record<string, unknown>, opts?: CallOptions): Promise<unknown>
  /** An array is the bulk form and answers the list envelope; a service refuses it without `allowBulk`. */
  create(data: Record<string, unknown> | Record<string, unknown>[], opts?: CallOptions): Promise<unknown>
  patch(id: string | number, data: Record<string, unknown>, opts?: CallOptions): Promise<unknown>
  patch(query: Record<string, unknown>, data: Record<string, unknown>, opts?: CallOptions): Promise<unknown>
  update(id: string | number, data: Record<string, unknown>, opts?: CallOptions): Promise<unknown>
  update(query: Record<string, unknown>, data: Record<string, unknown>, opts?: CallOptions): Promise<unknown>
  remove(id: string | number, opts?: CallOptions): Promise<unknown>
  remove(query: Record<string, unknown>, opts?: CallOptions): Promise<unknown>
  restore(id: string | number, opts?: CallOptions): Promise<unknown>
  restore(query: Record<string, unknown>, opts?: CallOptions): Promise<unknown>
  call(name: string, id?: string | number | null, data?: Record<string, unknown> | null, opts?: CallOptions): Promise<unknown>

  // ── Hook-bypass methods ────────────────────────────────────────────────────
  // Skip the hook pipeline — call the raw method directly.
  // Use when you explicitly don’t want side-effects (announce, audit, cache-bust).
  // For everything else, use the unprefixed methods.
  _find(query?: Record<string, unknown>, opts?: CallOptions): Promise<unknown>
  _get(id: string | number, opts?: CallOptions): Promise<unknown>
  _get(query: Record<string, unknown>, opts?: CallOptions): Promise<unknown>
  _create(data: Record<string, unknown> | Record<string, unknown>[], opts?: CallOptions): Promise<unknown>
  _patch(id: string | number, data: Record<string, unknown>, opts?: CallOptions): Promise<unknown>
  _patch(query: Record<string, unknown>, data: Record<string, unknown>, opts?: CallOptions): Promise<unknown>
  _remove(id: string | number, opts?: CallOptions): Promise<unknown>
  _remove(query: Record<string, unknown>, opts?: CallOptions): Promise<unknown>
  _restore(id: string | number, opts?: CallOptions): Promise<unknown>
  _restore(query: Record<string, unknown>, opts?: CallOptions): Promise<unknown>
}

// ─── Plugin slots ─────────────────────────────────────────────────────────
//
// Each `app.<slot>` a plugin installs, and what installs it. `App` types every
// one present (`FJS-D1138`), so a read nothing installed would be an
// `undefined` the types call impossible; the guard throws instead, naming the
// line to add. `'jobs' in app` answers whether it is there.

const APP_SLOTS = {
  auth:            "createApp({ auth }) or app.configure(auth({ auth })) from '@frontierjs/auth'",
  mail:            "app.configure(mail({ mailer })) from '@frontierjs/junction/mail'",
  ai:              "app.configure(ai({ doors })) from '@frontierjs/junction/ai'",
  conduit:         "app.configure(conduit()) from '@frontierjs/conduit'",
  jobs:            "app.configure(caravan()) from '@frontierjs/caravan'",
  mcp:             "app.configure(mcp()) from '@frontierjs/mcp'",
  oauth:           "app.configure(auth({ auth, oauth })) from '@frontierjs/auth'",
  outbox:          'app.configure(outbox())',
  commitments:     'app.configure(commitments())',
  notify:          "app.configure(notifications(...)) from '@frontierjs/notifications'",
  channels:        'app.configure(channels())',
  channel:         'app.configure(channels())',
  localPresence:   'app.configure(channels())',
  localPresenceOf: 'app.configure(channels())',
  addOpenApiPaths: 'app.configure(openapi(...))',
  webhooks:        'app.configure(webhooks(...))',
}

type AppSlot = keyof typeof APP_SLOTS

const slotGuard: ProxyHandler<object> = {
  get(target, key, receiver) {
    const value = Reflect.get(target, key, receiver)
    if (value === undefined && typeof key === 'string' && Object.hasOwn(APP_SLOTS, key)) {
      throw new Error(
        `[Junction] app.${key} is not configured — add ${APP_SLOTS[key as AppSlot]} in app.ts. ` +
        `Code that runs either way asks '${key}' in app first.`
      )
    }
    return value
  },
  has(target, key) {
    if (typeof key === 'string' && Object.hasOwn(APP_SLOTS, key)) return Reflect.get(target, key) !== undefined
    return Reflect.has(target, key)
  },
}

export function createApp(opts: AppOptions = {}): App {

  // Build config: defaultConfig → junction.config.js (loaded in start()) → opts.config
  // opts.config overrides are applied now synchronously.
  // junction.config.js is merged in start() — the first async opportunity.
  const config: AppConfig = opts.config
    ? deepMerge(defaultConfig, opts.config) as AppConfig
    : { ...defaultConfig } as AppConfig
  const _root = resolveAppRoot(opts.root)

  // Built here rather than in a start phase, because `assertOverridable` is a
  // BOOT-time refusal by design — a reserved path caught per request is a
  // production incident and one caught at construction is a failed start.
  //
  // The floor is passed as a thunk: `junction.config.js` is deep-merged into
  // `config` during the `load-config` phase, long after this runs, so a captured
  // reference would resolve every tenant over the pre-file defaults.
  if (opts.db && opts.tenants)
    throw new Error(
      '[Junction] createApp({ db, tenants }) — db and tenants are alternatives, not a pair: ' +
      'each installs the hook that assigns $.db, and two hooks leave the winner to ' +
      "hook order. A tenanted app passes `tenants`; `strategy row` passes `db`."
    )

  if (opts.tenantConfig && !opts.tenantConfig.keys?.length)
    throw new Error(
      '[Junction] createApp({ tenantConfig }) needs tenantConfig.keys — the dotted ' +
      'config paths a tenant may override. Without it the resolver could reach any ' +
      'key at all, and which keys a tenant may set is the half that makes per-tenant ' +
      'configuration safe rather than the half that makes it work.'
    )

  // A getLevel that grades `id == null` as STRANGER(0), the scaffold's among
  // them, refuses every job run as the app, each with a level-0 error that
  // names the job's model and not this option (FJS-3538).
  if (opts.system && (opts.system as { id?: unknown }).id == null)
    throw new Error(
      '[Junction] createApp({ system }) — the principal has no id. Background work ' +
      "runs as it, and a getLevel that grades a principal by id reads this one as " +
      "STRANGER(0) and refuses every job. Give it one: system: { id: 'system', … }."
    )

  // A policy admits the app's own principal by `auth().isSystem` (FJS-D1013).
  // Left to each app, a principal that forgot it finds no row and the move it
  // was making answers null with nothing said.
  if (opts.system) opts = { ...opts, system: { ...opts.system, isSystem: true } }

  const tenantConfigStore: TenantConfigStore | null = opts.tenantConfig
    ? createTenantConfigStore(() => config, opts.tenantConfig)
    : null

  // Every route registered through app.get/post/put/patch/delete is mounted
  // under this. Normalized — an app may write 'api', '/api' or '/api/'.
  // Each registration is recorded, since a prefix stated only in
  // junction.config.js arrives after a plugin's register() has mounted its
  // routes, and `rebasePrefix` moves them (`FJS-3072`).
  let _apiPrefix = normalizePrefix(config.apiPrefix)
  const _prefixed: Array<{ method: HttpMethod | 'WS', path: string }> = []
  const prefixPath = (method: HttpMethod | 'WS', path: string): string => {
    _prefixed.push({ method, path })
    return `${_apiPrefix}${path}`
  }
  const rebasePrefix = (): void => {
    const next = normalizePrefix(config.apiPrefix)
    if (next === _apiPrefix) return
    for (const { method, path } of _prefixed) {
      if (method === 'WS') http.moveWs(`${_apiPrefix}${path}`, `${next}${path}`)
      else http.router.move(method, `${_apiPrefix}${path}`, `${next}${path}`)
    }
    _apiPrefix = next
  }

  // ── Subsystems ───────────────────────────────────────────────────────
  const logger    = opts.logger ?? createLogger({ level: opts.logLevel })
  // The parsed schema, for the moves a model declares (`FJS-1255`). A tenanted
  // app has no `app.db`, and its registry carries the schema every tenant
  // shares. Read guarded: an unknown property off a Litestone client throws by
  // design, and a plain client has no schema to give.
  const services  = new ServiceRegistry(() => {
    try {
      return (app.db as { $schema?: unknown } | undefined)?.$schema
        ?? (app.tenants as { schema?: unknown } | undefined)?.schema
    } catch { return null }
  })
  // app.service(name) caller memo — see service() below.
  const _serviceCallers = new Map<string, ServiceCaller>()
  // Signal handler installed by start(), removed by stop() — kept here so
  // repeated start() calls never register duplicates.
  // Authoring mistakes found while starting, reported together by the
  // `check-authoring` phase. Collected rather than thrown where they are found:
  // an app has a config, N service files and a hook table, so throwing on the
  // first makes fixing them serial — one boot per typo (`FJS-D199`).
  const _authoringFindings: string[] = []
  // A second applyConfigFile() would push every finding above twice.
  let _configFileApplied = false
  // start() is once per app, and this is not `started`: `stop()` clears that
  // one, and a second start() then reached `security-headers` and died on
  // `Cannot add middleware after the router is built` — an internal sentence
  // about a router for a caller whose mistake was calling start() again.
  let _everStarted = false
  // The one shutdown under way or done, handed to every later stop().
  let _stopping: Promise<void> | null = null
  let _signalHandler: (() => void) | null = null
  // Set when a step of stop() gave up on work still running -- a plugin past
  // its budget, a request past the drain. The signal handler exits 1 on it
  // (`FJS-3944`).
  let _shutdownCutShort = false
  let _rejectionHandler: ((reason: unknown) => void) | null = null
  let _exceptionHandler: ((err: Error) => void) | null = null

  // One way out of a crash, shared by both handlers. Exits 1 whichever way it
  // goes — a crash that shut down tidily is still a crash, and reporting 0
  // there is the same lie the deadline exists to stop.
  // Shut a set of plugins down, reverse order, each bounded. Two callers and
  // they are not the same list: `stop()` passes every plugin, and a `boot()`
  // that threw passes the ones that had already booted — which is why this is a
  // parameter rather than a closure over `plugins`.
  //
  // Bounded and logged rather than thrown: a plugin whose `shutdown()` never
  // settles used to take the whole list with it, so the caravan pool, the
  // outbox relay and the litestone close never ran. A step that silently did
  // not run is the failure this exists to stop.
  const shutdownPlugins = async (list: Plugin[]): Promise<void> => {
    const pluginMs = shutdownBudgets(config).pluginTimeout
    for (const plugin of [...list].reverse()) {
      if (!plugin.shutdown) continue
      try {
        await withDeadline(
          Promise.resolve(plugin.shutdown(app)),
          pluginMs,
          () => {
            _shutdownCutShort = true
            logger.error(
              `plugin '${plugin.name}' shutdown did not finish within ${pluginMs}ms — skipped`)
          },
        )
      } catch (err) {
        logger.error(`plugin '${plugin.name}' shutdown failed`, err as Error)
      }
    }
  }

  // A silent logger drops the crash line, and the exit below is 1: the run
  // ends red naming nothing (`FJS-747`). stderr is the floor under the logger.
  const crashLine = (what: string, err?: unknown) => {
    logger.error(what, err as Error)
    if (logger.level === 'silent') {
      const detail = err === undefined ? '' : `${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`
      process.stderr.write(`${what}\n${detail}`)
    }
  }
  // `app:crash` listeners run before the drain and inside the same deadline
  // (`FJS-D2185`): a drain that hangs never reaches a ping queued behind it,
  // and two budgets in a row would outlast the container's stop grace. A
  // second throw, from a listener or from the drain, is logged and starts
  // nothing: two `stop()`s race each other's closes.
  let _crashing = false
  const crashStop = (what: string, err: unknown) => {
    crashLine(what, err)
    if (_crashing) return
    _crashing = true
    const ms      = shutdownBudgets(config).timeout
    const pingMs  = Math.min(CRASH_PING_MS, ms)
    const started = Date.now()
    withDeadline(events.emit('app:crash', { message: what, error: err }), pingMs, () => {
      crashLine(`[App] app:crash listeners did not finish within ${pingMs}ms — stopping without them`)
    })
      .catch(() => {})
      .then(() => withDeadline(app.stop(), Math.max(0, ms - (Date.now() - started)), () => {}))
      .then(() => process.exit(1))
      .catch(() => process.exit(1))
  }
  // What `autoload-services` decided, kept so the banner can report a miss.
  let _servicesDir: ServicesDirResolution = { dir: null, source: 'none', probed: [] }
  const events    = createEventBus()
  const telemetry = createEventBus()
  const cache     = createMemoryCache({
    defaultTtl: config.cache.defaultTtl,
    maxSize:    config.cache.maxSize,
  })
  // Held until `start-work`: a job an app or plugin registers fires only in
  // a process that serves.
  const scheduler = createScheduler({ held: true })

  // ── Database (optional) ──────────────────────────────────────────────
  // One way in (`FJS-D641`): a client you built — Litestone, or anything
  // table-shaped that the service base can adapt. It lands on app.db, so
  // services and hooks have one place to look. If the client supports
  // $setAuth, per-request scoping is installed further down — see
  // "Litestone scoping".
  const db: unknown = opts.db

  const errorMappers: ErrorMapper[] = [...(opts.errorMappers ?? [])]

  // What `config.http` states of the transport. Read again after the config
  // file is merged, since the transport is built before it (`FJS-3717`).
  const httpOptionsFromConfig = (): HttpTransportOptions => ({
    maxBodySize: config.http.maxBodySize,
    compress:    config.http.compress,
    // Both timers, from the config an app already writes. The runtime's own
    // was reachable from nowhere, so its 10-second default reset every slower
    // request with no status and no log line (`FJS-756`).
    idleTimeout:    config.http.idleTimeout,
    requestTimeout: config.http.requestTimeout,
    tls:            config.http.tls,
    maxConcurrentRequests: config.http.maxConcurrentRequests,
    ddos:       config.http.ddos,
    static:      config.http.static,
    // Which forwarding headers to believe. Declared, never guessed: absent
    // behind a proxy means every caller shares the proxy's bucket, and this
    // was passed from nowhere at all until `FJS-744` — so the transport's
    // option was unreachable and that was the state every deployed app was in.
    trustProxy:  resolveTrustProxy(config.http.trustProxy, process.env.FRONTIER_TRUST_PROXY),
    // How much junction holds for a socket that is not draining before it
    // closes it. See outbox.ts — past Bun's own buffer a frame is DROPPED,
    // which is silent at every layer above it.
    wsMaxQueued: config.http.wsMaxQueued,
    ws:          config.http.ws,
    powered:     config.http.powered,
  })

  const http      = new HttpTransport({
    errorMappers,
    port:        config.port,
    hostname:    config.hostname,
    ...httpOptionsFromConfig(),
    auth:        opts.auth,
    credentials: opts.credentials,
    // Cookie mode is normally declared by the auth plugin, which calls
    // http.setAuthCookie() from its own register(). This is the path for a
    // hand-rolled IAuth that issues its own cookie.
    authCookie:  (config as Record<string, unknown>).auth
      ? ((config as { auth?: { cookie?: string } }).auth?.cookie ?? null)
      : null,
    onError:     (err) => {
      // The transport announces every throw before errorResponse maps it, so
      // a 404/409/429 a raw route means would log beside a real 500 with a
      // stack. A refusal is the caller's answer; only a 5xx is the app's error.
      if ((toFrameworkError(err, app).status) < 500) return
      // Through the app's logger, not console: in production the logger is
      // JSON and this was the one thing in the stream that was not, so the
      // errors were the lines a log query could not reach.
      logger.error('http error', err)
      events.emit('error', err)
    },
    onWarn:      (message, meta) => logger.warn(message, meta),
  })

  // ── Plugin registry ──────────────────────────────────────────────────
  const plugins: Plugin[] = []
  let started = false   // set to true once app.start() completes

  // ── App-level hooks ──────────────────────────────────────────────────
  let appHooks: HookMap = {}

  // The around hook that puts `$.db` on a call, once installed below —
  // what `withDb` runs outside one.
  let dataHook: import('./hooks.ts').AroundHook | null = null
  const tenantClientObservers = new Set<(client: unknown, tenantId: string) => void>()

  // ── Build the app object ─────────────────────────────────────────────
  const body: Omit<App, AppSlot> & Partial<Pick<App, AppSlot>> = {
    config,
    root: _root,
    // The OPTION stays `unknown` and the field is `AppDb`, which is the one
    // place those two meet. Narrowing the option too would mean an app that
    // augments `AppDb` could no longer pass the plain table-shaped object
    // the service base adapts — permissive in, typed out.
    db: db as AppDb,
    tenants: opts.tenants,
    logger,
    services,
    events,
    telemetry,
    cache,
    scheduler,
    http,
    auth:    opts.auth,

    // ── Service caller ────────────────────────────────────────────────
    service(name: string): ServiceCaller {
      // Callers are pure over (name, app) — memoize so hot paths that call
      // app.service('x') per request/hook don't rebuild the ~20-method
      // caller object and its closures every time. Service lookup stays
      // lazy (inside call()/bypasses), so a caller obtained before the
      // service registers still works afterwards.
      const memoized = _serviceCallers.get(name)
      if (memoized) return memoized

      // Builds an internal-call ServiceContext. auth propagated as a frozen
      // shared reference (see freezeUser), locals fresh {} (never inherits
      // caller's — kills the shared-mutation footgun). Request-wide metadata
      // is NOT passed here; it rides AsyncLocalStorage (requestMeta()).
      function makeCtx(
        method: ServiceMethod,
        id:     string | number | null,
        data:   Record<string, unknown> | Record<string, unknown>[] | null,
        query:  Record<string, unknown> = {},
        opts:   CallOptions = {}
      ): ServiceContext {
        return withCallEffects(hookContext({
          service:   name,
          method,
          type:      'before',
          transport: opts.transport ?? 'internal',
          model:     name,
          id:        id ?? null,
          query,
          // Internal callers paginate through CallOptions:
          //   app.service('posts').find({}, { directives: { limit: 10 } })
          directives: opts.directives ?? {},
          data,
          // Per call and never inherited: the row THIS writer read. An mcp
          // tool states it for a view, and a held write replayed in-process
          // states it for the device that read it.
          base: opts.base ?? null,
          // PROPAGATES. A caller that says nothing inherits the request's
          // principal from the ALS store the bridge already wraps the whole
          // pipeline in; a caller that says `{ user: null }` means *as
          // nobody* and gets it. Absent ≠ null, tested with `in` rather than
          // `??` — the same rule Invariant 9 makes about a patch, and here it
          // is what lets a service deliberately read as a stranger would.
          user: resolvePrincipal(opts),
          // Propagates, like the principal and for the same reason: an audit
          // hook three calls deep has no other route to the IP of the request
          // that caused the write. `{}` when there is no request at all.
          caller: inheritedCaller(),
          route:  {},
          locals: opts.locals ? { ...opts.locals } : {},
          // Fresh, like locals: a transient value belongs to the call that
          // carried it, and an internal call carries its own payload.
          transients: {},
          reserved:   {},
          app:       app,
          result:    null,
          error:     null,
          statusCode: undefined,
          dispatch:   undefined,
          signal:     opts.signal ?? NEVER_ABORTED,
          raw:        null,
        }))
      }

      // Takes the context unbuilt: makeCtx refuses a principal with no
      // `userId`, and built by a caller method that is not async, that refusal
      // throws past a .catch() instead of rejecting.
      async function call(build: () => ServiceContext): Promise<unknown> {
        const ctx = build()
        const svc = services.get(name)
        if (!svc) throw new NotFound(`Service '${name}' not found`)
        // The bridge's own refusal, because an in-process caller can be
        // carrying a wire's query -- an mcp tool, or a custom method handing
        // its input to find (`FJS-D609`, Invariant 10). Here rather than in
        // makeCtx so it rejects the promise instead of throwing past a .catch().
        refuseBadDirectives(ctx.query)
        await callService(svc, ctx, app._appHooks, app.events, app.telemetry)
        // Same rule as the HTTP boundary: a list keeps its envelope, a single
        // unwraps to the record.
        //
        // This used to flat-unwrap to `.data` for every method, so
        // `app.service('posts').find()` returned a bare array and total/limit/
        // offset were unreachable from anywhere except curl. Identical call,
        // two different answers depending on who was asking.
        return unwrapResult(ctx.result)
      }

      // A bypass call skips the hooks an app wrote and keeps the data hook,
      // which is what puts the caller's scoped client on it. Without it the
      // model base finds only the unscoped app.db and refuses.
      async function bypass(
        method: '_find' | '_get' | '_create' | '_patch' | '_remove' | '_restore',
        build:  () => ServiceContext,
      ): Promise<unknown> {
        const svc = services.get(name)
        if (!svc) throw new NotFound(`Service '${name}' not found`)
        const ctx = build()
        let out: unknown
        const run = async () => { out = await svc[method](ctx) }
        await enterCall(ctx, () => dataHook ? dataHook(ctx, run) : run())
        return out
      }

      const caller: ServiceCaller = {
        find(query?: Record<string, unknown>, opts?: CallOptions) {
          return call(() => makeCtx('find', null, null, query ?? {}, opts))
        },
        // The spec travels as DATA, which is where an HTTP caller puts it —
        // `parseAggregate` reads one shape whoever is asking, and ctx.query
        // stays what every hook narrows.
        aggregate(spec?: Record<string, unknown>, opts?: CallOptions) {
          return call(() => makeCtx('aggregate' as ServiceMethod, null, spec ?? {}, {}, opts))
        },
        get(idOrQuery: string | number | Record<string, unknown>, opts?: CallOptions) {
          if (typeof idOrQuery === 'object') {
            return call(() => makeCtx('get', null, null, idOrQuery, opts))
          }
          return call(() => makeCtx('get', idOrQuery, null, {}, opts))
        },
        create(data: Record<string, unknown> | Record<string, unknown>[], opts?: CallOptions) {
          return call(() => makeCtx('create', null, data, {}, opts))
        },
        patch(idOrQuery: string | number | Record<string, unknown>, data: Record<string, unknown>, opts?: CallOptions) {
          if (typeof idOrQuery === 'object') {
            return call(() => makeCtx('patch', null, data, idOrQuery, opts))
          }
          return call(() => makeCtx('patch', idOrQuery, data, {}, opts))
        },
        update(idOrQuery: string | number | Record<string, unknown>, data: Record<string, unknown>, opts?: CallOptions) {
          // update is patch's full-replace sibling; same routing.
          if (typeof idOrQuery === 'object') {
            return call(() => makeCtx('update' as ServiceMethod, null, data, idOrQuery, opts))
          }
          return call(() => makeCtx('update' as ServiceMethod, idOrQuery, data, {}, opts))
        },
        remove(idOrQuery: string | number | Record<string, unknown>, opts?: CallOptions) {
          if (typeof idOrQuery === 'object') {
            return call(() => makeCtx('remove', null, null, idOrQuery, opts))
          }
          return call(() => makeCtx('remove', idOrQuery, null, {}, opts))
        },
        restore(idOrQuery: string | number | Record<string, unknown>, opts?: CallOptions) {
          if (typeof idOrQuery === 'object') {
            return call(() => makeCtx('restore', null, null, idOrQuery, opts))
          }
          return call(() => makeCtx('restore', idOrQuery, null, {}, opts))
        },
        call(methodName: string, id?: string | number | null, data?: Record<string, unknown> | null, opts?: CallOptions) {
          return call(() => {
            const ctx = makeCtx(methodName as import('../core/context.ts').ServiceMethod, id ?? null, data ?? null, {}, opts)
            ctx.method = methodName
            return ctx
          })
        },

        // ── Hook-bypass methods ─────────────────────────────────────────────────
        // Calls the raw underlying method directly — no hook pipeline.
        // Intentional escape hatch: reading inside a hook without re-triggering
        // hooks, job handlers that don’t want side-effects, migration scripts.

        _find(query?: Record<string, unknown>, opts?: CallOptions) {
          return bypass('_find', () => makeCtx('find', null, null, query ?? {}, opts))
        },
        _get(idOrQuery: string | number | Record<string, unknown>, opts?: CallOptions) {
          if (typeof idOrQuery === 'object') {
            return bypass('_get', () => makeCtx('get', null, null, idOrQuery, opts))
          }
          return bypass('_get', () => makeCtx('get', idOrQuery, null, {}, opts))
        },
        _create(data: Record<string, unknown> | Record<string, unknown>[], opts?: CallOptions) {
          return bypass('_create', () => makeCtx('create', null, data, {}, opts))
        },
        _patch(idOrQuery: string | number | Record<string, unknown>, data: Record<string, unknown>, opts?: CallOptions) {
          if (typeof idOrQuery === 'object') {
            return bypass('_patch', () => makeCtx('patch', null, data, idOrQuery, opts))
          }
          return bypass('_patch', () => makeCtx('patch', idOrQuery, data, {}, opts))
        },
        _remove(idOrQuery: string | number | Record<string, unknown>, opts?: CallOptions) {
          if (typeof idOrQuery === 'object') {
            return bypass('_remove', () => makeCtx('remove', null, null, idOrQuery, opts))
          }
          return bypass('_remove', () => makeCtx('remove', idOrQuery, null, {}, opts))
        },
        _restore(idOrQuery: string | number | Record<string, unknown>, opts?: CallOptions) {
          if (typeof idOrQuery === 'object') {
            return bypass('_restore', () => makeCtx('restore', null, null, idOrQuery, opts))
          }
          return bypass('_restore', () => makeCtx('restore', idOrQuery, null, {}, opts))
        },
      }

      _serviceCallers.set(name, caller)
      return caller
    },

    hooks(map: HookMap): void {
      appHooks = mergeHookMaps(appHooks, map)
      app._appHooks = appHooks
      // If start() has already compiled per-service pipelines, recompile them
      // with the new app-level hooks — otherwise the stale compiled pipelines
      // win in callService() and hooks added after start() silently never run.
      if (services.hasAppHooks) services.setAppHooks(appHooks)
    },

    principal(): import('../auth/types.ts').SessionContext | null {
      return requestMeta()?.user ?? null
    },

    async withDb<T>(fn: (db: unknown, user: import('../auth/types.ts').SessionContext | null) => T | Promise<T>): Promise<T> {
      if (!dataHook) return fn(app.db, app.principal())
      // The context a transport would build for an internal call: the principal
      // in scope and nothing a request carries. A resolver reads the tenant off
      // the request meta `runAs` set, as it does for a job's own service calls.
      const ctx = {
        app, user: app.principal(), locals: {}, caller: inheritedCaller(),
        route: {}, query: {}, directives: {}, reserved: {}, data: null, id: null,
      } as unknown as ServiceContext
      let out!: T
      // Entered as a call, so a principal resolver reading `$.db` reads this
      // context's client rather than the call that asked, or nothing.
      await enterCall(ctx, () => dataHook!(ctx, async () => { out = await fn(callDb(ctx), (ctx.user ?? null) as import('../auth/types.ts').SessionContext | null) }))
      return out
    },

    async principalFor(ctx) {
      const user = (ctx.user ?? null) as import('../auth/types.ts').SessionContext | null
      if (!dataHook) return { db: app.db as import('./litestone.ts').RawRouteCaller['db'], claims: {}, user }
      return resolveRawCaller(dataHook, app, ctx)
    },

    onTenantClient(observer) {
      tenantClientObservers.add(observer)
      return () => { tenantClientObservers.delete(observer) }
    },

    tenant(): string | null {
      // The CALL first, then the request. Under `strategy row` the tenant is
      // resolved per call — a claim on the principal, which a service may
      // legitimately re-resolve mid-request against a second tenant — so a
      // request-wide answer would be the wrong one for exactly the caller that
      // has two. Under `strategy database` and for work `runAs` opened, the
      // request-wide answer is the only one there is.
      //
      // Unless `runAs` stated a tenant from inside this very call: that is the
      // newer statement, and the one a service call in the block runs in. Read
      // as the call's, a job queued beside such a write went to the other tenant.
      const call = currentCall()
      const meta = requestMeta()
      if (call && meta?.tenantStatedIn === call) return meta.tenant ?? null
      return call?.locals?.tenantId ?? meta?.tenant ?? null
    },

    correlationId(): string | null {
      // The third of the three read at dispatch. Request-wide, unlike the
      // tenant: a correlation id names the REQUEST, and a service that
      // re-resolves a tenant mid-request is still inside the same one.
      return requestMeta()?.correlationId ?? null
    },

    loadTenantConfig(tenantId: string): Promise<AppConfig> {
      return tenantConfigStore
        ? tenantConfigStore.load(tenantId)
        : Promise.resolve(configFor(app, null))
    },

    invalidateTenantConfig(tenantId?: string): void {
      tenantConfigStore?.invalidate(tenantId)
    },

    // Read by `configFor` through its structural `ConfigHost`, and by
    // `junction principal`, which commits the allow-list.
    tenantConfig: tenantConfigStore,

    configFor(tenantId?: string | null): AppConfig {
      // Defaults to the tenant in scope, so the common call is `app.configFor()`
      // and naming one is the deliberate act. Same shape as `tenant()` above and
      // for the same reason: a caller who has to pass what the runtime already
      // knows will eventually pass the wrong one.
      return configFor(app, tenantId === undefined ? app.tenant() : tenantId)
    },

    async withDelegate(session, botId) {
      if (session?.id == null) throw new Error(
        '[Junction] app.withDelegate — a bot acts for a person, and this session names nobody.')
      if (isDelegated(session)) throw new Forbidden(
        'A bot is already acting for this person, and one bot cannot call another.')
      if (session.support) throw new Forbidden(
        'A bot cannot act inside a support session — the trail has room for one actor. End the episode first.')
      const resolve = 'auth' in app ? app.auth.sessionFor : undefined
      if (!resolve) throw new Error(
        `[Junction] app.withDelegate('${botId}') — the auth provider has no sessionFor(), ` +
        `so a bot's standing cannot be read. Implement IAuth.sessionFor.`)
      const bot = botId == null || botId === '' ? null : await resolve.call(app.auth, String(botId))
      if (!bot) throw Object.assign(new Error(
        `[Junction] app.withDelegate('${botId}') — no such principal, so nothing can act through it.`
      ), { code: 'PRINCIPAL_MISSING', userId: String(botId) })
      if (bot.userType !== 'bot') throw new Forbidden('Only a bot can act for somebody, and that account is not one.')
      return freezeUser(delegated(session, bot))
    },

    async runAs<T>(
      userId: string | null,
      optsOrFn: RunAsOptions | ((user: import('../auth/types.ts').SessionContext | null) => T | Promise<T>),
      maybeFn?: (user: import('../auth/types.ts').SessionContext | null) => T | Promise<T>,
    ): Promise<T> {
      // Two arities rather than an options bag on every call: naming a tenant
      // is the uncommon half, and `runAs(id, fn)` is what every existing caller
      // and every job that has no tenancy writes.
      const runOpts = typeof optsOrFn === 'function' ? {} : optsOrFn
      const fn      = typeof optsOrFn === 'function' ? optsOrFn : maybeFn
      if (!fn) throw new Error('[Junction] app.runAs — no function to run')

      const attester = runOpts.attestedBy
      if (attester) {
        if (userId === null) throw new Error(
          '[Junction] app.runAs(null, { attestedBy }) — the app\'s own principal has nobody to be vouched for. ' +
          'Name the person the attester proved.'
        )
        if (!attester.id || !attester.type) throw new Error(
          '[Junction] app.runAs — attestedBy needs an `id` and a `type`: the trail files the id as the actor ' +
          'and the type as its kind, and a blank of either is a row nobody can read.'
        )
      }

      const operator = runOpts.operator
      if (operator) {
        if (userId !== null) throw new Error(
          `[Junction] app.runAs('${userId}', { operator }) — an operator stands behind the app's own principal only. ` +
          'With a person in scope the person is the actor; run the work as runAs(null, { operator }).'
        )
        if (!operator.id || !operator.type) throw new Error(
          '[Junction] app.runAs — operator needs an `id` and a `type`: the trail files the id as the actor ' +
          'and the type as its kind, and a blank of either is a row nobody can read.'
        )
      }

      if (runOpts.delegate != null && (userId === null || attester || operator)) throw new Error(
        `[Junction] app.runAs — delegate '${runOpts.delegate}' acts for a person, so it needs a userId and ` +
        'neither attestedBy nor operator, which name another actor.')
      // An id the app looked up and did not find, which read as `null` would run as the person alone.
      if ('delegate' in runOpts && runOpts.delegate === undefined) throw new Error(
        `[Junction] app.runAs('${userId}', { delegate: undefined }) — name the bot, or say \`null\` for the person alone.`)
      const inScope = requestMeta()?.user
      const samePerson = userId !== null && String(inScope?.id) === String(userId)
      const delegate = 'delegate' in runOpts ? runOpts.delegate
        : samePerson && !attester ? delegateOf(inScope)?.id as string | undefined
        : null

      // An operator's work inside an episode would otherwise read as the
      // customer's own (`FJS-D2661`).
      if (runOpts.support != null && userId === null) throw new Error(
        '[Junction] app.runAs(null, { support }) — an episode stands behind a person, so it needs a userId.')
      if ('support' in runOpts && runOpts.support === undefined) throw new Error(
        `[Junction] app.runAs('${userId}', { support: undefined }) — pass the episode, or \`null\` for the person alone.`)
      const support = 'support' in runOpts ? runOpts.support
        : samePerson ? inScope?.support
        : null

      let user: import('../auth/types.ts').SessionContext | null = null

      if (userId !== null) {
        // ── The app's own principal is not a user and must not be looked up ──
        //
        // `createApp({ system })` declares who the app is when it acts on its
        // own behalf, and that principal is deliberately not a row anything can
        // log in as — `example`'s says so in as many words. So work enqueued
        // while it is in scope records its id, and `sessionFor` cannot answer:
        // every such job failed its full retry ladder with *no such principal*,
        // which reads as a deleted user and is the app saying its own name
        // (`FJS-467`).
        //
        // This is an identity check against a value the app itself supplied,
        // not the fallback the comment below refuses. The difference is the
        // whole point: falling back to `system` for an id that failed to
        // resolve would run a demoted user's work with authority they never
        // had, while matching the declared id runs the app's own work as the
        // app — which is what "no enqueuer resolves to createApp({ system })"
        // already promises for the case where nobody asked at all.
        const declared = opts.system as { id?: string } | undefined
        if (declared && declared.id !== undefined && String(declared.id) === String(userId)) {
          user = opts.system as import('../auth/types.ts').SessionContext
        } else {

        // Re-resolved, never restored from a snapshot — see the doc on App.runAs.
        // A provider that cannot answer says so by name rather than falling back:
        // falling back to the system principal would run a demoted user's work
        // with more authority than they ever had, and falling back to nobody
        // reinstates the STRANGER(0) refusal this exists to remove.
        const resolve = 'auth' in app ? app.auth.sessionFor : undefined
        if (!resolve) throw new Error(
          `[Junction] app.runAs('${userId}') — the auth provider has no sessionFor(), ` +
          `so a principal cannot be re-resolved. Implement IAuth.sessionFor, or run ` +
          `this work as the app itself with runAs(null, …).`
        )
        user = await resolve.call(app.auth, userId)
        if (!user) throw Object.assign(new Error(
          `[Junction] app.runAs('${userId}') — no such principal. The user was ` +
          `resolvable when this work was enqueued and is not now (deleted, or ` +
          `disabled). Deferred work outlives the caller; handle the absence.`
        ), { code: 'PRINCIPAL_MISSING', userId: String(userId) })
        }
      } else {
        user = opts.system ?? null
      }

      // A copy: `sessionFor` may hand back a shared object, and how THIS call
      // proved the person is not a fact about the person.
      if (attester?.method && user) user = { ...user, authMethod: attester.method }

      // The provider's own answer wins. One that has ended is still carried: it
      // names who asked for the work and grants nothing, and dropping it would
      // put an operator's queued job down to the customer (`FJS-D2661`).
      if (user && support && !user.support) user = { ...user, support }

      if (user && delegate != null) user = await app.withDelegate(user, delegate)

      const frozen = user ? freezeUser(user) : null
      const tenant = 'tenant' in runOpts ? runOpts.tenant : requestMeta()?.tenant
      const tenantStatedIn = 'tenant' in runOpts ? currentCall() : requestMeta()?.tenantStatedIn

      // Warmed here for the same reason the request hooks warm it: `$.config`
      // and `configFor` are property reads, so a job that names a tenant must
      // find the answer already resolved. A job is the caller most likely to
      // need one — a nightly mail run reads the from-address — and the least
      // likely to have a request behind it.
      if (tenant != null && tenantConfigStore) await tenantConfigStore.load(String(tenant))

      // Still the same request, so its id, trace and caller's address carry over.
      // The headers do not: they hold the emitter's bearer token and tenant, and
      // a claims resolver reading them would grant those to this principal.
      const outer  = requestMeta()
      const caller = outer?.caller && { ip: outer.caller.ip, userAgent: outer.caller.userAgent, headers: {} }

      return enterRequest(
        // An absent tenant INHERITS the one in scope, on the same rule `auth`
        // follows: saying nothing means say nothing, and `{ tenant: null }`
        // means this work belongs to no tenant deliberately.
        {
          origin: 'internal', user: frozen, tenant, tenantStatedIn, attestedBy: attester, operator, caller,
          correlationId: outer?.correlationId, traceparent: outer?.traceparent, tracestate: outer?.tracestate,
        },
        () => Promise.resolve(fn(frozen)),
      )
    },

    _appHooks: appHooks,
    _plugins:  [],

    _metricsSources: new Map<string, () => unknown>(),
    _readiness:    new Map<string, () => boolean | Promise<boolean>>(),
    _readinessApp: new Map<string, () => boolean | Promise<boolean>>(),
    draining: false,
    _devtools:        { status: 'off' as const },
    _devServices:     new Map<string, DevService>(),

    registerMetricsSource(name: string, fn: () => unknown): void {
      app._metricsSources.set(name, fn)
    },

    registerReadiness(name: string, fn: () => boolean | Promise<boolean>): void {
      app._readiness.set(name, fn)
    },

    registerDevService(name: string, svc: Omit<DevService, 'name'>): void {
      if (!name || !svc?.url) {
        throw new Error('registerDevService: a dev service needs a name and a url')
      }
      app._devServices.set(name, { name, ...svc })
    },

    async applyConfigFile(): Promise<void> {
      if (_configFileApplied) return
      _configFileApplied = true
      try {
        const junctionCfg = await loadConfig(_root ? configDirOf(_root) : null)
        const merged = deepMerge(
          junctionCfg as Partial<AppConfig>,
          (opts.config ?? {}) as Partial<AppConfig>,
        ) as AppConfig & Record<string, unknown>

        // Mutate `config` in place — preserve the object identity other
        // subsystems already captured at createApp time.
        for (const key of Object.keys(merged)) {
          (config as Record<string, unknown>)[key] = merged[key]
        }

        // A section nothing reads. Recorded rather than thrown here, so one
        // boot reports every one of them.
        // A plugin that states `configKeys` reads the section of its name.
        const owners: Record<string, readonly string[]> = {}
        for (const p of plugins) if (p.configKeys) owners[p.name] = p.configKeys

        for (const miss of unknownSections(merged._junction, Object.keys(owners))) {
          _authoringFindings.push(
            `junction.config.js declares '${miss.key}', which nothing reads` +
            (miss.nearest ? ` — did you mean '${miss.nearest}'?` : '.')
          )
        }
        for (const miss of unknownKeys(merged._junction, owners)) {
          _authoringFindings.push(
            `junction.config.js's '${miss.section}' declares '${miss.key}', which nothing reads` +
            (miss.nearest ? ` — did you mean '${miss.nearest}'?` : '.')
          )
        }
      } catch (err) {
        // loadConfig treats "file not found" as a normal miss. Reaching this
        // catch means a config file EXISTS but is broken — abort startup
        // rather than silently booting on defaults.
        throw new Error(`[Junction] Failed to load configuration: ${err instanceof Error ? err.message : err}`)
      }
      rebasePrefix()
      http.reconfigure(httpOptionsFromConfig())
      cache.reconfigure({ defaultTtl: config.cache.defaultTtl, maxSize: config.cache.maxSize })
      const { misfits } = shutdownBudgets(config)
      const urlMisfit   = publicUrlMisfit(config.publicUrl)
      if (urlMisfit) misfits.push(`${urlMisfit} (FRONTIER_API_URL or app.publicUrl)`)
      if (misfits.length) throw new Error(`[Junction] ${misfits.join('; ')}`)
    },

    errorMappers,

    errorMapper(mapper: ErrorMapper): () => void {
      errorMappers.push(mapper)
      return () => {
        const i = errorMappers.indexOf(mapper)
        if (i !== -1) errorMappers.splice(i, 1)
      }
    },

    own(name: string, value: unknown): void {
      // Read past the slot guard, which would throw on the free name.
      if (Reflect.get(body, name) !== undefined) {
        throw new Error(
          `[Junction] app.own('${name}') — that name is already owned. ` +
          `Two plugins cannot both own app.${name}; the second used to win ` +
          `silently and the first would stop working. Rename one, or have the ` +
          `owning plugin expose the other's surface deliberately.`
        )
      }
      // Non-writable, so `app.jobs = other` throws instead of winning silently.
      // Configurable so the owner can release the name (stop() does, for
      // serviceCache) -- a plain assignment cannot.
      Object.defineProperty(app, name, { value, enumerable: true, writable: false, configurable: true })
    },

    setAuth(auth: import('../auth/types.ts').SessionVerifier): void {
      // Patch auth into the HTTP transport via its public API — must be
      // called before start()
      http.setAuth(auth)
      // Mirror onto app.auth so plugins reading app.auth at register/boot
      // see the patched implementation (channels, custom plugins, etc.)
      app.auth = auth
    },

    configure(plugin: PluginInput): App {
      const p: Plugin = typeof plugin === 'function'
        ? { name: plugin.name || 'anonymous', register: plugin }
        : plugin

      // Run register() synchronously now. boot()/ready()/shutdown() are
      // queued and run during start() / _startForTest() / stop().
      // Run register sync so plugins that add routes / configure middleware
      // are visible immediately. This matches the documented contract:
      // "configure() runs register() synchronously".
      if (p.register) {
        let result: unknown
        try {
          result = p.register(app) as unknown
        } catch (err) {
          // Sync failure — fail LOUDLY at the configure() call site.
          // (Previously console.error'd and continued half-configured.)
          throw new Error(
            `Plugin "${p.name}" register() failed: ${err instanceof Error ? err.message : err}`,
            { cause: err }
          )
        }
        // register() is typed `=> void`, but TypeScript's void-return rule
        // still lets an async function through. Going on would leave the app
        // half set up, and a late rejection has nobody left to refuse.
        if (result && typeof (result as Promise<unknown>).then === 'function') {
          // The refusal below is the report; unhandled, this one kills the process.
          ;(result as Promise<unknown>).then(undefined, () => {})
          throw new Error(
            `Plugin "${p.name}" register() returned a Promise, and configure() does not await ` +
            `register(). Keep register() synchronous and move async setup into boot().`
          )
        }
      }

      if (started) {
        // App is already running — register() ran above. boot()/ready() can't,
        // their lifecycle is past. Warn so it's not silent.
        console.warn(
          `[Junction] configure('${p.name}') called after app.start() — ` +
          `register() ran, but boot() and ready() will NOT. ` +
          `Move configure() calls before start() to avoid this.`
        )
        return app
      }

      plugins.push(p)
      app._plugins = plugins.map(p => p.name)
      return app
    },

    // ── Route shortcuts ──────────────────────────────────────────
    // apiPrefix is applied HERE, and nowhere else. It used to be applied by
    // registerServiceRoutes alone, so a plugin's app.get() landed at the root
    // while every service beside it moved: four plugins hand-resolved
    // config.apiPrefix to compensate, @frontierjs/auth did not, and an app with
    // apiPrefix: '/api' served its services under /api and its login at /auth
    // (FJS-012). A route that must sit at the root — a fixed callback URL, a
    // probe path an orchestrator owns — goes through app.http.router directly,
    // which is the layer beneath this one and applies nothing.
    get(path, handler, opts)    { http.router.get(prefixPath('GET', path), handler, opts);       return app },
    post(path, handler, opts)   { http.router.post(prefixPath('POST', path), handler, opts);     return app },
    put(path, handler, opts)    { http.router.put(prefixPath('PUT', path), handler, opts);       return app },
    patch(path, handler, opts)  { http.router.patch(prefixPath('PATCH', path), handler, opts);   return app },
    delete(path, handler, opts) { http.router.delete(prefixPath('DELETE', path), handler, opts); return app },

    // ── WebSocket shortcut ────────────────────────────────────────
    ws(path, handlers, opts)  { http.ws(prefixPath('WS', path), handlers, opts); return app },

    // ── Startup ──────────────────────────────────────────────────
    // Both entry points run ONE ordered, named phase list (see startPhases
    // below). There used to be two hand-maintained sequences — start() and
    // _startForTest(), the latter documented as mirroring "phases 1, 4.5, 4.6"
    // — so the test path reimplemented a subset of production ordering and
    // drifted from it silently. Phases were also numbered 0, 0a, 0b, 0c, 1, 3,
    // 4, 4.5, 4.6, 5, 6, 7: decimals and gaps are what a sequence looks like
    // after it has been patched rather than redesigned. They are named now.

    /** Test-only lifecycle: every phase except the ones needing a port or
     *  process signal handlers. A rooted app reads its junction.config.js.
     *  Never call this in production — use start() instead. */
    async _startForTest(): Promise<void> {
      if (started) return          // idempotent — safe to call multiple times
      await startWithoutPort('test')
    },

    async _startOnce(): Promise<void> {
      if (started) return
      await startWithoutPort('once')
    },

    async start(): Promise<void> {
      await runStartPhases('serve')
    },

    // ── Stop ─────────────────────────────────────────────────────
    async stop(): Promise<void> {

      logger.info('[App] Shutting down...')

      // Before anything closes. Readiness answers 503 from here on, so a load
      // balancer stops choosing this process while it still has a drain's worth
      // of work to finish — the whole window this flag exists for (`FJS-693`).
      app.draining = true
      http.setDraining?.(true)
      _shutdownCutShort = false

      events.emit('app:shutdown')

      // Before the drain: a job firing from here on would run against a plugin
      // that has already closed.
      scheduler.destroy()

      // Stop accepting new connections, close the live ones, and give an
      // in-flight request a grace period to finish.
      //
      // The timeout is the TRANSPORT's now rather than a race out here, and the
      // difference is that losing it does something. The race resolved on the
      // timer and closed nothing: `stop()` reported *Shutdown complete* with a
      // client's socket still open, after waiting the full drain every time,
      // because Bun's graceful stop never resolves once a socket has been
      // upgraded. `http.stop(drainMs)` says goodbye to each socket, waits for
      // what is genuinely outstanding, and forces the server down (`FJS-460`).
      if (!await http.stop(shutdownBudgets(config).drainTimeout)) {
        _shutdownCutShort = true
        logger.error('[App] requests or sockets still open at the drain deadline were cut off')
      }

      // Shutdown plugins in reverse order, each bounded.
      //
      // A `shutdown()` that never settles used to take the whole list with it:
      // the loop stopped at that plugin and the caravan pool, the outbox relay
      // and the litestone close never ran. Bounded, one plugin hanging costs
      // its own step and nothing else — and it is LOGGED, because a step that
      // silently did not run is the failure this whole change is about.
      await shutdownPlugins(plugins)

      cache.destroy()

      // Destroy the per-app service cache (entries + GC timer). Created
      // lazily by cache-declaring services — see resolveCache in service.ts.
      const svcCache = app.serviceCache as { destroy(): void } | undefined
      if (svcCache) {
        try { svcCache.destroy() } catch {}
        delete app.serviceCache
      }

      // Detach signal handlers so a stopped app can be garbage-collected
      // and repeated app lifecycles in one process don't accumulate
      // listeners (MaxListeners warnings, stale apps kept alive).
      if (_signalHandler) {
        process.removeListener('SIGTERM', _signalHandler)
        process.removeListener('SIGINT',  _signalHandler)
        _signalHandler = null
      }
      if (_rejectionHandler) {
        process.removeListener('unhandledRejection', _rejectionHandler)
        _rejectionHandler = null
      }
      if (_exceptionHandler) {
        process.removeListener('uncaughtException', _exceptionHandler)
        _exceptionHandler = null
      }

      started = false

      logger.info('[App] Shutdown complete.')
      // NOTE: stop() no longer calls process.exit(). Standalone apps exit
      // via the signal handler installed in start(); tests and embedders
      // get a clean, non-fatal shutdown.
    }
  }
  // A second signal lands while the first stop() is still draining. Run again,
  // it closed every plugin under the requests being drained and exited early.
  const shutDown = body.stop
  body.stop = () => _stopping ??= shutDown()

  // Every reader — a plugin's register(), ctx.app, the caller — holds this one.
  const app = new Proxy(body, slotGuard) as App
  http.setApp(app)

  // ── Litestone scoping ──────────────────────────────────────────────────
  // A client exposing $setAuth is a Litestone client, and every request must
  // run against a caller-scoped copy of it — that is what makes @@gate and
  // @@allow see who is asking. Installing it is not a decision: without it
  // services run against the root client, policies compare against a null
  // auth() and match nothing, so the app looks broken rather than insecure.
  //
  // Installed here, after app.hooks() exists, so it composes with anything the
  // application adds later. ctx.user is populated by the transport bridge
  // before callService(), so it is always available by the time this runs.
  //
  // withLitestoneDb does the $setAuth itself, so this covers services built
  // for every service. Scoping used to live in one of two service factories,
  // so which one you chose silently decided whether your row policies worked.
  //
  // A tenant registry takes the same slot: the client is per REQUEST rather
  // than per app, so `withTenantDb` resolves it and assigns the same
  // `$.db`. Installing both would leave the assignment to hook order.
  checkPrincipalSetting(opts.principal)
  if (opts.tenants) {
    dataHook = withTenantDb(opts.tenants, opts.principal)
    app.hooks({ around: { all: [dataHook] } })
    Object.defineProperty(app, TENANT_REGISTRY, { value: opts.tenants })
    Object.defineProperty(app, TENANT_CLIENT_OBSERVERS, { value: tenantClientObservers })
    // Parked where `junction principal` can read it back. A resolver is wired
    // in application code, so nothing about a file tree can answer which one an
    // app ended up with — and that is the input every tenancy predicate in the
    // committed access snapshot compares against (`FJS-514`).
    if (opts.principal) Object.defineProperty(app, PRINCIPAL_RESOLVER, { value: opts.principal })
  } else if (db && typeof (db as { $setAuth?: unknown }).$setAuth === 'function') {
    dataHook = withLitestoneDb(db as never, opts.principal, opts.system)
    app.hooks({ around: { all: [dataHook] } })
    // Where a write came from, for the audit trail. Not a decision either: the
    // trail recorded who and what and nothing about the request, so an audit
    // row and the log lines from the same request could not be joined.
    installLogContext(db)
    // When a replayed write was made, for the stamps (`FJS-D469`).
    installMadeAt(db)
    registerAuditMetrics(app, db)
    // An app that cannot reach its database is not ready, and a probe that
    // never asks reads ok over a lost file. Registered on the plugin tier, so a
    // `health({ checks: { db } })` of the app's own replaces it.
    app.registerReadiness('db', () => (db as { $ping(): boolean }).$ping() === true)
    if (opts.principal) Object.defineProperty(app, PRINCIPAL_RESOLVER, { value: opts.principal })
    // Row tenancy scopes with policies rather than with a second database, so
    // there is nothing to swap — the failure mode is the opposite one, a
    // principal with no claim seeing an empty version of every screen.
    //
    // Installed only when the schema DECLARES row tenancy. A hook that no-ops
    // is not free: it is a line in every app's `app.snapshot.md` and a
    // frame in every stack trace, for a question most apps never ask. Probed
    // inside a try because reading an unknown property off a Litestone client
    // throws rather than answering undefined.
    let rowTenancy = false
    try { rowTenancy = (db as { $tenancy?: { strategy?: string } }).$tenancy?.strategy === 'row' } catch { /* not a Litestone client */ }
    if (rowTenancy) app.hooks({ before: { all: [tenantClaimGuard(db)] } })

    // A write that never went through a service announces nothing, so a job
    // writing with asSystem() left every open tab holding the stale row
    // (FJS-010). Not installed for a tenant registry: there the client is per
    // request rather than per app, so there is no single client to tap.
    announceDataWrites(app, db)
    // Every query on the telemetry bus, tapped once on the root client. It used
    // to be installed per request off the call's client, which is a `$setAuth`
    // proxy for a signed-in caller and throws on the probe (`FJS-673`).
    installQueryTelemetry(app, db)
  }


  // ─── Startup phases ──────────────────────────────────────────────────────
  //
  // ONE ordered list, shared by start() and _startForTest(). Phases marked
  // `needsHost` are skipped by the test lifecycle: they bind a port, install
  // process signal handlers, or announce.
  // Everything else runs identically in both, which is the point — the test
  // path can no longer drift from production ordering, because there is only
  // one ordering.

  interface StartPhase {
    name:       string
    /** Skipped by _startForTest() and _startOnce(): needs a port or signals. */
    needsHost?: boolean
    /** Skipped by _startOnce(): starts what acts on its own clock. */
    isWork?:    boolean
    run:        () => void | Promise<void>
  }

  /**
   * Fails startup when a plugin's `requires` is unmet — before ANY boot() runs,
   * so nothing is half-initialized when it throws.
   *
   * Checks order, not just presence: register() side effects land in configure()
   * order, so a dependency configured *after* its dependent is as broken as one
   * that is missing. That is exactly the notifications-after-mailer case, which
   * previously surfaced as a failed send long after startup.
   */
  function assertPluginRequirements(): void {
    const positionOf = new Map(plugins.map((p, i) => [p.name, i]))

    plugins.forEach((p, i) => {
      for (const need of p.requires ?? []) {
        const at = positionOf.get(need)
        if (at === undefined) {
          throw new Error(
            `[Junction] Plugin "${p.name}" requires "${need}", which is not configured. ` +
            `Add it with app.configure(...) before "${p.name}". ` +
            `Configured plugins: ${plugins.map(x => x.name).join(', ') || '(none)'}`
          )
        }
        if (at > i) {
          throw new Error(
            `[Junction] Plugin "${p.name}" requires "${need}", but "${need}" is ` +
            `configured AFTER it. Move app.configure() for "${need}" above "${p.name}".`
          )
        }
      }
    })
  }

  type StartMode = 'serve' | 'test' | 'once'

  // Two first requests of a test arrive together, and a second run of the phases
  // is refused as a restart. Cleared once settled, so a later call still asks.
  let starting: Promise<void> | null = null
  function startWithoutPort(mode: StartMode): Promise<void> {
    return starting ??= runStartPhases(mode).finally(() => { starting = null })
  }

  async function runStartPhases(mode: StartMode): Promise<void> {

    // A second start() used to reach `security-headers` and die on `Cannot add
    // middleware after the router is built` — an internal sentence about a
    // router, for a caller whose actual mistake was calling this twice. Refused
    // by name instead: an app is started once (FJS-D479), stopped or not, and a
    // config reload builds a new one.
    if (_everStarted) {
      throw new Error(
        `[Junction] this app has already been started` +
        (started ? ` and is still running${app.http?.port ? ` on ${app.http.port}` : ''}` : ' and stopped') +
        `. start() runs the whole phase list — middleware is applied, plugins ` +
        `boot, routes are registered — and none of it is repeatable: the router ` +
        `is built once and refuses middleware afterwards. A STOPPED app cannot ` +
        `be restarted either (\`FJS-D479\`); build a new one with createApp().`
      )
    }
    _everStarted = true
    _stopping = null

    // Set by `read-only-copy`, read by `start-work`.
    let copyAsOf: string | null = null

    const startPhases: StartPhase[] = [

      // Load junction.config.js and deep-merge into the live config.
      // Final priority: defaultConfig < junction.config.js < opts.config.
      // A rooted app reads it in every mode, or a test passes on a config
      // start() refuses (`FJS-D2112`); a rootless one only when it serves.
      { name: 'load-config', needsHost: !_root, run: () => app.applyConfigFile() },

      // Every middleware an app DECLARED, in the one order that works: cors
      // before csrf, so a preflight short-circuits ahead of the origin check.
      // One phase and one reader (`FJS-D256`) — a key installed from its own
      // site instead is a key the next reader does not know to look for.
      { name: 'config-middleware', run: () => applyConfiguredMiddleware(app, config) },

      // The plugins an app declared. Refuses a plugin declared here AND
      // configured by hand: that is two owners for one route, and which of them
      // wins is hook order. `plugins/declared.ts` is the one module under
      // plugins/ the core names (`FJS-D256`), so the core names no battery.
      { name: 'config-plugins', run: async () => (await import('../plugins/declared.ts')).applyConfiguredPlugins(app, config, plugins) },

      { name: 'check-plugin-requires', run: assertPluginRequirements },

      // The build this process serves, stated on every response and once per
      // socket. After `load-config`, because `config.build` may come from the
      // file; inert when nothing set one, which is every app nobody deployed.
      { name: 'resolve-build-id', run: () => {
        const id = resolveBuildId(config)
        if (id) config.build = id
        http.setBuildId(id)
      }},

      // Litestone's `readOnlyCopy()` is the one reader of the var, and junction
      // takes litestone as an optional peer, so it is imported rather than
      // named. Without litestone no answer carries the header and Outpost
      // routes no copy, which is the closed way to fail. A malformed value
      // throws here and refuses the boot (`FJS-D1996`).
      { name: 'read-only-copy', run: async () => {
        const litestone = await import('@frontierjs/litestone').catch(() => null)
        const copy = litestone?.readOnlyCopy?.() ?? null
        copyAsOf = copy ? copy.asOf.toISOString() : null
        http.setReadOnlyCopy(copyAsOf)
      }},

      // An attached service the environment does not bind is a refusal HERE,
      // where it names the service — not a 500 on the first request that
      // reaches it, hours after the deploy that caused it.
      //
      // After `load-config`, because the declaration usually arrives from
      // junction.config.js. NOT `needsHost`, so an app stating attachments in
      // `createApp({ config })` is graded under a test runner too — the same
      // split `autoload-services` reasons about, and for the same reason: the
      // check that only runs in production is the one nobody sees fail.
      { name: 'check-attachments', run: () => {
        const report = checkAttachments(config.attachments)
        for (const line of formatAttachmentSkips(report.skipped)) logger.warn(line)
        for (const r of report.results)
          for (const w of r.warnings) logger.warn(`[Junction] attachment ${r.name}: ${w}`)
        if (report.fatal.length) throw new Error(formatAttachmentRefusal(report.fatal))
      }},

      // `services/` and `routes/` beside `createApp({ root })`.
      //
      // NOT needsHost. Registering services reads a directory and builds
      // objects; it binds nothing, and `_startForTest` skips needsHost — an app
      // mounted by @frontierjs/testing would have ZERO services and every call
      // would answer `Service 'x' not found`, a 404 that reads like a wrong name.
      { name: 'autoload-services', run: async () => {
        _servicesDir = resolveServicesDir({ root: _root })

        if (_servicesDir.dir) {
          await autoloadServices({
            dir: _servicesDir.dir, registry: services,
            // Keyed like every other authoring finding, so a file that is both a
            // duplicate name AND throws is two sentences and not four.
            report: (_key, finding) => _authoringFindings.push(finding),
          })
          watchForNewServices({ dir: _servicesDir.dir, known: await findServiceFiles(_servicesDir.dir) })
        }

        const routesDir = resolveRoutesDir({ root: _root })
        if (routesDir) {
          await autoloadRoutes({
            dir: routesDir, app: app as unknown as Record<string, unknown>,
            report: (_key, finding) => _authoringFindings.push(finding),
          })
        }
      }},

      // Plugins do their async setup here — the full app exists by now.
      // Every authoring mistake this start() found, in one verdict, before any
      // plugin boots — so nothing is half-initialized when it refuses, and an
      // author fixes a config in one pass rather than one boot per typo
      // (`FJS-D199`). Refuse rather than warn: `warnings: []` is the shape
      // being replaced (`FJS-431`), and there is no permitting flag, because a
      // key that ought to be legal is a missing feature.
      { name: 'check-authoring', run: () => {
        // Services are collected HERE rather than pushed at construction: a
        // service is built at import and registered later, so the app has no
        // hold on it until now — and autoload runs one phase above, so a
        // service loaded off disk is in the registry by the time this asks.
        for (const svc of services.values()) {
          for (const f of (svc as { _authoringFindings?: string[] })._authoringFindings ?? [])
            _authoringFindings.push(f)
        }
        // An `answers:` naming a model the schema lacks would grade every
        // announcement of that method against nothing. Asked only where there
        // is a client to ask; a tenanted app has none until a tenant opens.
        if (app.db) {
          for (const svc of services.values()) {
            const s = svc as { name?: string; _answers?: Record<string, string> }
            for (const [method, model] of Object.entries(s._answers ?? {}))
              if (accessorIfModel(app.db, model) === null)
                _authoringFindings.push(
                  `service '${s.name}': ${method} declares answers '${model}', which is not a model in this schema.`)
          }
        }
        _authoringFindings.push(...platformMethodFindings(
          services.values() as Iterable<{ name?: string; _platformMethods?: string[] }>, app.db, opts.principal))
        // A schema that owes a transition at a time, with nothing installed to
        // keep the clock, owes it forever and nothing says so. A tenanted app
        // has no `app.db`, so its registry's parsed schema is asked instead —
        // opening a tenant to read a client would create a database file.
        //
        // Asked only of a process that keeps time: one that serves, or one
        // carrying the queue the sweep would run on. An app booted in-process
        // with neither is a harness whose test is the clock, and refusing it
        // made one declared commitment break every test file built over the
        // schema (`FJS-2708`); its test fires what is owed with `fireDue(app)` (`FJS-D938`).
        const keepsTime = mode === 'serve' || plugins.some(p => p.name === 'caravan')
        const db = app.db as { $commitments?: unknown[] } | undefined
        const registrySchema = (app as { tenants?: { schema?: { models?: Array<{ attributes: Array<{ kind: string }> }> } } })
          .tenants?.schema
        const owes = (db && typeof db === 'object' && '$commitments' in db && (db.$commitments?.length ?? 0) > 0) ||
          !!registrySchema?.models?.some(m => m.attributes.some(a => a.kind === 'commitment'))
        if (keepsTime && owes && !plugins.some(p => p.name === 'commitments'))
          _authoringFindings.push(
            `this schema declares @@commitment and no commitments() plugin is configured — ` +
            `nothing will make the transitions it owes. app.configure(commitments()), after caravan.`)
        if (_authoringFindings.length === 0) return
        throw new Error(
          `[Junction] ${_authoringFindings.length} authoring mistake(s) — this app declares ` +
          `things nothing reads:\n` +
          _authoringFindings.map(f => `    ${f}`).join('\n')
        )
      }},

      { name: 'boot-plugins', run: async () => {
        const booted: Plugin[] = []
        for (const plugin of plugins) {
          try {
            await plugin.boot?.(app)
            booted.push(plugin)
          } catch (err) {
            // Unwind. A boot that failed halfway left every earlier plugin's
            // pool, timer and connection alive with `shutdown()` never called,
            // so `start()` threw and the process went on holding them.
            //
            // The FAILING plugin is included: it is the one most likely to have
            // opened something before it threw, and a `shutdown()` that assumes
            // a completed boot throws into the same catch every other one does.
            booted.push(plugin)
            await shutdownPlugins(booted)
            throw new Error(`Plugin "${plugin.name}" boot failed: ${(err as Error).message}`)
          }
        }
      }},

      // A database that is not the schema's still answers health: no migration
      // runs at start (`FJS-D123`), so an app pointed at the wrong file, or two
      // apps in one process sharing one, hears about a missing table at the
      // first read of it (`FJS-1796`). A warning, not a refusal -- a fresh
      // deploy legitimately starts before `db push`. After boot-plugins, which
      // may create tables of their own; needsHost, because a test env builds
      // its tables after the app is mounted.
      { name: 'check-schema-gaps', needsHost: true, run: async () => {
        if (!db || typeof db !== 'object' || !('$schemaGaps' in db)) return
        const gaps = await (db as { $schemaGaps(): Promise<Array<{ db: string; model: string; table: string; missing: 'table' | string[] }>> }).$schemaGaps()
        if (!gaps.length) return
        logger.warn(
          `[Junction] the database does not hold this app's schema -- ` +
          gaps.map(g => g.missing === 'table'
            ? `${g.model}: no table '${g.table}'`
            : `${g.model}: table '${g.table}' lacks ${g.missing.join(', ')}`).join('; ') +
          `. Wrong file, or a migration not applied: \`litestone migrate apply\`.`)
      }},

      // Service routes are registered AFTER plugins so plugin middleware wraps
      // them. Registering at createApp() time would add them before
      // CORS/helmet/rateLimit patched the router, so they'd never get those headers.
      { name: 'service-routes', run: () => registerServiceRoutes(app) },

      // The route a local FileStorage's URLs name (`FJS-D1549`). After the
      // plugins, so their middleware wraps it, and after `load-config`, so the
      // prefix it reads is the final one.
      { name: 'local-files', run: () => mountLocalFiles(app, _apiPrefix, config.port) },

      // Compile merged hook pipelines for every service now, and for any service
      // registered later (e.g. in a plugin's ready(), or by user code after start()).
      { name: 'compile-hook-pipelines', run: () => services.setAppHooks(app._appHooks) },

      // The route cache `http.fetch()` reads. `listen` builds it too, but
      // `_startForTest()` skips `listen`, so a test that called `app.http.fetch`
      // straight after it got a 404 for every route it had just registered.
      { name: 'build-router', run: () => http.router.build() },

      // After the pipelines compile, so the first job a worker claims runs
      // through the hooks a request would. A work() that throws fails the
      // start: a serving process whose queue never started is not serving.
      //
      // A copy starts none of it. Its data is a day old: a cron would act on
      // stale state, a relay would send mail the live App already sent, and a
      // worker would claim jobs from a queue nothing else drains. Each plugin
      // whose work() is withheld is named, so a copy's log says what it is not
      // doing rather than looking like a quiet hour.
      { name: 'start-work', isWork: true, run: async () => {
        if (copyAsOf) {
          const withheld = plugins.filter(p => p.work).map(p => p.name)
          logger.info(
            `[Junction] read-only copy as of ${copyAsOf}: no scheduler` +
            (withheld.length ? `, and no work() from ${withheld.join(', ')}` : '') + `.`)
          return
        }
        scheduler.arm()
        for (const plugin of plugins) {
          try {
            await plugin.work?.(app)
          } catch (err) {
            throw new Error(`Plugin "${plugin.name}" work failed: ${(err as Error).message}`)
          }
        }
      }},

      { name: 'listen', needsHost: true, run: () => { http.start(config.port, config.hostname) } },

      { name: 'ready-hooks', needsHost: true, run: async () => {
        for (const plugin of plugins) {
          try {
            await plugin.ready?.(app)
          } catch (err) {
            logger.error(`plugin '${plugin.name}' ready failed`, err as Error)
          }
        }
      }},

      { name: 'mark-started', run: () => { started = true } },

      // Process exit belongs HERE, not in stop(): a signal means "terminate",
      // but stop() must be callable by tests and embedders without killing the
      // process. Registered once per app and removed on stop(), so repeated
      // start() calls don't stack listeners.
      { name: 'signal-handlers', needsHost: true, run: () => {
        if (_signalHandler) return

        // `stop()` is raced against a whole-shutdown deadline, and the race is
        // the point rather than a nicety: a plugin whose `shutdown()` never
        // settles used to leave the loop empty with every timer unref'd, and
        // node exited **0** in 54ms with the queue, the outbox and the database
        // close all skipped and *Shutdown complete* never printed. Zero is a
        // clean stop to an orchestrator, so nothing anywhere reported it
        // (`FJS-693`). Past the deadline this exits 1, which is a statement --
        // and so does a stop that finished only by abandoning a plugin or a
        // request at its own budget (`FJS-3944`).
        _signalHandler = () => {
          const ms = shutdownBudgets(config).timeout
          let timedOut = false
          withDeadline(app.stop(), ms, () => {
            timedOut = true
            logger.error(`[App] Shutdown did not finish within ${ms}ms — exiting 1 with steps outstanding`)
          })
            .then(() => process.exit(timedOut || _shutdownCutShort ? 1 : 0))
            .catch(() => process.exit(1))
        }
        process.on('SIGTERM', _signalHandler)
        process.on('SIGINT',  _signalHandler)

        // A rejected promise in a timer killed the process with `stop()` never
        // running at all — no drain, no plugin shutdown, no close. Installed
        // only where the app has NOT already stated its own policy: a framework
        // replacing an application's crash handling is worse than not having
        // any, and `listenerCount` is the only way to ask.
        if (config.shutdown?.crashHandlers !== false) {
          if (process.listenerCount('unhandledRejection') === 0) {
            _rejectionHandler = (reason: unknown) => {
              crashStop('[App] Unhandled rejection — shutting down', reason)
            }
            process.on('unhandledRejection', _rejectionHandler)
          }
          if (process.listenerCount('uncaughtException') === 0) {
            _exceptionHandler = (err: Error) => {
              crashStop('[App] Uncaught exception — shutting down', err)
            }
            process.on('uncaughtException', _exceptionHandler)
          }
        }
      }},

      { name: 'log-listening', needsHost: true, run: () => {
        events.emit('app:ready', { port: config.port })

        // The bound port, which is not `config.port` when that was 0.
        const _port   = http.port ?? config.port
        const _base   = `http://${config.hostname}:${_port}`
        const _prefix = config.apiPrefix ?? ''

        // hasExactRoute, not hasRoute: hasRoute asks "would this path match
        // something", and `GET /{service}` matches everything — so every app
        // used to advertise /health and /docs whether or not they were mounted,
        // and the URLs it printed 404'd.
        //
        // `||`, not `??`: hasRoute returns a boolean, so `false ?? x` is false
        // and the prefixed fallback never ran. An app with an apiPrefix checked
        // only the unprefixed path and never advertised either endpoint.
        // Find where the endpoint is actually mounted, rather than guessing a
        // location and testing it. health({ path: '/internal' }) puts it
        // at /internal/health, and probing only '/health' left the banner
        // silent about a working endpoint. Returning the real path also means
        // the advertised URL is the one that answers — it used to print the
        // unprefixed URL regardless of where the route lived.
        //
        // Templated paths are excluded: a dynamic route like `/{service}/health`
        // ends with the suffix but is not a URL anyone can visit.
        const _mountedAt = (suffix: string): string | null =>
          (http.router.routePaths?.('GET') ?? [])
            .filter(p => !p.includes('{'))
            .find(p => p === suffix || p.endsWith(suffix))
          ?? null

        const _healthPath = _mountedAt('/health')
        const _docsPath   = _mountedAt('/docs')

        // Under `fli dev` the banner is one marked line and fli lays it out
        // beside the web surface's; `--verbose` there starts this process
        // without the variable and the banner below prints instead.
        if (process.env[DEV_ENV]) {
          const _host = ['0.0.0.0', '::', ''].includes(config.hostname) ? 'localhost' : config.hostname
          const _servicesMissed = _servicesDir.dir === null && services.list().length === 0
          console.log(formatDevLine({ ready: {
            url:  `http://${_host}:${_port}${_prefix}`,
            rows: [
              { name: 'Junction', facts: [
                `${services.list().length} services`,
                `${http.router.routeCount} routes`,
                ...(_servicesMissed ? [`autoload ${describeServicesDir(_servicesDir)}`] : []),
                ...(app._devtools.status === 'on' ? [`devtools ${app._devtools.url}`] : []),
                ...(app._devtools.status === 'refused' ? [`devtools refused — ${app._devtools.reason}`] : []),
                ...(config.debug ? ['debug'] : []),
              ] },
              ...(dataRealmFacts(db) ? [{ name: 'Litestone', facts: dataRealmFacts(db)! }] : []),
              ...[...app._devServices.values()].map(svc => ({ name: svc.name, facts: [svc.url, svc.note].filter(Boolean) as string[] })),
            ],
          } }))
          return
        }

        logger.info(`🚀 ${config.name} v${config.version}`, {
          url:      _base,
          routes:   http.router.routeCount,
          services: services.list().length,
          // Where the autoloaded ones came from, and — this is the half that
          // costs a day when it is missing — what was looked at when none did.
          // `services=3` on an app with twelve reads as an app with three, and
          // every route the other nine would have mounted is a 404, which
          // reads as a wrong URL rather than as a directory nobody found
          // (`FJS-458`). A field rather than a warning: an app that registers
          // its services by hand is not doing anything wrong, and a framework
          // that shouts at a correct app teaches everyone to stop reading.
          autoload: describeServicesDir(_servicesDir),
          prefix:   _prefix || undefined,
          health:   _healthPath ? `${_base}${_healthPath}` : undefined,
          docs:     _docsPath   ? `${_base}${_docsPath}`   : undefined,
          // Always stated, including when it is off. The field is here so the
          // answer to *where is the console* is on screen at boot rather than
          // in whichever file configured it — and `disabled` is worth a word
          // because it is the answer people are surprised by.
          devtools: app._devtools.status === 'on'      ? app._devtools.url
                  : app._devtools.status === 'refused' ? `refused — ${app._devtools.reason}`
                  : 'disabled',
          // The environment, read as `loadConfig` reads it. `config.debug` is
          // DEBUG=1 and says nothing about NODE_ENV, so it is its own field —
          // folded into `mode` it labeled every non-debug dev server production.
          // Unset says so: it opens debug detail like `development` does, and a
          // deploy that forgot the variable has only this line to say it did.
          mode:     process.env.NODE_ENV ?? 'development (NODE_ENV unset)',
          debug:    config.debug ? true : undefined,
        })

        // The banner covered API and UI-facing surface and said nothing about
        // the Data realm, so "is the schema even loaded?" had no answer short
        // of issuing a request. It gets its own line rather than more fields on
        // the one above: this is the other realm, not more detail about this one.
        //
        // The DB path here is the RESOLVED one. That matters more than it looks
        // — a schema declaring `database main { path … }` overrides createClient's
        // `db:` option silently, so the file you are actually writing to is not
        // always the file you think you passed. Printing it makes that visible
        // at boot instead of three confusing test runs later.
        const _data = describeDataRealm(db)
        if (_data) logger.info(`🗄  litestone`, _data)

        // One line each rather than fields on the banner, for the reason the
        // line above gets its own: these are separate processes, not more
        // detail about this one. They print AFTER the app's own line because
        // that is the order they matter in — what is this, then what else is
        // up beside it.
        for (const svc of app._devServices.values()) {
          logger.info(`🔌 ${svc.name}`, { url: svc.url, note: svc.note })
        }
      }},
    ]

    let pluginsBooted = false
    for (const phase of startPhases) {
      if (phase.needsHost && mode !== 'serve') continue
      if (phase.isWork    && mode === 'once')  continue
      try {
        await phase.run()
      } catch (err) {
        // A port in use would otherwise reject start() with every worker and
        // pool the plugins opened still running. A failed boot unwinds itself,
        // since only it knows which plugins got that far.
        if (pluginsBooted) await app.stop().catch(e => { // logged, not thrown: the caller needs the error that failed the start
          logger.error('[App] shutdown after a failed start failed', e as Error)
        })
        throw err
      }
      if (phase.name === 'boot-plugins') pluginsBooted = true
    }
  }

  return app
}

// ─── Auto service routing ─────────────────────────────────────────────────
/**
 * Install the CORS middleware declared in config, if any.
 *
 * `config.http.cors` has always existed — it is typed in config/index.ts, has a
 * documented default (`origins: []`, "must be set explicitly — '*' never
 * applied by default"), and loadConfig even merges `junction.config.js`'s
 * `middleware.cors` into it. Nothing ever read it back out, so setting it did
 * exactly nothing: preflights 404'd and no Access-Control header was ever sent.
 * Every app had to know to call `app.configure(cors({...}))` by hand, and the
 * failure mode in a browser is an opaque "TypeError: Failed to fetch".
 *
 * The secure default is preserved: an empty (or absent) origins list installs
 * nothing at all, exactly as before.
 */
function applyConfiguredCors(app: App, config: AppConfig): void {
  const c = (config.http as Record<string, unknown>)?.cors as
    Partial<import('../transport/middleware.ts').CorsOptions> | undefined

  const origins = c?.origins
  const isEmpty = !origins || (Array.isArray(origins) && origins.length === 0)
  if (isEmpty) return

  const callHeaders = declaredCallHeaders(app, config)

  app.configure(cors({
    origins,
    ...(c.methods     ? { methods:     c.methods }     : {}),
    ...(c.headers     ? { headers:     c.headers }     : {}),
    // The same list the socket frame reads. Without it an app's own header is
    // allowed on the socket and refused at a cross-origin preflight.
    ...(callHeaders.length ? { callHeaders }           : {}),
    ...(c.exposeHeaders ? { exposeHeaders: c.exposeHeaders } : {}),
    ...(c.credentials ? { credentials: c.credentials } : {}),
    ...(c.maxAge      ? { maxAge:      c.maxAge }      : {}),
  }))
}

// ─── Derived origins ──────────────────────────────────────────────────────
/**
 * Join the origins `fli deploy` derived (`FRONTIER_CORS_ORIGINS`, comma-separated:
 * the web domain plus a wrapped shell's schemes) onto what the app declared
 * (`FJS-D912`). Union, never replacement: a declared list keeps its own
 * entries, a declared '*' stays as written, because a wildcard already admits
 * what the deploy would add, and a declared predicate is asked after the derived
 * list, because a predicate admits only what its app knows of and the deploy's
 * web domain is not that. csrf gains them only where it has a list of its own;
 * without one it borrows cors', which carries them — except beside a '*', which
 * csrf does not borrow, so `applyConfiguredMiddleware` hands it `derived` itself
 * (`FJS-3921`).
 */
function derivedOrigins(env: string | undefined): string[] {
  return (env ?? '').split(',').map(o => o.trim()).filter(Boolean)
}

function withDerivedOrigins(config: AppConfig, derived: string[]): AppConfig {
  if (!derived.length) return config

  const http = (config.http ?? {}) as Record<string, unknown>
  const join = (declared: unknown, adds: string[]): unknown => {
    if (typeof declared === 'function') return (o: string) => originListed(adds, o) || (declared as (o: string) => boolean)(o)
    const have = Array.isArray(declared) ? declared as string[] : typeof declared === 'string' ? [declared] : []
    if (have.includes('*')) return declared
    return [...new Set([...have, ...adds])]
  }

  const cors = (http.cors ?? {}) as Record<string, unknown>
  const csrf = http.csrf
  const csrfOwn = typeof csrf === 'object' && csrf !== null && Array.isArray((csrf as Record<string, unknown>).origins)
  // A scheme entry is a wildcard over every installed extension, which cors()
  // refuses beside credentials; csrf and the upgrade still take it, from
  // `derived` itself (`FJS-D2310`).
  const corsAdds = cors.credentials ? derived.filter(o => !schemeEntry(o)) : derived

  return {
    ...config,
    http: {
      ...http,
      cors: { ...cors, origins: join(cors.origins, corsAdds) },
      ...(csrfOwn ? { csrf: { ...(csrf as object), origins: join((csrf as Record<string, unknown>).origins, derived) } } : {}),
    },
  } as AppConfig
}

/** A section's declared origins, where one written as a bare string is a list of one. */
function originsOf(section: unknown): string[] | ((origin: string) => boolean) | undefined {
  const origins = (section as { origins?: string | string[] | ((origin: string) => boolean) } | undefined)?.origins
  return typeof origins === 'string' ? [origins] : origins
}

// ─── Declared middleware ──────────────────────────────────────────────────
/**
 * Install every middleware `config.http` declares, in the one order that works.
 *
 * `junction.config.js`'s `middleware:` section normalizes onto `config.http`
 * (see `loadConfig`), so this is the one place that reads any of them
 * (`FJS-D256`). A key added to that section and not installed here is typed,
 * documented and inert, and nothing says so — `csrf` is the shape that makes
 * the cost concrete, since a declared guard that was never installed reads as
 * a guard from every screen an operator has.
 *
 * Defaults are asymmetric on purpose. Helmet is on unless declared false —
 * headers nobody asked for cost nothing and their absence is a finding. The
 * other four are off unless declared: a logger nobody asked for writes a line
 * per request, and a CSRF guard nobody asked for refuses live traffic.
 */
function applyConfiguredMiddleware(app: App, written: AppConfig): void {
  const derived = derivedOrigins(process.env.FRONTIER_CORS_ORIGINS)
  const config  = withDerivedOrigins(written, derived)
  const http = (config.http ?? {}) as Record<string, unknown>

  if (http.helmet !== false) helmet(typeof http.helmet === 'object' ? http.helmet as HelmetOptions : {})(app)

  applyConfiguredCors(app, config)

  // After cors, because a preflight carries no session and must be answered
  // before an origin check refuses it. Cookie mode installs it undeclared: the
  // mode that opens the exposure brings the defense (`FJS-D610`). The auth
  // plugin turns cookie mode on from register(), which has run by now.
  const csrfCfg  = http.csrf
  const declared = typeof csrfCfg === 'object' ? csrfCfg as Record<string, unknown> : {}
  // A cors '*' says who may READ a response, and cors() refuses it beside
  // credentials, so it names no origin that may write with the cookie.
  // Borrowed without it, or a dev app with an open cors list cannot start.
  // A predicate is borrowed whole: it is how an app admits origins it learns at
  // run time (basecamp's draft previews), and a list cannot hold those.
  // The derived origins are joined back in because a '*' kept them out of the
  // cors list: they are origins fli NAMED (a deploy's web domain, a desktop
  // shell's scheme), and without them a socket from the shell is a 403 under the
  // scaffold's cors '*' (`FJS-3921`). The Set drops the copies a list already has.
  const corsList = originsOf(http.cors)
  const corsOrigins = typeof corsList === 'function'
    ? (derived.length ? (o: string) => originListed(derived, o) || corsList(o) : corsList)
    : corsList || derived.length ? [...new Set([...(corsList ?? []).filter(o => o !== '*'), ...derived])] : undefined
  const origins = originsOf(declared) ?? corsOrigins
  const named = typeof origins === 'function' || !!origins?.length

  // The upgrade checks Origin with or without csrf installed (`FJS-D1207`), and
  // a bearer app with a cors list has a page on another origin to admit. A
  // csrf() the app installed by hand has already named its own list.
  if (named && !app.http?.upgradeOrigins) app.http?.setUpgradeOrigins(origins)

  if (csrfCfg || app.http?.authCookie) {
    // A '*' written for csrf lets every origin through, which is no guard.
    // Refused by name rather than installed permissive, because an app that
    // declared it believes it is guarded.
    if (Array.isArray(origins) && origins.includes('*')) {
      throw new Error(
        `[Junction] middleware.csrf.origins includes '*', which allows every origin. ` +
        `With no list csrf allows the app's own origin only; list the others by name.`
      )
    }
    app.configure(csrf({ ...(named ? { origins } : {}),
      ...(declared.methods ? { methods: declared.methods as string[] } : {}),
      ...(declared.allowMissingOrigin !== undefined ? { allowMissingOrigin: declared.allowMissingOrigin as boolean } : {}) }))

    // A cors block says a page on another origin is expected. Both shapes below
    // are legal and leave that page refused with no word at boot: the browser
    // reports an opaque "Failed to fetch", and the list that would fix it
    // differs by host (a Tauri shell is tauri://localhost on Linux and macOS,
    // http://tauri.localhost on Windows and Android).
    const cors = http.cors as { origins?: unknown; credentials?: boolean } | undefined
    const corsDeclared = Array.isArray(cors?.origins) ? cors.origins.length > 0 : !!cors?.origins
    if (corsDeclared) {
      if (!named) {
        app.logger.warn(
          `[Junction] cross-origin pages are refused: csrf is on and cors names '*', which csrf does not borrow, ` +
          `so only the app's own origin may write. List each web origin by name in middleware.cors.origins or middleware.csrf.origins.`
        )
      } else if (app.http?.authCookie && !cors?.credentials) {
        app.logger.warn(
          `[Junction] cross-origin pages are refused: cookie auth is on and middleware.cors.credentials is not true, ` +
          `so a browser never sends the session cookie from another origin. Set credentials: true beside an explicit origins list.`
        )
      }
    }
  }

  // Behind cors and csrf, so a refused request is not counted against the
  // budget of the caller who never got to make it.
  const limiter = http.rateLimit as Parameters<typeof rateLimit>[0] | undefined
  if (limiter) app.configure(rateLimit(limiter))

  const limit = http.bodyLimit as { maxSize?: number } | undefined
  if (limit?.maxSize) app.configure(bodyLimit(limit.maxSize))

  const cid = http.correlationId
  if (cid) app.configure(correlationId(typeof cid === 'object' ? cid as Record<string, never> : {}))

  const rl = http.requestLogger
  if (rl) app.configure(requestLogger(typeof rl === 'object' ? rl as Record<string, never> : {}))
}

/**
 * `apiPrefix` → a path segment: strip surrounding slashes, re-add the leading
 * one. '' stays ''. The browser client applies the identical transform to the
 * prefix it is given; the two must agree or nothing meets.
 */
export function normalizePrefix(prefix: string | undefined): string {
  const stripped = (prefix ?? '').replace(/^\/|\/$/g, '')
  return stripped ? `/${stripped}` : ''
}

// A fixed route beats a dynamic one, so `GET /health` (the health plugin) wins
// over `GET /{service}` and a service named `health` boots green with its
// `find` unreachable. The same holds one segment down: a raw `GET /reports/summary`
// answers where `GET /{service}/{id}` would have handed `summary` to `reports`
// (`FJS-1511`). Refused rather than warned: the service looks mounted in
// `app.services`, and nothing else would say it is not.
function refuseShadowedServices(app: App): void {
  const router = app.http?.router
  if (typeof router?.routePaths !== 'function') return

  const prefix = normalizePrefix((app.config as { apiPrefix?: string }).apiPrefix)
  const shadows = new Map<string, string>()   // first segment → 'GET /path'
  for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
    for (const path of router.routePaths(method)) {
      if (!path.startsWith(`${prefix}/`)) continue
      const segments = path.slice(prefix.length + 1).split('/').filter(Boolean)
      if (segments.length < 1 || segments.length > 2) continue
      if (segments.some(s => s.includes('{') || s.includes('*'))) continue
      if (!shadows.has(segments[0]!)) shadows.set(segments[0]!, `${method} ${path}`)
    }
  }

  for (const name of app.services.list()) {
    const route = shadows.get(name)
    if (!route) continue
    throw new Error(
      `Service '${name}' is shadowed by ${route}. A fixed route beats the service's ` +
      `\`${prefix}/{service}\` mount, so a request for the service reaches the route and the service ` +
      `never answers. Rename the service, or move the route (health({ path }) moves the health endpoints).`
    )
  }
}

// Maps {prefix}/users → services.users (CRUD)
// Maps {prefix}/users/123 → services.users (with id=123)
// Maps {prefix}/servers/123/reboot → servers.reboot (custom method)
//
// The prefix is NOT applied here: app.get/post/... apply it to every route
// alike, so adding it here too would mount the services at /api/api/users.

export function registerServiceRoutes(app: App): void {

  // A declared stream asked for as `text/event-stream` (`FJS-D1031`). The
  // response waits for the first frame, so a call refused before one -- the
  // gate, a before hook, validation -- answers its own status rather than a
  // 200 stream holding an error. Each frame is a `frame` event, the answer
  // after the after chain a `result` event, a failure mid-stream an `error`.
  const streamCall = (service: import('./service.ts').Service, svcCtx: ServiceContext, ctx: import('../transport/types.ts').TransportContext): Promise<Response> =>
    new Promise((resolve) => {
      let sse: ReturnType<import('../transport/types.ts').TransportContext['sse']> | null = null
      let gone = false
      callSlots(svcCtx).frames = (frame) => {
        if (gone) return false
        if (!sse) {
          sse = ctx.sse()
          sse.onDisconnect(() => { gone = true })
          resolve(sse.response)
        }
        sse.send({ event: 'frame', data: bridge.toStreamFrame(svcCtx, frame) })
      }
      callService(service, svcCtx, app._appHooks, app.events, app.telemetry).then(
        () => {
          if (!sse) return resolve(bridge.toResponse(svcCtx))
          sse.send({ event: 'result', data: bridge.toFrame(svcCtx) })
          sse.close()
        },
        (err) => {
          if (!sse) return resolve(errorResponse(err, svcCtx))
          sse.send({ event: 'error', data: errorBody(err, svcCtx) })
          sse.close()
        })
    })

  refuseShadowedServices(app)

  // ── CRUD handler ──────────────────────────────────────────────────
  const crudHandler: RouteHandler = async (ctx) => {
    const service = app.services.get(ctx.route.service)

    if (!service)
      return errorResponse(new NotFound(`Service '${ctx.route.service}' not found`), undefined, app)

    // The CANONICAL name, not the one in the URL. A service reached through an
    // older spelling of its name (`FJS-570`) must still announce, resolve its
    // model and appear in telemetry under the one name it has — otherwise the
    // alias is a second service wearing the same code.
    const serviceName = service.name

    const model  = (service as unknown as { model?: string }).model ?? serviceName
    const svcCtx = bridge.toContext(ctx, serviceName, model, 'http', app)

    // The transport opened the request scope around this handler. Opening a
    // second one here minted a second correlation id, so an audit row written
    // from a raw route and one from a service in the same request never
    // matched. Re-entered as the bridge's frozen principal, which is the one
    // the store must hold for `reenterAs` to recognize every nested call as
    // the same principal and open nothing. A handler called with no scope at
    // all, a test driving it by hand, still gets one.
    const run = async (): Promise<Response> => {
      if (isStreamMethod(service, svcCtx.method as string) && acceptsEventStream(ctx.headers))
        return streamCall(service, svcCtx, ctx)
      await callService(service, svcCtx, app._appHooks, app.events, app.telemetry)
      return bridge.toResponse(svcCtx)
    }
    try {
      return await (requestMeta()
        ? reenterAs(svcCtx.user, run)
        : enterRequest({
            origin:  'http',
            headers: ctx.headers,
            correlationId: (ctx as unknown as { requestId?: string }).requestId,
            user:   svcCtx.user,
            caller: svcCtx.caller,
          }, run))
    } catch (err) {
      // Through `errorResponse` with the service context, so a 500 is graded by
      // the same rule the other exit is: a generic sentence plus the
      // correlation id in production, and every protected column in the
      // payload replaced (`FJS-686`). Building the body here instead was the
      // second answer, and it was the one every service failure took.
      return errorResponse(err, svcCtx)
    }
  }

  // ── Restore handler ───────────────────────────────────────────────
  // PUT /{service}/{id} + X-Service-Method: restore
  // POST /{service}/{id} + X-Service-Method: {method} — custom methods
  // All dispatched via crudHandler — bridge reads the header and sets ctx.method.

  // ── Route registration ────────────────────────────────────────────

  // Which services exist and what each offers, in production too: a browser
  // cannot read api/src/services, so without this a scaffolded page draws Save
  // on a service with no patch and a picker asks a service that is not there
  // (`FJS-4666`, `FJS-4667`). A fixed path, so it is matched before
  // `/{service}`; the underscore keeps it out of any camelCase service's name.
  app.get('/_services', () => Response.json(serviceOffers(app.services)))

  // Collection — find, create, bulk patch/delete, upsert
  app.get(`/{service}`,        crudHandler)
  app.post(`/{service}`,       crudHandler)
  app.patch(`/{service}`,      crudHandler)
  app.delete(`/{service}`,     crudHandler)
  app.put(`/{service}`,        crudHandler)   // bulk restore

  // Resource — get, patch, delete, restore, custom methods (via X-Service-Method)
  app.get(`/{service}/{id}`,    crudHandler)
  app.post(`/{service}/{id}`,   crudHandler)  // custom methods
  app.patch(`/{service}/{id}`,  crudHandler)
  app.put(`/{service}/{id}`,    crudHandler)  // restore via header
  app.delete(`/{service}/{id}`, crudHandler)
}

function acceptsEventStream(headers: Record<string, string> | undefined): boolean {
  return /(^|,)\s*text\/event-stream\b/i.test(headers?.accept ?? '')
}
