// @frontierjs/testing — the Testing realm's environment.
//
// One `createTestEnv` across two realms. Litestone's version owns the Data half
// (a migrated database from a template clone, factories, `actingAs`, `atLevel`,
// the gate ladder, `setup`/`phases`); this adds the API half, which Litestone
// cannot: mounting a Junction app means importing Junction, and the dependency
// direction is Litestone ← Junction ← Sierra (Invariant 1).
//
//   const env = await createTestEnv({
//     schema:     'db/schema.lite',
//     migrations: 'db/migrations',
//     plugins:    [appGate],
//     api:        ({ db }) => buildApp(db),
//   })
//
//   const t = env.phases({ as: developer })
//   const lead = await t.arrange(({ factories }) => factories.lead.createOne())
//   await t.act(() => env.as(developer).service('leads').remove(lead.id))
//   await t.assert(read => expect(read.lead.count()).resolves.toBe(0))
//   expect(env.announced('leads:removed')).toHaveLength(1)
//
// ── Why the API tier is not the same test ────────────────────────────────────
//
// A Data-realm test grades the caller with the app's own `getLevel` and stops
// there. Above the boundary there is more derivation than that: Junction builds
// a `SessionContext`, `toDataPrincipal()` carries its kind across as `type`, and
// `withLitestoneDb` re-derives the scoped client from `ctx.user` per call.
// Every one of those is a place a principal can arrive correct and land wrong,
// and none of them is reachable from `@frontierjs/litestone/testing`. `env.as(user)`
// puts a user through all of it — the same path a request takes, minus the socket.
//
// ── What this package deliberately does not do ───────────────────────────────
//
// It does not restate Junction's HTTP helper. `env.http` IS `request(app)` from
// `@frontierjs/junction/testing` — the full middleware → router → bridge → service
// pipeline with no port bound. A second copy would be one more thing to drift.

import { join }                           from 'node:path'
import { createTestEnv as createDataEnv } from '@frontierjs/litestone/testing'
import type { TestEnv, TestEnvOptions }   from '@frontierjs/litestone/testing'
import type { RegisteredClient }          from '@frontierjs/litestone'
import { request }                        from '@frontierjs/junction/testing'
import { verifyTransportParity }          from './parity.ts'
import type { ParityOptions, ParityMismatch } from './parity.ts'
import { CALL_OPTIONS_AT }                from '@frontierjs/junction'
import type { App, JunctionConfig, SessionContext } from '@frontierjs/junction'

export * from '@frontierjs/litestone/testing'
export { request, createStubAuth, testCtx, withTestMeta, enterCall } from '@frontierjs/junction/testing'
export { verifyTransportParity } from './parity.ts'
export { createTestMailer } from './doubles.ts'
export type { TestMailer } from './doubles.ts'
export type { ParityCall, ParityPrincipal, ParityMismatch, ParityOptions } from './parity.ts'

// ─── types ────────────────────────────────────────────────────────────────────

/** What an `api` factory is handed. Pass `db`, the unscoped client, to `createApp({ db })`. */
export type ApiFactoryTools<TClient = RegisteredClient> =
  Pick<TestEnv<TClient>, 'db' | 'system' | 'factories' | 'schema' | 'path' | 'dir'>

/** One announcement, exactly as `callService` put it on the bus. */
export interface AnnouncedEvent {
  /** `'leads:created'` for CRUD, `'orders:pay'` for a custom method. */
  event: string
  data:  unknown
}

/**
 * A service caller bound to a principal. Every call carries `{ user }`,
 * so the app's own hooks, gate and scoped client derive from it exactly as they
 * do for a request.
 */
export interface BoundCaller {
  service(name: string): ReturnType<App['service']>
}

/**
 * The Junction app under test — an already-built one, or a factory handed the
 * Data-realm tools. A factory is the usual shape, because an app is built over
 * a client and the client does not exist until `createTestEnv` is called.
 */
export type ApiOption<TClient = RegisteredClient> =
  App | ((tools: ApiFactoryTools<TClient>) => App | Promise<App>)

export interface ApiTestEnvOptions<TClient = RegisteredClient> extends TestEnvOptions {
  api?: ApiOption<TClient>
  /**
   * Bind a real port and serve. Off by default — `env.as()` and `env.http` both
   * reach the whole pipeline without one, and a bound port is the only thing in
   * this env that another process can collide with.
   *
   * The port is asked for as 0 and read back, so parallel suites cannot collide
   * at all. A number binds that port instead, for a test that needs a URL a
   * browser was told about in advance.
   */
  listen?: boolean | number
}

/**
 * Litestone's env plus the mounted app. `close()` is async here and sync on the
 * Data-realm env, because it stops the app first.
 */
