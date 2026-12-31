// src/types.ts
// All shared types for @frontierjs/caravan.

// Type-only, and the only reference to Junction in the package. It erases at
// compile time, so nothing here imports Junction at runtime — see CaravanApp
// below for why the rest of this file shape-matches instead.
import type { App as JunctionApp, SessionContext } from '@frontierjs/junction'

/** Who was acting as the actor, and in which support episode (`SessionContext.support`). */
export type SupportEpisode = NonNullable<SessionContext['support']>

// ─── Job record (as stored in SQLite) ────────────────────────────────────────

export type JobStatus = 'pending' | 'running' | 'done' | 'dead' | 'cancelled'

export interface JobRecord {
  id:           string
  queue:        string
  name:         string
  data:         string        // JSON
  status:       JobStatus
  priority:     number
  attempts:     number
  max_attempts: number
  retry_delay:  string | null // JSON array of ms values
  unique_key:   string | null // deduplication key
  run_at:       number        // unix ms
  started_at:   number | null
  finished_at:  number | null
  error:        string | null
  created_at:   number
  /** Who asked for the work. NULL when nobody did — cron, boot, standalone. */
  actor_id:     string | null
  /** The bot that was acting for `actor_id`. NULL when none was. */
  delegate_id:  string | null
  /** The support episode it was asked for in, as JSON. NULL when none was running. */
  support:      string | null
  correlation_id: string | null
  /** Which tenant the work is for, where the app declares tenancy. NULL for an
   *  app that declares none and for work that is the app's own. */
  tenant_id:    string | null
  /**
   * Which Caravan instance is executing the row. Set by the claim and cleared
   * when the row leaves 'running', so it is non-null exactly while somebody is
   * working on it. Recovery reclaims a running row whose owner has stopped
   * heartbeating; without it, a second instance's start() released a row the
   * first was midway through.
   */
  owner_id:     string | null
  /** How far along the current attempt is, 0 to 1. NULL until the handler says. */
  progress:     number | null
}

// ─── Parsed job ──────────────────────────────────────────────────────────────

export interface Job<T = unknown> {
  id:       string
  queue:    string
  name:     string
  data:     T
  attempts: number
}

// ─── The context a handler runs in ───────────────────────────────────────────
//
// One argument, and it is a Context in the sense the rest of the framework uses
// the word: per-invocation state available to code running on behalf of a
// caller. The job's own facts, plus the two things a handler cannot get any
// other way — who this work is for, and the app to do it through.
//
// `app` is the half that used to have no answer at all. Junction hands `app` to
// every plugin's `register()` and Caravan kept it, so an autoloaded `*.job.ts`
// had no route to `app.service(…)` — which is the whole reason background work
// exists in a framework that owns its announcements. Apps grew a module holding
// a mutable app reference to get around it.
//
// `auth` is the other. It is informational: the principal is already in scope
// by the time the handler runs, so a service call that names no auth inherits
// it. Reading it is for a handler that wants to branch on who asked, or log it.

export interface JobContext<T = unknown> extends Job<T> {
  /** The principal this work runs on behalf of — re-resolved at run time. */
  user: SessionContext | null

  /**
   * The running Junction app. Typed present, as every `app.<slot>` is
   * (`FJS-D1138`): standalone Caravan has no app, and reading this there
   * throws naming `app.configure(caravan())` rather than answering undefined.
   *
   * Typed as Junction's own `App` rather than the duck-typed `CaravanApp` the
   * rest of this file uses, because a handler's whole reason to hold it is
   * `app.service('orders').call(…)` — and the shape-matched version answers
   * `unknown` for that. The import is TYPE-ONLY and erases, so the runtime
   * independence the duck-typing exists for is untouched.
   *
   * It is also the only route to a db client scoped to this job's principal:
   * `ctx.app.withDb((db) => …)`. The module client the app was created with is
   * the unscoped root, so a handler importing it reads as STRANGER(0).
   */
  app: JunctionApp

  /** The id recorded at dispatch. null when nobody asked — cron, boot. */
  actorId: string | null
  /** The bot that was acting for `actorId` when the work was asked for; `user` carries it. */
  delegateId: string | null
  /** The request this job was dispatched from, or null when there was none —
   *  a cron fire, a boot enqueue, standalone use. */
  correlationId: string | null

  /**
   * The tenant recorded at dispatch, re-bound for the length of the handler.
   *
   * Informational here, exactly as `auth` is: a service call the handler makes
   * is already running inside the tenant, so nothing has to be threaded. Null
   * where the app declares no tenancy, and where the work is the app's own.
   */
  tenantId: string | null

  /**
   * Aborted when this attempt is over before the handler returned: its
   * declared `timeout` passed, `cancel()` took the job, or the worker stopped
   * past its drain deadline. Pass it to `fetch` or check it between steps —
   * nothing else stops a handler, and one that ignores it keeps running and
   * writing. `signal.reason` says which. A cancel is only seen here when the
   * job runs in the process that called `cancel()`.
   */
  signal: AbortSignal

  /**
   * Say how far along this attempt is, as a fraction from 0 to 1. Readable as
   * `progress` on the row (`app.jobs.find(id)`, the admin list). Throws on
   * anything else, so a handler's `40` for forty percent fails where it is
   * written rather than reading as 4000%. Does nothing once the attempt is no
   * longer the row's owner — cancelled, timed out, or reclaimed.
   */
  progress(fraction: number): void
}

// ─── Handler + registration options ──────────────────────────────────────────

export type JobHandler<T = unknown> = (ctx: JobContext<T>) => Promise<void> | void

/**
 * The members of `T` JSON would hand back as something else, `never` when there
 * are none (the type half of `FJS-D480`; dispatch refuses the same values at run
 * time). It grades MEMBERS rather than constraining `T` to a recursive JSON
 * value, because that constraint refuses every interface — an interface has no
 * index signature.
 */
export type NotJson<T> =
  0 extends 1 & T ? never :
  T extends Date | RegExp | Map<any, any> | Set<any> | WeakMap<any, any> | WeakSet<any> | ((...a: any[]) => any) | bigint | symbol ? T :
  T extends readonly (infer U)[] ? NotJson<U> :
  T extends object ? { [K in keyof T]-?: NotJson<T[K]> }[keyof T] :
  never

/** `unknown` when `T` is JSON-carryable, otherwise a shape no handler satisfies, naming the offending members. */
export type PayloadGuard<T> = [NotJson<T>] extends [never]
  ? unknown
  : { 'payload is not JSON-carryable, so the handler would receive a different value': NotJson<T> }

export interface HandlerOptions {
  /** Which queue this handler listens on. Default: 'default' */
  queue?:       string
  /** Max attempts before the job is dead. Default: 3 */
  maxAttempts?: number
  /**
   * Delay in ms before each retry attempt.
   * Index 0 = delay before attempt 2, index 1 = before attempt 3, etc.
   * If attempts exceed the array length, the last value is reused.
   * Each wait is the value plus up to 25% random jitter, never less.
   * Default: [60_000, 300_000, 1_800_000]  (1m, 5m, 30m)
   */
  retryDelay?:  number[]
  /**
   * What a job does when the actor recorded at dispatch no longer resolves —
   * a staff member who left, a reseeded fixture (`FJS-D202`).
   *
   * `'fail'`, the default, is terminal on the first attempt with no ladder: the
   * condition is permanent, and retrying it only delays the error. `'system'`
   * runs the work as the app's own principal, which is above every gate the
   * departed actor passed, so it is a per-job choice and never the default.
   */
  onMissingActor?: 'fail' | 'system'
  /**
   * Give up waiting after this many ms and treat the attempt as failed.
   *
   * Absent means **no bound**, honestly — the same contract every declaration
   * here has. A handler that never settles then holds its slot for the life of
   * the process, and on a `concurrency: 1` queue everything behind it waits
   * (`FJS-295`). That is what this option is for, and the case it is for is a
   * socket that neither answers nor closes.
   *
   * A timeout is an ordinary failure: it counts as an attempt and retries on
   * the same ladder as a throw. **What it cannot do is stop the handler.**
   * Nothing in JavaScript can cancel a promise, so the abandoned invocation may
   * still be running — and still writing — while the retry runs. Delivery here
   * was already at-least-once (`FJS-D35`); this widens the window rather than
   * opening it, and a handler must be idempotent either way.
   *
   * It also cannot interrupt a handler that never yields: the timer needs the
   * event loop, so a synchronous spin is unreachable from here. Same ground as
   * the heartbeat note in `FJS-294`.
   */
  timeout?:     number
  /**
   * Standard 5-field cron expression — WHEN this job runs on its own.
   *
   * A registration carrying one is a recurring job: the scheduler dispatches it
   * on the expression, with an empty payload and `actor: null`, onto the queue
   * this same registration names. Declaring it here is what lets a `*.job.ts`
   * file say everything about itself; a job that only ever runs on demand
   * states nothing.
   *
   * The name is a schedule, not a list of them — registering the same name
   * again replaces the schedule rather than adding a second one.
   */
  cron?:        string
  /** IANA timezone the `cron` expression is read in. Default: server TZ. */
  timeZone?:    string
  /**
   * One schedule per ROW of a model, read off its columns (`FJS-D1285`) — a
   * maintenance window whose rule is data. Each row with a non-null rule fires
   * `{ id }` once per occurrence, named `cron:<job>:<rowId>:<minute>` (a
   * fixed-time rule's minute is `<zone>:<wall minute>`), so a Sunday 01:30 that
   * a spring-forward skips fires at the next wall minute that exists and an
   * autumn one that happens twice fires once. A write to the model rebinds.
   * Exclusive with `cron`.
   */
  schedules?:   RowSchedules
}