export interface ApiTestEnv<TClient = RegisteredClient> extends Omit<TestEnv<TClient>, 'close'> {
  app: App
  /** A service caller bound to a principal — the full request path, no socket. */
  as(user: unknown): BoundCaller
  /** A caller with no principal. STRANGER(0), which is what a job or a stray fetch is. */
  service(name: string): ReturnType<App['service']>
  /**
   * Junction's own HTTP helper against this app, unchanged. Auth is the app's
   * to issue: `env.http.get('/leads').auth(token)`.
   */
  http: ReturnType<typeof request>
  /** The bound origin, or null without `listen`. `http://127.0.0.1:<port>`. */
  url:  string | null
  port: number | null
  /**
   * HTTP and WS answering the same call the same way, over a real socket.
   * Needs `listen: true`, and needs the app to `configure(channels())` —
   * without it the client falls back to HTTP and compares HTTP against HTTP.
   */
  verifyTransportParity(opts?: ParityOptions): Promise<ParityMismatch[]>
  /** Everything `callService` announced since the current act began. */
  announced(event?: string): AnnouncedEvent[]
  clearAnnounced(): void
  close(): Promise<void>
}

// ─── binding the principal ────────────────────────────────────────────────────
//
// Where `CallOptions` sits in each `ServiceCaller` method is Junction's own fact
// about its own interface, and it is imported rather than restated. It was a
// hand copy here until `FJS-D258`, with a comment naming Junction as the source
// — which is the shape of a copy that drifts, since the source can change
// without this file being opened. Junction's `call-options-at.test.ts` grades
// the table against a real caller in both directions.
//
// The refusal below stays, because it answers a different question: not *is the
// table right* but *does THIS installed Junction offer a method this table has
// never heard of*. A version skew between two packages is what a test inside
// either one cannot see.

// ─── createTestEnv ────────────────────────────────────────────────────────────

// Without `api` the answer is Litestone's env unchanged, so the overload says so.
export async function createTestEnv<TClient = RegisteredClient>(
  opts: ApiTestEnvOptions<TClient> & { api: ApiOption<TClient> },
): Promise<ApiTestEnv<TClient>>
export async function createTestEnv<TClient = RegisteredClient>(
  opts: TestEnvOptions & { api?: undefined },
): Promise<TestEnv<TClient>>
export async function createTestEnv<TClient = RegisteredClient>(
  opts: ApiTestEnvOptions<TClient>,
): Promise<TestEnv<TClient> | ApiTestEnv<TClient>> {
  const { api, listen, ...dataOpts } = opts

  const base = await createDataEnv<TClient>(dataOpts as TestEnvOptions)

  if (!api) return base

  const app: App = typeof api === 'function'
    ? await api({
        db:        base.db,
        system:    base.system,
        factories: base.factories,
        schema:    base.schema,
        path:      base.path,
        dir:       base.dir,
      })
    : api

  await useOwnQueue(app, join(base.dir, 'jobs.db'))

  // Plugins register, hooks compile, service routes mount — the whole start
  // list except the phases needing a port. Eagerly, not on first request: an
  // internal `env.as(u).service('x')` call must meet the same pipeline the wire
  // meets, and a plugin's guard that has not registered yet refuses nothing.
  //
  // Without `start-work`: an armed scheduler and a live queue worker fire the
  // app's crons at wall-clock boundaries, so a test passed or failed by the
  // time of day (FJS-4584). A test that wants the queue starts it itself,
  // `env.app.jobs.start()`, or calls the job's handler by name.
  await app._startOnce()

  // ── The port, when one is asked for ────────────────────────────────────────
  // `_startForTest()` skips the `listen` phase along with everything else that
  // needs a host; this is that one phase, run on its own. The alternative —
  // `app.start()` — also binds the app's host phases and installs process
  // signal handlers, none of which belongs to a test that wanted a socket.
  const server = listen ? app.http.start(listen === true ? 0 : listen) : null
  const port   = server ? app.http.port : null
  const url    = port ? `http://127.0.0.1:${port}` : null

  // ── Announcements ──────────────────────────────────────────────────────────
  // `callService` is the one origin (Invariant 4) and puts every mutation on
  // `app.events` as `<service>:<past>`. Buffering here rather than asking the
  // caller to subscribe is what makes the assertion a question instead of a
  // setup step; clearing it at the top of `act` is what makes it exact — the
  // alternative is "everything since the test began", with arrange's writes in it.
  const announcements: AnnouncedEvent[] = []
  const unsubscribe = app.events.onAny((event: string, data: unknown) => {
    // `app:*` and `junction.*` are lifecycle and telemetry, not announcements.
    // A test asking what its act announced does not mean the app booting.
    if (event.startsWith('app:') || event.startsWith('junction.')) return
    announcements.push({ event, data })
  })

  const callerFor = (user: unknown): BoundCaller => ({
    service(name: string) {
      const caller = app.service(name) as Record<string, any>

      // Asked here rather than per call, because here is where a real caller
      // exists to ask. A method Junction adds and this does not know about
      // would otherwise be bound at a guessed position — and a guess that lands
      // wrong runs the call as STRANGER, which reads as an empty list rather
      // than an error.
      const unknown = Object.keys(caller)
        .filter(k => typeof caller[k] === 'function' && CALL_OPTIONS_AT[k] === undefined)
      if (unknown.length) throw new Error(
        `@frontierjs/testing: Junction's ServiceCaller has ${unknown.length} method(s) this ` +
        `does not know how to bind a principal to — ${unknown.join(', ')}. Add each to ` +
        `CALL_OPTIONS_AT in @frontierjs/junction (src/core/app.ts), beside the ServiceCaller ` +
        `interface, with the argument index its CallOptions sits at. ` +
        `Refused rather than guessed: a call bound at the wrong argument runs anonymous, and ` +
        `an empty result reads as a correct answer.`
      )

      // Bind the principal into every call rather than asking each test to pass
      // it. Threading it by hand is the shape of FJS-097: one call that forgets
      // runs as STRANGER, the gate refuses, the policy filters to nothing, and
      // the test reads an empty list as a correct answer.
      return new Proxy({}, {
        get(_, method: string | symbol) {
          if (typeof method !== 'string') return undefined
          const fn = caller[method]
          if (typeof fn !== 'function') return fn
          const at = CALL_OPTIONS_AT[method] as number

          return (...args: unknown[]) => {
            const bound = args.slice()
            while (bound.length < at) bound.push(undefined)
            const stated = bound[at] as Record<string, unknown> | undefined
            bound[at] = { ...(stated ?? {}), user }
            return fn(...bound)
          }
        },
      }) as ReturnType<App['service']>
    },
  })

  const env: ApiTestEnv<TClient> = {
    ...base,

    app,
    as: callerFor,
    service: (name: string) => callerFor(null).service(name),
    http: request(app),
    url,
    port,

    verifyTransportParity: (parityOpts: ParityOptions = {}): Promise<ParityMismatch[]> => {
      if (!url) throw new Error(
        'verifyTransportParity: this env has no port. Pass `listen: true` to createTestEnv. ' +
        'The whole claim is that a real socket and a real request agree, so `request(app)` ' +
        'cannot stand in for one of them.'
      )
      return verifyTransportParity(
        { app, url, db: base.db, system: base.system, schema: base.schema } as Parameters<typeof verifyTransportParity>[0],
        parityOpts,
      )
    },

    announced: (event?: string) =>
      event ? announcements.filter(a => a.event === event) : [...announcements],

    clearAnnounced: () => { announcements.length = 0 },

    phases: (phaseOpts: { as?: unknown } = {}) => {
      const t = base.phases(phaseOpts)
      return {
        ...t,
        act: async <T>(fn: (as: TClient) => T | Promise<T>) => {
          // The act boundary IS the announcement window, and what arrange wrote
          // is not what the assertion is about. Litestone tells the bus of a
          // write one `setImmediate` later, so a clear made at once is followed
          // by arrange's last write, counted as the act's.
          await new Promise(resolve => { setImmediate(resolve) })
          announcements.length = 0
          return t.act(fn)
        },
      }
    },

    close: async () => {
      unsubscribe()
      // Force, and before app.stop(). Bun's graceful stop never closes a
      // WebSocket and one never drains on its own, so shutting down with a live
      // socket waits the whole drain window — 5s by default, which is longer
      // than most suites give an afterAll hook and reads as a hang.
      server?.stop(true)
      await app.stop().catch(() => {})
      base.close()
    },
  }
  return env
}