/** Where a job's per-row schedules are read from. Names are as the schema spells them. */
export interface RowSchedules {
  /** The model, PascalCase singular — `Window`. Its read policy must admit the app's own principal. */
  model:     string
  /** The `@cron` column. A row whose value is null binds nothing. */
  cron:      string
  /**
   * The `@zone` column, or `relation.field` one hop away. Absent or null is the
   * server TZ, as for `cron`. A row whose zone the app's own principal may not
   * read is not bound, and a warning names it.
   */
  timeZone?: string
}

export interface RegisteredHandler {
  name:        string
  handler:     JobHandler
  queue:       string
  maxAttempts: number
  retryDelay:  number[]
  onMissingActor: 'fail' | 'system'
  timeout?:    number
  cron?:       string
  timeZone?:   string
  schedules?:  RowSchedules
  /**
   * False when the registration came through `schedule()`, which is the door a
   * database ROW comes in by — a flow's schedule trigger, a Job row with a cron
   * expression. Those are data, so the set of them differs between two
   * databases running identical code, and `registrations()` leaves them out.
   */
  declared:    boolean
}

// ─── Job definition — what defineJob() returns ───────────────────────────────
//
// A job file's default export, and the one statement of that job's name. It is
// also a dispatch handle: `dispatch(sendEmail, { to })` names nothing, so a
// name cannot be typo'd at a call site and the payload is typed by the handler
// rather than being `unknown` on both sides.

export interface JobDefinition<T = unknown> {
  /** Marker autoload uses to tell a job file's default export from anything else. */
  __caravanJob: true
  name:         string
  handler:      JobHandler<T>
  queue:        string
  maxAttempts:  number
  retryDelay:   number[]
  onMissingActor: 'fail' | 'system'
  timeout?:     number
  cron?:        string
  timeZone?:    string
  schedules?:   RowSchedules
}

/**
 * What a job file states. `name` is for a name no filename can hold
 * (`deployment:run`); absent, the file names the job.
 */
export interface JobSpec<T = unknown> extends HandlerOptions {
  name?:   string
  handler: JobHandler<T>
}

/** What dispatch() addresses — a definition, or the name in one. */
export type JobRef = string | { __caravanJob: true; name: string }

/**
 * The slice of Caravan that autoload registers through.
 *
 * Narrower than `Pick<CaravanInstance, 'handle'>` on purpose: `handle` is
 * overloaded, and an overloaded member forces every stub in a test to
 * implement both signatures to be assignable.
 *
 * The DEFINITION form, because that is the one autoload uses. It used to take
 * the name-and-options form and re-list a definition's keys into it, which made
 * it a second whitelist every job-file declaration had to pass — a `timeout`
 * written in a job file was accepted by `defineJob` and silently dropped here.
 * Passing the definition whole is what stops a new key needing to be remembered
 * in three places.
 */
export interface JobRegistrar {
  handle(job: JobDefinition<never>): void
}

// ─── Dispatch options ─────────────────────────────────────────────────────────

export interface DispatchOptions {
  /** Target queue. Default: 'default' */
  queue?:    string
  /** Delay before the job becomes runnable, in ms. Default: 0 */
  delay?:    number
  /** Higher = picked up sooner within same queue. Default: 0 */
  priority?: number
  /** The request that asked for this work. Junction fills it from the call in
   *  scope; a standalone dispatch may state it. */
  correlationId?: string
  /**
   * Deduplication key — a lock on work IN FLIGHT.
   *
   * If a job with this key is pending or running, the dispatch is a no-op and
   * returns that job's id. Once it finishes the key is free again, so the same
   * work can be queued a second time later. Terminal jobs keep their key for
   * inspection.
   *
   * "Only one of these at a time" is what this expresses. It is NOT an
   * idempotency key: it will not stop the same work being done twice on two
   * separate occasions, and a key derived from a row id must not be treated as
   * one — SQLite reuses ids, so `courier-book:4` can name two different orders
   * months apart.
   */
  unique?:   string

  /**
   * Whose behalf this work is on. Default: whoever is in scope at dispatch.
   *
   * Read from `app.principal()`, so a job queued inside a request already runs
   * as the caller who asked for it and nothing has to be said. State it to
   * override — a user id to act for someone else, or `null` for work that is
   * the app's own even though a request happened to start it.
   *
   * An id, not a session: what is stored is who, and the standing is resolved
   * when the job runs. See `App.runAs`.
   */
  actor?:    string | null

  /**
   * WHICH BOT is acting for the actor. Read from `app.principal()` where the
   * actor is the person in scope, so work a bot queues runs only where both may
   * do it. State `null` for work that is the person's own whoever caused it.
   */
  delegate?: string | null

  /**
   * WHICH SUPPORT EPISODE asked. Read from `app.principal()` where the actor is
   * the person in scope, so what an operator queues while acting as a customer
   * names the operator in the trail, however late it runs. It grants nothing.
   * State `null` for work that is the person's own.
   */
  support?: SupportEpisode | null

  /**
   * WHICH TENANT the work is for. Read from `app.tenant()`, so a job queued
   * inside a request already runs in the tenant that asked for it.
   *
   * State `null` for work that spans tenants or belongs to none. An app that
   * declares no tenancy records null either way and nothing downstream reads it.
   *
   * Stored where a session is not, and the distinction is the same one `actor`
   * makes: this is a pointer to a set of rows, and the standing that decides
   * what may be done with them is still re-resolved when the job runs.
   */
  tenant?:   string | null

  /**
   * The row id to queue this job under. Default: a fresh uuid.
   *
   * Stating one makes the dispatch IDEMPOTENT until the cleanup sweep removes
   * the finished job (`cleanupAfter`, 7 days by default): the id is the jobs
   * table's primary key, so a second dispatch under the same id queues nothing
   * and returns that id. This is what `unique` is not — `unique` is a lock on
   * work in flight and frees itself the moment the job is terminal.
   *
   * For a caller that already holds a durable id for the work and is retrying
   * a handoff it cannot confirm: junction's outbox relay dispatches under the
   * outbox row's id, so a crash between the queue insert and the delivery mark
   * replays into a no-op instead of doing the work twice.
   *
   * Only state one that is unique to the work itself. Anything reused names
   * a job that already ran, and the dispatch is silently dropped.
   */
  id?:       string
}

/**
 * What `dispatchMany` shares across the batch. `id` and `unique` name ONE job,
 * so a batch stating either would collapse into the first row.
 */
export type BulkDispatchOptions = Omit<DispatchOptions, 'id' | 'unique'>

// ─── Queue config ─────────────────────────────────────────────────────────────

export interface QueueConfig {
  /** Max concurrent jobs in this queue. Default: 2 */
  concurrency?: number
  /**
   * Default `timeout` (ms) for handlers on this queue that declare none.
   *
   * A queue is where concurrency is decided, so it is also where *how long one
   * slot may be held* belongs — a queue of one is the configuration a single
   * stuck job stalls completely. A handler's own `timeout` wins; absent both,
   * there is no bound.
   */
  timeout?:     number
}

// ─── Plugin options ───────────────────────────────────────────────────────────

export interface CaravanOptions {
  /** Path to the SQLite jobs database. Default: './db/jobs.db' */
  db?:           string
  /**
   * Milliseconds a queue operation waits for another PROCESS's write lock
   * before `SQLITE_BUSY`. Default: 5_000; `0` fails immediately.
   *
   * A jobs database is shared by construction — a second replica, a dispatch
   * from the API, `fli` — so the wait is the normal case rather than the
   * exception. Raise it for a queue draining a long batch beside a busy API;
   * it is a bound on how long ONE call can block this process's event loop,
   * because `bun:sqlite` is synchronous.
   */
  busyTimeout?:  number