// ─── the queue ────────────────────────────────────────────────────────────────

/**
 * Put the app's job queue in the env's directory, where litestone already puts
 * every database the schema declares.
 *
 * An app names its queue from DATABASE_URL, which a test handed its database
 * never sets, so the name is the running dev server's queue: that worker
 * claimed a suite's jobs and ran the system ones against the dev database. An
 * app that names none falls through to caravan's `./db/jobs.db`, the same file
 * from an app root. `caravan({ db })` beats the config section, so a test that
 * states a path in code keeps it.
 *
 * The file is applied first, or the boot would read it over this; only for a
 * rooted app, since no other start without a port reads one (`FJS-D2112`).
 */
async function useOwnQueue(app: App, path: string): Promise<void> {
  if (app.root) await app.applyConfigFile()
  const config   = app.config as { _junction?: JunctionConfig }
  const declared = config._junction
  config._junction = { ...declared, caravan: { ...declared?.caravan, db: path } }
}

// ─── sessionContext ───────────────────────────────────────────────────────────

/**
 * A `SessionContext` from the fields a test cares about. The required three
 * (`id`, `userType`, `authMethod`) are filled, and nothing else is invented:
 * the standing fields grade a caller through `sessionGateLevel()`, where absent
 * means *the app does not model this stage* and only `null` grades down. A
 * helper that defaulted `verifiedAt: null` would silently drop every session it
 * built to VISITOR(1).
 */
export function sessionContext(fields: Partial<SessionContext> = {}): SessionContext {
  return {
    id:         fields.id       ?? 'test-user',
    userType:   fields.userType ?? 'user',
    authMethod: fields.authMethod ?? 'session',
    ...fields,
  }
}