  /**
   * `PRAGMA synchronous` on the jobs database. Default: 'NORMAL'.
   *
   * With WAL, NORMAL fsyncs at a checkpoint rather than at every commit — 43x
   * dispatch throughput, and a dispatch inside an HTTP handler stops blocking
   * the event loop on an fsync. It loses committed rows only on POWER LOSS, not
   * on a process crash; a lost claim is a running row whose owner stops
   * heartbeating, which the lease sweep recovers by design. 'FULL' is for a
   * deployment that would rather pay the fsync.
   */
  synchronous?:  'NORMAL' | 'FULL'
  /**
   * Named queue configuration. The 'default' queue always exists.
   * @example { critical: { concurrency: 5 }, email: { concurrency: 1 } }
   */
  queues?:       Record<string, QueueConfig>
  /** How often the worker polls for new jobs, in ms. Default: 1_000 */
  pollInterval?: number
  /**
   * How long `stop()` waits for in-flight jobs before returning, in ms.
   * Default: 30_000.
   *
   * The app's to state because it is the app's SIGTERM grace that has to
   * contain it: one unbounded stuck handler otherwise makes every shutdown take
   * the full 30s and get killed mid-drain regardless (`FJS-295`). Past the
   * deadline the handler may still be running, which is why this instance keeps
   * its owner row rather than dropping it.
   */
  drainTimeout?: number
  /**
   * How long to retain terminal jobs (done/dead/cancelled), in ms.
   * Jobs older than this are deleted during the cleanup sweep.
   * Default: 7 days. Set to 0 to disable cleanup.
   */
  cleanupAfter?: number
  /**
   * The clock the cron scheduler reads. Default: the wall clock. A function, so
   * it is an option of `caravan()` and not a key of `junction.config.js`.
   *
   * It exists so an app can ask whether its own declared schedule fires once
   * across a daylight boundary: the behavior that matters happens on two days a
   * year and a real clock cannot be moved. Job timestamps (`run_at`, leases)
   * stay on the real clock.
   */
  cronClock?: () => Date
  /**
   * Mount admin HTTP endpoints when used as a Junction plugin.
   * GET  /jobs, GET /jobs/{id}, POST /jobs/{id}/retry, POST /jobs/{id}/cancel,
   * POST /jobs/run/{name}. Default: false
   *
   * These are raw routes: no gate, no row policy, no session hook is on the
   * path, and `run/{name}` executes a registered handler with the app's own
   * standing. Under `NODE_ENV=production` they are NOT mounted unless
   * `authorize` is given — a function handed the transport ctx, so an app
   * composes it with its own session and gate. `secret` is a development
   * shortcut compared constant-time against `x-caravan-secret`, and is refused
   * in production.
   *
   * `GET /jobs` redacts each job's `data` unless the request asks for it with
   * `?data=1`: a payload is whatever a caller passed to `dispatch()`.
   */
  admin?: boolean | {
    path?:      string
    secret?:    string
    authorize?: (ctx: unknown) => boolean | Promise<boolean>
  }

  /**
   * How often this instance says it is alive, in ms. Default: 5_000.
   *
   * The same timer reclaims work abandoned by instances that have stopped
   * saying so, so it is also how quickly a crashed process's jobs come back.
   */
  heartbeat?:    number

  /**
   * How long an instance may go quiet before its running jobs are treated as
   * abandoned and re-queued, in ms. Default: 30_000.
   *
   * Longer than `heartbeat` by enough to survive a slow tick — a lease shorter
   * than a few heartbeats reclaims work from a live instance, which is the
   * double execution this whole mechanism exists to stop. Longer also means a
   * genuinely crashed process's jobs wait longer to be retried; 6 missed
   * heartbeats is the default trade.
   */
  lease?:        number
}

// ─── Cron schedule ────────────────────────────────────────────────────────────

export interface CronEntry {
  name:      string
  cron:      string     // standard 5-field cron expression
  handler:   JobHandler
  queue?:    string
  timeZone?: string     // IANA timezone e.g. 'America/New_York'. Default: server TZ
}

// ─── Queue stats ──────────────────────────────────────────────────────────────

export interface QueueStats {
  pending:   number
  running:   number
  /** Completed, over the retention window — the one number that says work is moving. */
  done:      number
  /** Gave up: attempts exhausted or a non-retryable fault. `retry(id)` is the way back. */
  dead:      number
  cancelled: number
  /**
   * Age of the oldest in-flight job on this queue, in ms — `null` when nothing
   * is running.
   *
   * The counts alone cannot show a stall: a queue holding one stuck job reports
   * `running: 1` for the life of the process, which is exactly what a queue
   * doing steady work reports (`FJS-295`). This is the number that separates
   * them, and it needs no threshold to be guessed to do it.
   *
   * `null` rather than 0 where nothing is running — 0 would read as *started
   * this instant*.
   */
  oldestRunningMs: number | null

  /**
   * How long this queue has been paused, in ms — `null` when it is not.
   *
   * A paused queue and an idle one report identical counts, so without this the
   * two are the same answer (`FJS-D198`). An age rather than a flag because
   * `/metrics` keeps numbers only, and because the rule worth alerting on is a
   * pause somebody forgot. Who paused it and why is `queue(name).state()`.
   */
  pausedMs: number | null

  /**
   * Pending rows on this queue whose name THIS process holds no handler for on
   * it — work no worker here will claim, which otherwise waits with nothing
   * logged (`FJS-3569`). Counted against this process's registry, so a
   * producer with no handlers reads all of its work as stranded.
   */
  stranded: number
}

/**
 * Who is holding a queue paused, since when, and what they said. `queue` is
 * `'*'` for the pause over every queue, which is what stops a queue whose own
 * row is absent.
 */
export interface QueuePause {
  queue:    string
  pausedAt: number
  actor:    string | null
  reason:   string | null
  /** What may lift it besides an operator — `null` for an operator's own pause (`FJS-D262`). */
  holder:   string | null
}

/** One operator verb run against a queue — the audit a resume does not erase. */
export interface QueueEvent {
  id:     number
  queue:  string
  verb:   'pause' | 'resume' | 'drain' | 'purge'
  actor:  string | null
  at:     number
  detail: Record<string, unknown> | null
}

/**
 * Whoever ran an operator verb, and why. `actor` defaults to the principal in
 * scope; state it from a console, where there is none. `null` is a stated
 * nobody, and `in` decides — absent is not null.
 */
export interface OperatorOptions {
  actor?:  string | null
  reason?: string
  /**
   * On a pause, recorded on the row. On a resume, the resume lifts only a row
   * carrying it — a deploy lifting its own pause must not lift one an operator
   * put on the queue first. Unstated, a resume lifts whatever is there.
   */
  holder?: string
}

/**
 * A Queue, addressed by name — a VIEW over the set Caravan already derives from
 * configuration, job files and dispatch, never a copy of it (`FJS-D198`).
 *
 * **These are operator verbs.** They belong to a console and an incident, not to
 * a service file: `drain()` blocks and a pause stops work every tenant is
 * waiting on. Over HTTP they are refused below ADMINISTRATOR, and every one that
 * changes something is written to `queue_events`.
 */
export interface QueueHandle {
  readonly name: string

  /**
   * Stop claiming work from this queue, on every instance that shares the
   * jobs database. Work already running finishes; dispatch still queues.
   *
   * A pause over a pause changes nothing and records nothing, and answers with
   * the pause already in force — so the second person is told who the first
   * one was rather than handed a success.
   */
  pause(opts?: OperatorOptions): { changed: boolean; pause: QueuePause }

  /**
   * Claim again. `changed: false` where nothing was lifted, and `pause` is what
   * still stops the queue — another holder's row, or the pause over every queue
   * — so a resume that did nothing says why.
   */
  resume(opts?: OperatorOptions): { changed: boolean; pause: QueuePause | null }

  /**
   * Pause, then wait until nothing is RUNNING in this queue on any instance.
   * A cancelled or timed-out handler that has not returned yet is running.
   * The queue stays paused — lifting it is `resume()`, stated separately.
   *
   * `drained: false` with the count still running is an answer, not a throw:
   * the timeout is the operator's, and a handler that does not finish in it is
   * a fact they need in front of them, not an exception between them and it.
   */
  drain(opts?: OperatorOptions & { timeout?: number }): Promise<{ drained: boolean; running: number; pause: QueuePause }>

  /**
   * Delete this queue's PENDING jobs, delayed ones included. A running job is
   * left to finish (`drain()` is what waits on it) and a finished one is the
   * cleanup sweep's. The rows are gone, not cancelled, so a `unique` key or a
   * stated `id` they held is free to dispatch again. Nothing destroyed records
   * nothing.
   */
  purge(opts?: OperatorOptions): { purged: number }

  /** The pause in force — this queue's own, else the one over every queue — its counts, and the most recent operator verbs. */
  state(opts?: { events?: number }): { name: string; paused: QueuePause | null; stats: QueueStats; events: QueueEvent[] }
}

export interface CaravanStats {
  queues: Record<string, QueueStats>
  total:  QueueStats
}

// ─── Duck-typed Junction app interface ───────────────────────────────────────
// Caravan doesn't import @frontierjs/junction — it shape-matches what it needs.

/** The slice of Junction's event bus that Caravan emits through. */
export interface CaravanTelemetry {
  emit(event: string, data?: unknown): unknown
}

/**
 * Deliberately NO `[key: string]: unknown` index signature.
 *
 * An index signature here made `CaravanApp` unassignable *from* Junction's
 * `App` (which has none), and because `register(app: CaravanApp)` puts the app
 * in a contravariant position, that made the whole plugin unassignable to
 * Junction's `PluginInput` — so `app.configure(caravan())` failed to
 * typecheck for every TypeScript consumer. List the fields Caravan actually
 * touches instead; anything else goes through an explicit cast at the use site.
 */
export interface CaravanApp {
  /** Junction's metrics seam — if present, Caravan contributes job stats */
  registerMetricsSource?: (name: string, fn: () => unknown) => void
  /** Junction's readiness seam — if present, Caravan contributes a stall check */
  registerReadiness?: (name: string, fn: () => boolean | Promise<boolean>) => void
  /** Junction's telemetry bus — if present, Caravan emits job lifecycle events */
  telemetry?: CaravanTelemetry
  /** Where Caravan attaches itself — Junction's augmentable `App.jobs` slot */
  jobs?: unknown
  /**
   * Junction's guarded namespace owner. Used when present so a second plugin
   * owning `app.jobs` fails loudly instead of silently winning; falls back to
   * plain assignment against an older Junction.
   */
  own?: (name: string, value: unknown) => void
  /** Junction's resolved config — read for an optional `caravan` section */
  config?: unknown
  /** `createApp({ root })` — `*.job.ts` files load from `jobs/` beside it (`FJS-D1080`) */
  root?: string | null

  /**
   * WHO is in scope right now — read at dispatch to record who asked.
   *
   * Optional because Caravan runs standalone, where there is no request and no
   * principal to read. A job dispatched with neither this nor an explicit
   * `actor` records nobody and runs as the app itself.
   */
  principal?: () => { id?: string; support?: SessionContext['support'] } | null

  /** The app's Data client, scoped as a call would be. Optional: standalone there is no client. */
  withDb?: <T>(fn: (db: unknown) => T | Promise<T>) => Promise<T>

  /**
   * Who a raw route's caller is, claims included, and the client scoped to it —
   * asked what level the app grades an operator at (`db.$levelOf`), where
   * Caravan has no mapping of its own. Optional for `withDb`'s reason, and the
   * shipped grader answers there.
   */
  principalFor?: (ctx: any) => Promise<{ db: unknown; user: unknown }>

  /**
   * `createApp({ db })`'s root client, which a row-bound schedule taps for
   * writes: under row tenancy `withDb` hands over a scoped client, and a
   * Litestone tap is on the root alone.
   */
  db?: unknown

  /**
   * The tenant registry under `createApp({ tenants })`, where there is no one
   * client: a job's row-bound schedules are read from each tenant it lists.
   */
  tenants?: unknown

  /**
   * Junction's Observer for each tenant client the app opens — how a
   * row-bound schedule follows a tenant's writes.
   */
  onTenantClient?: (observer: (client: unknown, tenantId: string) => void) => () => void

  /**
   * WHICH TENANT is in scope right now — read at dispatch, beside the actor.
   *
   * Optional for `principal`'s reason: Caravan runs standalone, and an app that
   * declares no tenancy never defines it.
   */
  tenant?: () => string | null

  /**
   * WHICH REQUEST is in scope right now — read at dispatch, beside the actor
   * and the tenant.
   *
   * Optional for their reason. Without it a job dispatched inside a request
   * carried no id the request also had, so the two halves of one unit of work
   * could not be joined in a log or a trace.
   */
  correlationId?: () => string | null

  /**
   * Run the handler on behalf of a principal, re-resolved now.
   *
   * The seam that removes the oldest hazard in this package: a job had no
   * principal, and no principal is STRANGER(0), so a handler writing back
   * through `app.service('x').patch(…)` was refused by the model's own `@@gate`
   * unless every job carried a hand-written `{ user: SYSTEM }`.
   *
   * Junction's implementation opens an AsyncLocalStorage scope, so a service
   * call inside the handler that names no auth inherits this principal — the
   * same propagation any nested call gets.
   *
   * Absent (standalone Caravan) means the handler is called directly and
   * `ctx.user` is null. Nothing to be graded by, and nothing pretending.
   */
  runAs?: <T>(
    userId:   string | null,
    optsOrFn: { tenant?: string | null; delegate?: string | null; support?: SupportEpisode | null } | ((user: SessionContext | null) => T | Promise<T>),
    fn?:      (user: SessionContext | null) => T | Promise<T>,
  ) => Promise<T>

  /** Junction's service caller — reached from a handler as `ctx.app.service(…)`. */
  service?: (name: string) => unknown
}

// ─── Public Caravan instance ──────────────────────────────────────────────────

export interface CaravanInstance {
  /**
   * Dispatch a job by its definition — the import IS the name, and `data` is
   * typed by the handler that will receive it.
   *
   * Can be called before start() — jobs are persisted immediately.
   */
  dispatch<T>(job: JobDefinition<T>, data: T, opts?: DispatchOptions): Promise<string>

  /**
   * Dispatch a job by name. Nothing reconciles the string with the handler
   * that answers to it, so a typo is a job no worker ever picks up; prefer the
   * definition where the file can be imported.
   */
  dispatch<T = unknown>(name: string, data: T, opts?: DispatchOptions): Promise<string>

  /**
   * Dispatch one job per payload in a single transaction, returning the ids in
   * order. All or nothing: a payload that cannot be encoded queues none of
   * them. Under `synchronous: 'FULL'` this is one fsync where N dispatches are N.
   */
  dispatchMany<T>(job: JobDefinition<T>, data: T[], opts?: BulkDispatchOptions): Promise<string[]>
  dispatchMany<T = unknown>(name: string, data: T[], opts?: BulkDispatchOptions): Promise<string[]>

  /** Register a job definition — its own queue, retries and cron. */
  handle<T>(job: JobDefinition<T>): void

  /** Register a handler for a job type. Must be called before start(). */
  handle<T = unknown>(name: string, handler: JobHandler<T>, opts?: HandlerOptions): void

  /** Cancel a job by ID. Works on pending or running jobs. No-op if already terminal. */
  cancel(id: string): Promise<boolean>

  /** Re-queue a dead or cancelled job (resets attempts to 0, clears error). */
  retry(id: string): Promise<boolean>

  /** Current queue statistics. */
  stats(): CaravanStats

  /**
   * One queue, by name. REFUSES a name no configuration, job file, job row or
   * pause has ever named, and lists the ones that exist — `ensureQueue` creates
   * on demand, which is right for a dispatch and wrong here, because pausing a
   * queue the pause itself created is a green answer to a question nobody asked.
   */
  queue(name: string): QueueHandle

  /**
   * Operator verbs over EVERY queue, including one first named after the pause.
   * Not `stop()`: that ends this process's workers, where a pause is read by
   * every instance on the jobs database and outlives a restart. Recorded under
   * the queue `'*'`; a queue's own pause is a separate row and survives this
   * resume.
   */
  pause(opts?: OperatorOptions): { changed: boolean; pause: QueuePause }
  resume(opts?: OperatorOptions): { changed: boolean; pause: QueuePause | null }
  drain(opts?: OperatorOptions & { timeout?: number }): Promise<{ drained: boolean; running: number; pause: QueuePause }>
  purge(opts?: OperatorOptions): { purged: number }

  /** Start the workers, cron and sweeps. As a plugin, junction's `start-work` phase calls it; a one-shot boot does not. */
  start(): Promise<void>

  /** Stop the worker loop gracefully — waits for in-flight jobs to finish. */
  stop(): Promise<void>

  /**
   * List recent jobs with optional filters.
   */
  list(opts?: { queue?: string; status?: JobStatus; limit?: number; offset?: number }): JobRecord[]

  /**
   * Get a single job by ID.
   */
  find(id: string): JobRecord | null

  /**
   * Every job one request dispatched — the correlation id stamped on each at
   * dispatch, oldest first, at most 100. How work that holds a request open
   * finds what the request started without anything declaring it (`FJS-D406`).
   */
  findByCorrelation(correlationId: string): JobRecord[]

  /**
   * Register a recurring cron job.
   * Uses standard 5-field cron syntax: '0 2 * * *' = 2am daily.
   *
   * Sugar over `handle(name, handler, { cron })`, which is the same
   * registration a `*.job.ts` file makes for itself. Reach for this when the
   * handler is not a job file — a closure, or a function imported from
   * somewhere that is not `jobs/`.
   *
   * @param opts.timeZone IANA timezone string — job fires at the right local time
   */
  schedule(name: string, cron: string, handler: JobHandler, opts?: { queue?: string; timeZone?: string }): void

  /**
   * Stop a schedule firing. Answers whether one was registered under that name.
   *
   * The counterpart `schedule()` did not have, and it is only needed for the
   * schedules that do not come from a `*.job.ts` file: a job file's schedule
   * lives as long as the process, but one registered from a DATABASE ROW stops
   * being true when the row is deleted or stops being a scheduled job. Without
   * this the timer kept firing for the rest of the process, dispatching work
   * for a job nobody could see.
   *
   * The HANDLER stays registered — an in-flight or already-queued run must
   * still find something to execute. This unbinds the clock, nothing else.
   */
  unschedule(name: string): boolean

  /**
   * Every registered handler's DECLARATION, name-sorted — what runs, on which
   * queue, on what schedule, with what retry budget.
   *
   * The other question from `nextRuns()`, which reads a live clock and sees only
   * the scheduled ones. This one is a fact about the app, so it holds still: two
   * boots of the same code answer identically, which is what lets `junction
   * jobs` commit it and diff it. A schedule that stopped being registered is
   * otherwise invisible — every scheduled job in one app stopped firing at the
   * first restart with every row still reading `scheduled` (`FJS-327`), and
   * nothing anywhere could have been asked.
   *
   * No handler function: a closure is not part of what an app declared.
   */
  registrations(): Array<{
    name:        string
    queue:       string
    cron:        string | null
    timeZone:    string | null
    maxAttempts: number
    retryDelay:  number[]
    timeout:     number | null
  }>

  /** Returns the next scheduled fire time for each registered cron. */
  nextRuns(): Array<{ name: string; cron: string; nextRun: Date | null }>

  // Junction plugin protocol
  name:      string
  /** The `caravan` section keys of junction.config.js (`CARAVAN_CONFIG_KEYS`). */
  configKeys: readonly string[]
  register:  (app: CaravanApp) => Promise<void> | void
  boot?:     (app: CaravanApp) => Promise<void> | void
  work?:     (app: CaravanApp) => Promise<void> | void
  ready?:    (app: CaravanApp) => Promise<void> | void
  shutdown?: (app: CaravanApp) => Promise<void> | void
}
