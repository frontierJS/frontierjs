// src/index.ts
// @frontierjs/caravan — SQLite-backed job queue for Bun.
//
// Standalone usage:
//   const queue = caravan({ queues: { email: { concurrency: 1 } } })
//   queue.handle('send-email', async (ctx) => { ... })
//   await queue.start()
//   await queue.dispatch('send-email', { to: 'alice@example.com' })
//
// As a Junction plugin, loading `jobs/` beside `createApp({ root })`:
//   app.configure(caravan())
//   await app.jobs.dispatch('send-email', { to: 'alice@example.com' })
//
// A handler then reaches the app as `ctx.app` and runs as whoever dispatched
// the job — see JobContext in types.ts.

import { timingSafeEqual } from 'node:crypto'
import { occurrenceKey } from '@frontierjs/toolbelt/history'
import { jsonLoss, jsonLossAdvice } from '@frontierjs/toolbelt/json'
import { REDACTED } from '@frontierjs/toolbelt/redact'
import { DEV_ENV } from '@frontierjs/toolbelt/devline'
import { LEVELS, levelPasses, levelName, gradeStanding, delegateOf } from '@frontierjs/toolbelt/gate'
import type { Database }                            from 'bun:sqlite'
import { openDb, buildStatements, aggregateStats, reclaimFreePages, isPrimaryKeyCollision, isUniqueKeyCollision } from './db.ts'
import type { Statements, PauseRow }                from './db.ts'
import { EVERY_QUEUE, DEFAULT_DB_PATH, DEFAULT_LEASE_MS } from './db.ts'
import { QueueWorker, WorkerPool, isDelay }         from './worker.ts'
import { autoloadJobs, JOB_STAMP }                 from './autoload.ts'
import { CronScheduler, fireParts }                 from './cron.ts'
import type {
  CaravanOptions, CaravanInstance, CaravanApp, CaravanTelemetry,
  CaravanStats, DispatchOptions, BulkDispatchOptions, HandlerOptions,
  JobDefinition, JobHandler, JobRecord, JobRef, JobSpec, JobStatus, PayloadGuard,
  QueueConfig, RegisteredHandler, RowSchedules,
  QueueHandle, QueuePause, QueueEvent, OperatorOptions,
} from './types.ts'

export type {
  CaravanOptions, CaravanInstance, CaravanStats,
  Job, JobContext, JobDefinition, JobHandler, JobRef, JobRegistrar, JobSpec, NotJson, PayloadGuard,
  HandlerOptions, DispatchOptions, BulkDispatchOptions, RowSchedules,
  JobRecord, JobStatus, QueueConfig, QueueStats,
  QueueHandle, QueuePause, QueueEvent, OperatorOptions,
  CronEntry,
} from './types.ts'

// Contribute the real type of `app.jobs` to Junction's augmentable slot.
// Augment the interface — never redeclare `App.jobs` — see the AppConduit
// note in the repo CLAUDE.md: a redeclaration silently loses (TS2717) and
// `app.jobs` resolves to `{}` at every call site.
declare module '@frontierjs/junction' {
  interface AppJobs extends CaravanInstance {}
}

// ─── caravan ────────────────────────────────────────────────────────────

/** What a row-bound schedule asks of a Litestone client to follow its writes. */
type ScheduleClient = {
  $tapEvents?: (fn: (e: { model?: string }) => void) => () => void
  $schema?:    { models?: Array<{ name: string; fields: Array<{ name: string; type?: { name?: string }; attributes?: Array<{ kind: string; fields?: string[] }> }> }> }
}

/** One row's schedule; `tenant` is the row's own, read under `strategy row` only. */
type RowRule = { cron: string; timeZone: string | undefined; tenant?: string | null; zoneUnread?: boolean }
type ScheduleRow = { id: unknown; cron: string | null; timeZone: string | undefined; tenant?: string | null; zoneUnread?: boolean }

/**
 * A row's zone and tenant are read by its foreign key, as Litestone's `@zoned`
 * and write events read them: a removed, expired or template parent is hidden
 * from a list and is still the one its live row names.
 */
const PARENT_AS_NAMED = { withDeleted: true, withTemplates: true, withExpired: true }

/** A Litestone client's resolved tenancy; it throws on an unknown `$` name, so probed with `in`. */
function tenancyOf(db: unknown): { strategy?: string; column?: string } | null {
  if (!db || typeof db !== 'object' || !('$tenancy' in db)) return null
  try { return (db as { $tenancy?: { strategy?: string; column?: string } | null }).$tenancy ?? null } catch { return null }
}

// ─── What a payload may be (FJS-D480) ────────────────────────────────────────
// A payload is a receipt — ids and scalars — stored as JSON and handed to the
// handler parsed. What JSON would turn into something else is refused here,
// where the mistake is made, rather than found by the handler as a Date typed
// as a Date that is a string. A value too large to be a receipt belongs in a
// row the job reads; the admin listing ships every payload whole.

export const PAYLOAD_MAX_BYTES = 256 * 1024

/**
 * The keys of the `caravan` section of `junction.config.js` that
 * `applyJunctionConfig` reads, and the list junction refuses any other key
 * against at start() (`FJS-940`). `test/junction-integration.test.ts` holds it
 * against the reader in both directions.
 */
export const CARAVAN_CONFIG_KEYS = [
  'db', 'busyTimeout', 'synchronous', 'cleanupAfter', 'pollInterval',
  'drainTimeout', 'admin', 'heartbeat', 'lease', 'queues',
] as const

function payloadLoss(v: unknown, path: string, seen: Set<object>): [string, string] | null {
  const kind = jsonLoss(v)
  if (kind) return [path, kind]
  if (v === null || typeof v !== 'object' || seen.has(v)) return null
  seen.add(v)
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) {
      // JSON drops an undefined member, which reads back as undefined, but
      // writes null for an undefined item or a hole.
      if (v[i] === undefined) return [`${path}[${i}]`, 'undefined']
      const hit = payloadLoss(v[i], `${path}[${i}]`, seen)
      if (hit) return hit
    }
  } else {
    for (const k of Object.keys(v)) {
      const hit = payloadLoss((v as Record<string, unknown>)[k], `${path}.${k}`, seen)
      if (hit) return hit
    }
  }
  seen.delete(v)
  return null
}

function encodePayload(name: string, data: unknown): string {
  const hit = payloadLoss(data, 'data', new Set())
  if (hit) {
    const [path, kind] = hit
    throw new Error(`[Caravan] cannot dispatch "${name}": ${path} is ${kind}, which JSON would not hand back — ${jsonLossAdvice(kind)}`)
  }
  const encoded = JSON.stringify(data)
  const bytes = Buffer.byteLength(encoded)
  if (bytes > PAYLOAD_MAX_BYTES)
    throw new Error(`[Caravan] cannot dispatch "${name}": the payload is ${bytes} bytes, over the ${PAYLOAD_MAX_BYTES}-byte bound — put the value in a row and dispatch its id`)
  return encoded
}

/** `'*'` is every queue to the verbs, so a queue by that name would make
 *  `queue('*')` answer, and purging it would delete every queue's pending jobs. */
function refuseEveryQueue(name: string): void {
  if (name === EVERY_QUEUE)
    throw new Error(`[Caravan] '${EVERY_QUEUE}' is not a queue name — it stands for every queue. Name the queue the job runs on.`)
}

export function caravan(opts: CaravanOptions = {}): CaravanInstance {
  // Every option is held in a `let` and read at the moment it is first needed.
  // register() may still change it: the caravan section of junction.config.js
  // does not exist until an app hands it over, and opening the database and
  // building the workers in this function is exactly what made `db`,
  // `pollInterval`, `queues` and `admin` unsettable from a config file at all.
  let dbPath       = opts.db           ?? DEFAULT_DB_PATH
  let busyTimeout  = opts.busyTimeout  ?? 5_000
  let synchronous  = opts.synchronous  ?? 'NORMAL'
  let pollInterval = opts.pollInterval ?? 1_000
  let drainTimeout = opts.drainTimeout ?? 30_000
  // `jobs/` beside the app's root (`FJS-D1080`), set at boot; standalone, none.
  let jobsDir: string | null = null
  let cleanupAfter = opts.cleanupAfter ?? 7 * 24 * 60 * 60 * 1_000  // 7 days
  let adminOpts    = opts.admin
  let heartbeatMs  = opts.heartbeat ?? 5_000
  let leaseMs      = opts.lease     ?? DEFAULT_LEASE_MS

  // No prototype: a queue NAME is a key here, and on a plain object the queue
  // `constructor` reads as already configured, so nothing ever built its worker.
  const queueConf: Record<string, QueueConfig> = Object.assign(Object.create(null), {
    default: { concurrency: 2 },
    ...(opts.queues ?? {}),
  })
  for (const name of Object.keys(queueConf)) refuseEveryQueue(name)

  // WHO this instance is, until a stop() leaves work behind. One jobs.db is trivially
  // opened twice, and every running row carries the id of the instance holding
  // it so recovery can reclaim a crashed process's work without touching a live
  // one's (FJS-294). A stop() that abandons a running job takes a new one, so a
  // start() after it does not go on vouching for that row.
  let   ownerId  = crypto.randomUUID()

  const handlers = new Map<string, RegisteredHandler>()
  // Rows dispatched by a bare name before its handler registered and with no
  // queue stated: they took `default` and its retries, and a worker claims only
  // names whose handler is on its own queue, so registration moves them
  // (`FJS-3569`). Kept until start(), the documented end of registration: the
  // job files load in boot(), and a plugin after this one registers its
  // handlers in its own boot(). After that a name with no handler is one this
  // process never serves, and remembering it would grow per dispatch. A row
  // nothing moves is `stats().stranded`.
  //
  // A producer beside a worker process never reaches start(), so the list also
  // drops the rows no longer pending each time it doubles: registration moves
  // pending rows only, and `pruneAt` keeps the reads to about one a dispatch.
  const unresolved = new Map<string, { ids: string[]; pruneAt: number }>()
  let   registryLoaded = false
  const pool     = new WorkerPool()
  const cron     = new CronScheduler({ now: opts.cronClock })
  let   started  = false
  // start() and stop() run one at a time, in the order they were called. Both
  // await, and `started` is only true between them, so a stop() inside a start()
  // closed the database under timers not yet made, a second start() made every
  // timer twice, and a start() inside a drain answered that it was running.
  let   turn: Promise<void> = Promise.resolve()
  const inTurn = (fn: () => Promise<void>) => (): Promise<void> => {
    const mine = turn.then(fn)
    turn = mine.catch(() => {})
    return mine
  }
  // stop() is draining the workers it found, and waits for no others.
  let   stopping = false
  let   telemetry: CaravanTelemetry | null = null
  let   ownerTimer: ReturnType<typeof setInterval> | null = null
  // Held where ownerTimer is held, for the reason it is: a `const` local to
  // start() cannot be cleared, so the hourly sweep went on firing against a
  // closed handle after stop() and a restart added a second one.
  let   sweepTimer: ReturnType<typeof setInterval> | null = null
  // The cleanup sweep yields between batches, so the hourly timer can fire
  // into a sweep that has not finished.
  let   sweeping = false
  // The running app, or null standalone. Held so dispatch can read who is in
  // scope and the worker can open a scope to run the handler in.
  let   host: CaravanApp | null = null
  // Per job declaring `schedules`, the rows it has bound and their rule, per
  // database: `null` is the app's one client, a string a tenant's. `chain`
  // serializes the re-reads, since two writes in a row must not let the older
  // read land last and rebind a rule that is gone.
  const rowBound = new Map<string, {
    spec:  RowSchedules
    queue: string
    bound: Map<string | null, Map<string, RowRule>>
    chain: Promise<void>
  }>()
  let   untapRows: (() => void) | null = null

  // ── The database, opened on first use ──────────────────────────────────────
  //
  // Nothing but a queue operation needs it, and every one of those happens
  // after register(): a plugin is configured before it is booted, and a
  // standalone queue has no config to wait for. `openedPath` is what the config
  // merge reads to tell a caller their path arrived too late, rather than
  // silently running against a different file than the one they named.

  let runtime:    { db: Database; stmts: Statements } | null = null
  let openedPath: string | null = null

  const rt = (): { db: Database; stmts: Statements } => {
    if (!runtime) {
      const db = openDb(dbPath, busyTimeout, synchronous)
      runtime    = { db, stmts: buildStatements(db) }
      openedPath = dbPath
    }
    return runtime
  }

  // ── Ownership ──────────────────────────────────────────────────────────────
  //
  // The answer to "is this 'running' row being executed by anybody?" — which
  // one process never had to ask and two always do. This instance renews its
  // lease, reclaims the rows of instances whose lease has expired, and forgets
  // the owners themselves once nothing can be holding a row for them.
  //
  // The lease is renewed by a timer, so a handler that BLOCKS the event loop
  // for longer than `lease` stalls its own heartbeat and has its work reclaimed
  // under it. That is the same ground as FJS-295 and the same answer: work that
  // does not yield is work this queue cannot supervise.

  // Every timer callback here catches its own throw. `sweepOwners` used to
  // throw `database is locked` out of a `setInterval`, which is an
  // uncaughtException and a dead process — and the heartbeat it missed on the
  // way out is exactly what makes another instance reclaim this one's running
  // rows. A missed sweep is nothing; a missed sweep that kills the process is
  // the failure.
  const onTimer = (label: string, fn: () => void) => (): void => {
    try { fn() } catch (err) {
      console.warn(`[Caravan] ${label} failed and was skipped:`, (err as Error)?.message ?? err)
    }
  }

  const sweepOwners = (): void => {
    if (!runtime) return
    const { stmts } = rt()
    const now    = Date.now()
    const cutoff = now - leaseMs

    stmts.heartbeat.run({ id: ownerId, now })
    for (const row of stmts.reclaimAbandoned.all({ cutoff, now })) {
      if (row.status !== 'dead') continue
      // Said as the worker says it for an attempt that threw: no worker saw
      // this one end, so nothing else will.
      console.error(
        `[Caravan] job '${row.name}' (${row.id}) on queue '${row.queue}' ` +
        `is dead after ${row.attempts} attempt${row.attempts === 1 ? '' : 's'}: ${row.error}`
      )
      telemetry?.emit('caravan.job.failed', {
        id:         row.id,
        queue:      row.queue,
        name:       row.name,
        error:      row.error,
        attempts:   row.attempts,
        status:     'dead',
        durationMs: now - (row.started_at ?? now),
      })
    }
    // Pruned at twice the lease, after the reclaim: a dead owner's rows are
    // released by the sweep above, and keeping the owner row one lease longer
    // is what lets `list()` and a person reading the table still see which
    // instance had them.
    stmts.pruneOwners.run({ cutoff: now - leaseMs * 2 })
    stmts.pruneOrphans.run()
  }

  // ── Queues ─────────────────────────────────────────────────────────────────
  //
  // A queue is a NAME until the pool is running. Workers are built in start(),
  // after autoload, so a queue a job file or a config file names still gets
  // one; a queue named for the first time after that (a runtime dispatch, a
  // late handle()) gets its worker immediately. While stop() drains it gets
  // none: stop() would not wait for that worker, so the row stays pending for
  // the next start() or another instance.

  // ── operator verbs ────────────────────────────────────────────────────────
  //
  // `queue(name)` is a view over the derived set of queues and never a copy of
  // it (`FJS-D198`). What it adds is a NAME that refuses: the set is every queue
  // configuration, a job file, a job row or a pause has ever named, and anything
  // else is a typo whose pause would otherwise be a green answer about a queue
  // nothing uses.

  const knownQueues = (): string[] => {
    const names = new Set(Object.keys(queueConf))
    for (const row of rt().stmts.queuesInData.all()) names.add(row.queue)
    return [...names].sort()
  }

  const toPause = (row: PauseRow): QueuePause => ({
    queue: row.queue, pausedAt: row.paused_at, actor: row.actor_id, reason: row.reason, holder: row.holder,
  })

  // Absent is not null: an unstated actor is whoever is in scope, a stated
  // `null` is nobody. The same rule `dispatch` makes about the same column.
  const operatorOf = (o: OperatorOptions = {}): string | null => {
    if ('actor' in o) return o.actor ?? null
    const user = host?.principal?.() ?? null
    // The bot did it, where one is acting for them.
    const acting = delegateOf(user)
    return acting ? String(acting.id) : user?.id ?? null
  }

  const recordEvent = (queue: string, verb: QueueEvent['verb'], actor: string | null, detail: Record<string, unknown> | null) => {
    const at = Date.now()
    rt().stmts.recordQueueEvent.run({ queue, verb, actor, at, detail: detail ? JSON.stringify(detail) : null })
    telemetry?.emit(`caravan.queue.${verb}`, { queue, actor, at, ...(detail ?? {}) })
  }

  // One implementation for a queue and for every queue, since the only thing
  // that differs is the row the verbs write. `scope` is a queue name or '*'.
  const operatorVerbs = (scope: string) => {
    const verbs = {
      pause(o: OperatorOptions = {}) {
        const { stmts } = rt()
        const actor  = operatorOf(o)
        const reason = o.reason ?? null
        const res    = stmts.pauseQueue.run({ queue: scope, at: Date.now(), actor, reason, holder: o.holder ?? null })
        const pause  = toPause(stmts.getPause.get({ queue: scope })!)
        // Nothing changed, so nothing is recorded — an audit row for a pause
        // that was already in force would name the wrong person as holding it.
        if (res.changes > 0) recordEvent(scope, 'pause', actor, reason ? { reason } : null)
        return { changed: res.changes > 0, pause }
      },

      resume(o: OperatorOptions = {}) {
        const { stmts } = rt()
        const held = stmts.getPause.get({ queue: scope })
        const res  = stmts.resumeQueue.run({ queue: scope, holder: o.holder ?? null })
        if (res.changes > 0)
          recordEvent(scope, 'resume', operatorOf(o), held ? { pausedAt: held.paused_at, pausedBy: held.actor_id } : null)
        const still = stmts.pauseInForce.get({ queue: scope })
        return { changed: res.changes > 0, pause: still ? toPause(still) : null }
      },

      async drain(o: OperatorOptions & { timeout?: number } = {}) {
        const timeout = o.timeout ?? drainTimeout
        const { pause } = verbs.pause(o)
        const deadline  = Date.now() + timeout
        const running   = () => rt().stmts.runningInQueue.get({ queue: scope, cutoff: Date.now() - leaseMs })?.count ?? 0
        let count = running()
        while (count > 0 && Date.now() < deadline) {
          await Bun.sleep(100)
          count = running()
        }
        recordEvent(scope, 'drain', operatorOf(o), { drained: count === 0, running: count, timeout })
        return { drained: count === 0, running: count, pause }
      },

      purge(o: OperatorOptions = {}) {
        const { stmts } = rt()
        const actor  = operatorOf(o)
        const reason = o.reason ?? null
        const purged = stmts.purgeQueue.run({ queue: scope }).changes
        // A purge that destroyed nothing is not an act worth an audit row.
        if (purged > 0) recordEvent(scope, 'purge', actor, { purged, ...(reason ? { reason } : {}) })
        return { purged }
      },
    }
    return verbs
  }

  const queueHandle = (name: string): QueueHandle => {
    const known = knownQueues()
    if (!known.includes(name))
      throw Object.assign(
        new Error(`[Caravan] no queue named '${name}' — the queues this app has are: ${known.join(', ') || '(none)'}`),
        { status: 404 })

    return {
      name,
      ...operatorVerbs(name),

      state(o = {}) {
        const { stmts } = rt()
        const held   = stmts.pauseInForce.get({ queue: name })
        const events = stmts.queueEvents.all({ queue: name, limit: o.events ?? 20 }).map(e => ({
          id: e.id, queue: e.queue, verb: e.verb as QueueEvent['verb'], actor: e.actor_id, at: e.at,
          detail: e.detail ? JSON.parse(e.detail) : null,
        }))
        // stats() lists what is configured, queued or paused. A queue known from
        // elsewhere, or emptied since this handle was taken, is in none of those
        // and its counts are zeros, not absent.
        const stats = caravan.stats().queues[name]
          ?? aggregateStats([], [name], [], Date.now(), stmts.allPauses.all()).queues[name]
        return { name, paused: held ? toPause(held) : null, stats, events }
      },
    }
  }

  const ensureQueue = (queue: string): void => {
    refuseEveryQueue(queue)
    if (!queueConf[queue]) queueConf[queue] = { concurrency: 2 }
    if (!started || stopping || pool.has(queue)) return

    const { db, stmts } = rt()
    const worker = new QueueWorker(queue, queueConf[queue], db, stmts, handlers, pollInterval, ownerId, telemetry, drainTimeout)
    worker._app = host
    pool.add(worker)
    worker.start()
  }

  // Handlers known, nothing running: what a one-shot boot needs so dispatch()
  // accepts a job file's name and the serving process's worker runs it.
  // `started` is false here, so handle() records the queue name rather than
  // building a worker per file. Once per queue: a second autoload would
  // register every handler twice. The LOAD is remembered, not a flag that one
  // began: a file autoload refuses leaves the registry with whatever registered
  // before it, and a flag let the next start() serve that subset in silence.
  let jobFiles: Promise<void> | null = null
  const loadJobFiles = async (): Promise<void> => {
    if (!jobsDir) return
    await (jobFiles ??= readJobFiles(jobsDir))
  }
  const readJobFiles = async (dir: string): Promise<void> => {
    const loaded = await autoloadJobs(dir, caravan)
    // Under `fli dev` the count is boot noise between the summary and the
    // first request; a verbose run starts without the variable and prints it.
    if (loaded.length > 0 && !process.env[DEV_ENV]) {
      console.log(`[Caravan] Loaded ${loaded.length} job handler${loaded.length > 1 ? 's' : ''}`)
    }
  }

  // ── Public API ─────────────────────────────────────────────────────────────

  // ── junction.config.js ────────────────────────────────────────────────────
  //
  // Read at boot(), never at register(): register() runs the moment
  // `app.configure(caravan(...))` is called and junction does not load
  // junction.config.js until `start()`, so anything read there is the config as
  // it was BEFORE the file — which is to say, without it (`FJS-416`).

  function applyJunctionConfig(app: CaravanApp): void {
      // The caravan section of junction.config.js. Every key is honored, and
      // opts always wins — explicit beats config file. Absent is not a value:
      // the tests are `=== undefined`, so `cleanupAfter: 0` from a config file
      // disables the sweep rather than reading as "unset" (`admin: false` the
      // same way).
      const junctionCaravan = (app as {
        config?: { _junction?: { caravan?: Partial<CaravanOptions> } }
      }).config?._junction?.caravan

      if (junctionCaravan) {
        if (opts.db           === undefined && junctionCaravan.db           !== undefined) dbPath       = junctionCaravan.db
        if (opts.busyTimeout  === undefined && junctionCaravan.busyTimeout  !== undefined) busyTimeout  = junctionCaravan.busyTimeout
        if (opts.synchronous  === undefined && junctionCaravan.synchronous  !== undefined) synchronous  = junctionCaravan.synchronous
        if (opts.cleanupAfter === undefined && junctionCaravan.cleanupAfter !== undefined) cleanupAfter = junctionCaravan.cleanupAfter
        if (opts.pollInterval === undefined && junctionCaravan.pollInterval !== undefined) pollInterval = junctionCaravan.pollInterval
        if (opts.drainTimeout === undefined && junctionCaravan.drainTimeout !== undefined) drainTimeout = junctionCaravan.drainTimeout
        if (opts.admin        === undefined && junctionCaravan.admin        !== undefined) adminOpts    = junctionCaravan.admin
        if (opts.heartbeat    === undefined && junctionCaravan.heartbeat    !== undefined) heartbeatMs  = junctionCaravan.heartbeat
        if (opts.lease        === undefined && junctionCaravan.lease        !== undefined) leaseMs      = junctionCaravan.lease

        // Per queue rather than wholesale: a queue named in both places keeps
        // the opts config, a queue only the file names is added.
        for (const [name, config] of Object.entries(junctionCaravan.queues ?? {})) {
          refuseEveryQueue(name)
          const stated = opts.queues && Object.hasOwn(opts.queues, name) ? opts.queues[name] : undefined
          if (!stated) queueConf[name] = config
        }

        // The database opens on first use, which is normally after this. A
        // dispatch before configure() opens it at the default path, and a
        // config file naming a different one can no longer take effect — say so
        // rather than run against a file the app did not name.
        if (openedPath && openedPath !== dbPath) {
          console.warn(
            `[Caravan] jobs database was already opened at '${openedPath}', so the configured '${dbPath}' is not in use — ` +
            `something dispatched or read the queue before app.configure(caravan(…))`
          )
          dbPath = openedPath
        }
      }
  }

  // What the admin surface may say about a payload. `data` is the caller's own
  // arguments — the string, not a parse — so a redacted row keeps the shape a
  // reader expects and says why the value is not there.
  const redactList = (rows: JobRecord[], withData: boolean): JobRecord[] =>
    withData ? rows : rows.map(r => ({ ...r, data: REDACTED }))

  // ── admin routes ──────────────────────────────────────────────────────────
  //
  // Mounted at boot() rather than register(), because whether to mount them at
  // all can come from junction.config.js and that file is not loaded until
  // start() (`FJS-416`). Still early enough: junction's `boot-plugins` phase
  // runs before `service-routes` and before `listen`.

  function mountAdminRoutes(app: CaravanApp): void {
    if (!adminOpts) return

    const adminCfg  = adminOpts === true ? {} : adminOpts
      // Every sub-route is spelled onto this, so a trailing slash would mount
      // them at '/ops//schedules', where no request arrives. A bare '/' stays.
      const basePath  = (adminCfg.path ?? '/jobs').replace(/(?<=.)\/+$/, '')
      const secret    = adminCfg.secret
      const authorize = adminCfg.authorize

      // These routes are raw `app.get`/`app.post`, so no `@@gate`, no row
      // policy and no session hook is on the path by construction — and
      // `POST /jobs/run/{name}` executes any registered handler with the app's
      // own standing, while `GET /jobs` returns every payload in plaintext.
      // Unauthenticated in production, that is remote job execution on the
      // public API prefix. Refused rather than served, the way junction's own
      // devtools plugin refuses: an authorizer is what makes it mountable, and
      // `secret` is a dev shortcut that stops being one here.
      if (process.env.NODE_ENV === 'production' && !authorize) {
        console.warn(
          '[Caravan] NODE_ENV=production and no `admin.authorize` configured — ' +
          'admin routes NOT mounted. Pass admin: { authorize: async (ctx) => boolean } to enable ' +
          'them in production; `admin: { secret }` is a development shortcut and is refused here.'
        )
        return
      }

      // A `secret` that was stated and is empty is an unset variable
      // (`secret: process.env.CARAVAN_SECRET`), and the app asked for a guard:
      // reading it as "no secret" would serve every route open. Only leaving
      // the key out means open.
      if (!authorize && 'secret' in adminCfg && !secret) {
        console.warn(
          '[Caravan] `admin.secret` is set to an empty value — admin routes NOT mounted. ' +
          'Is the environment variable it reads defined? Use `admin: true` to mount them open in development.'
        )
        return
      }

      // These are raw app.get/app.post routes, so ctx is Junction's
      // TransportContext: headers live on ctx.headers (lowercased by the
      // transport), NOT nested under ctx.route — route is path captures only.
      //
      // Throwing an error that CARRIES its status. Junction's error boundary
      // reads a numeric `status` or `statusCode` off any thrown value, so this
      // maps to a real 401 without Caravan importing anything from Junction.
      // It must be `status`: a numeric `code` is not read as one and surfaces
      // as a 500.
      const deny = (status: number, message: string): never => {
        throw Object.assign(new Error(message), { status })
      }

      // A byte-by-byte `!==` leaks the shared secret one character at a time to
      // anyone who can time the answer. Compared over equal-length buffers,
      // since timingSafeEqual throws on a length mismatch — which is itself the
      // cheap half of the answer and is given away first.
      const secretMatches = (given: string | undefined): boolean => {
        if (!secret || typeof given !== 'string') return false
        const a = Buffer.from(given)
        const b = Buffer.from(secret)
        if (a.length !== b.length) return false
        return timingSafeEqual(a, b)
      }

      const guard = async (ctx: Record<string, unknown>): Promise<void> => {
        const headers = (ctx.headers ?? {}) as Record<string, string>
        // An authorizer is the app's own answer — its session, its gate — and
        // it is asked first and alone where it exists.
        if (authorize) {
          let ok = false
          try { ok = await authorize(ctx) } catch { ok = false }
          if (!ok) deny(401, 'Unauthorized')
          return
        }
        if (!secret) return
        if (!secretMatches(headers['x-caravan-secret'])) deny(401, 'Unauthorized')
      }

      // The transport parses a query string: `?queue=7` arrives as the number 7,
      // and a repeated or bracketed key as an array or an object, which SQLite
      // cannot bind. Refused by name, or the caller's mistake is a 500.
      const one = (q: Record<string, unknown> | undefined, name: string): string | undefined => {
        const v = q?.[name]
        if (v !== null && typeof v === 'object') deny(400, `${name} takes one value — send the key once`)
        return v == null ? undefined : String(v)
      }

      // A count is decimal digits, as Junction's own `$limit` is (`FJS-D871`).
      // `NaN` is a datatype mismatch to SQLite, and it reads `LIMIT -1` as no
      // limit at all (`FJS-683`). Zero is a count; only a blank is the default.
      const count = (q: Record<string, unknown> | undefined, name: string, fallback: number): number => {
        const v = one(q, name)
        if (!v) return fallback
        if (!/^\d+$/.test(v) || !Number.isSafeInteger(Number(v)))
          deny(400, `${name} must be a whole number, 0 or more (got ${v})`)
        return Number(v)
      }

      const appRouter = app as unknown as {
        get(path: string, fn: (ctx: unknown) => unknown): void
        post(path: string, fn: (ctx: unknown) => unknown): void
      }

      // Junction's router uses brace syntax for path params ({id}); an
      // Express-style ':id' parses as a literal static segment and never
      // matches, which 404s every by-id route.
      appRouter.get(basePath, async (ctx: unknown) => {
        const c = ctx as Record<string, unknown>
        await guard(c)
        const q = c.query as Record<string, unknown> | undefined
        // A payload is whatever a caller passed — a reset token, an address, a
        // provider key — and this list is the one place the whole table is
        // handed over at once. Redacted unless asked for by name.
        // The transport parses a query string, so `?data=1` arrives as the
        // number 1 rather than the string.
        const withData = String(q?.data ?? '') === '1'
        return Response.json(redactList(caravan.list({
          queue:  one(q, 'queue'),
          status: one(q, 'status') as JobStatus | undefined,
          limit:  count(q, 'limit', 50),
          offset: count(q, 'offset', 0),
        }), withData))
      })

      appRouter.get(`${basePath}/schedules`, async (ctx: unknown) => {
        const c = ctx as Record<string, unknown>
        await guard(c)
        return Response.json(caravan.nextRuns())
      })

      // ── operator verbs ──────────────────────────────────────────────────────
      //
      // Registered ahead of `{id}`, or `queues` is read as a job id.
      //
      // A read is the admin surface's ordinary tier. A pause, a resume and a
      // drain are not (`FJS-D198`): they stop work every tenant is waiting on,
      // so on top of the app's own `authorize` the caller must STAND at
      // ADMINISTRATOR, graded by the one function every realm grades a session
      // with. A caller with no session is refused even in development — a secret
      // is a password for the admin surface and not a standing.

      const operator = async (c: Record<string, unknown>): Promise<void> => {
        await guard(c)
        const user = (c.user ?? host?.principal?.() ?? null) as Parameters<typeof gradeStanding>[0]
        if (!user) deny(401, 'An operator verb needs a signed-in caller')
        // The app's own mapping where its client can grade (`FJS-D308`); the
        // shipped grader only where nothing can, so a membership-row standing
        // is not read as USER by a column it does not live in.
        // Asked through `principalFor`, the seam a raw route has (`FJS-D1856`):
        // a claim `createApp({ principal })` resolves is on neither `c.user` nor
        // `principal()`, so grading either read an administrator by claim as
        // USER, and one a claim holds back as ADMINISTRATOR.
        let asked: number | null = null
        if (host?.principalFor) {
          const { db, user: claimed } = await host.principalFor(c)
          const fn = db && typeof db === 'object' && '$levelOf' in db
            ? (db as Record<string, unknown>).$levelOf : null
          if (typeof fn === 'function')
            asked = (fn as (...a: unknown[]) => number | null).call(db, undefined, claimed ?? user)
        }
        const level = asked ?? gradeStanding(user)
        if (!levelPasses(LEVELS.ADMINISTRATOR, level))
          deny(403, `An operator verb needs ${levelName(LEVELS.ADMINISTRATOR)} — this caller stands at ${levelName(level)}`)
      }

      const named = (c: Record<string, unknown>): QueueHandle =>
        caravan.queue((c.route as Record<string, string>)?.name)

      // The body as the value the caller sent, or null for none. Reading it is
      // the transport's, by content-type, so one it was not told is JSON is
      // refused: `curl -d '{"days":0}'` names a form, which parses to `{}`, and a
      // verb that ran without the body it was sent answers 200 about work nobody
      // asked for. With no content-type at all the transport reads nothing, and
      // only the length says a body was sent.
      const sentBody = (c: Record<string, unknown>): unknown => {
        const headers = (c.headers ?? {}) as Record<string, string>
        const type    = String(headers['content-type'] ?? '').toLowerCase()
        if (/^(application|text)\/json\s*(;|$)/.test(type)) return c.body ?? null

        const sent = Number(headers['content-length']) > 0 || 'transfer-encoding' in headers
        if (sent) deny(415, `The request body must be JSON, and it was sent ${type ? `as '${type}'` : 'with no content-type'} — add the header content-type: application/json`)
        return null
      }

      const bodyOf = (c: Record<string, unknown>): Record<string, unknown> => {
        const body = sentBody(c)
        return (body && typeof body === 'object') ? body as Record<string, unknown> : {}
      }

      appRouter.get(`${basePath}/queues`, async (ctx: unknown) => {
        const c = ctx as Record<string, unknown>
        await guard(c)
        return Response.json(knownQueues().map(n => caravan.queue(n).state({ events: 0 })))
      })

      appRouter.get(`${basePath}/queues/{name}`, async (ctx: unknown) => {
        const c = ctx as Record<string, unknown>
        await guard(c)
        return Response.json(named(c).state())
      })

      appRouter.post(`${basePath}/queues/{name}/pause`, async (ctx: unknown) => {
        const c = ctx as Record<string, unknown>
        await operator(c)
        const reason = bodyOf(c).reason
        return Response.json(named(c).pause(typeof reason === 'string' ? { reason } : {}))
      })

      appRouter.post(`${basePath}/queues/{name}/resume`, async (ctx: unknown) => {
        const c = ctx as Record<string, unknown>
        await operator(c)
        return Response.json(named(c).resume())
      })

      appRouter.post(`${basePath}/queues/{name}/purge`, async (ctx: unknown) => {
        const c = ctx as Record<string, unknown>
        await operator(c)
        const reason = bodyOf(c).reason
        return Response.json(named(c).purge(typeof reason === 'string' ? { reason } : {}))
      })

      // Bounded, because a request that blocks longer than the proxy in front
      // of it is cut off and the operator loses the answer while the drain goes
      // on without them. A longer wait is `state()` polled, which is what a
      // console does anyway.
      appRouter.post(`${basePath}/queues/{name}/drain`, async (ctx: unknown) => {
        const c = ctx as Record<string, unknown>
        await operator(c)
        const b       = bodyOf(c)
        const timeout = Math.min(typeof b.timeout === 'number' ? b.timeout : drainTimeout, 60_000)
        const reason  = typeof b.reason === 'string' ? b.reason : undefined
        // The runtime's own timer is shorter than that bound: Bun resets a
        // request that sent no body after about ten seconds, which loses the
        // answer the same way a proxy does. Raised for THIS request, with the
        // five seconds of headroom junction's `requestTimeout` keeps. The
        // server is junction's private field, so an app without one is left as
        // it was.
        const server = (app as { http?: { _server?: { timeout?: (req: unknown, seconds: number) => void } | null } }).http?._server
        const req    = (c.$raw as { $req?: unknown } | undefined)?.$req
        if (req) server?.timeout?.(req, Math.ceil(Math.max(timeout, 0) / 1000) + 5)
        return Response.json(await named(c).drain({ timeout, ...(reason ? { reason } : {}) }))
      })

      appRouter.get(`${basePath}/{id}`, async (ctx: unknown) => {
        const c = ctx as Record<string, unknown>
        await guard(c)
        const id  = (c.route as Record<string, string>)?.id
        const job = caravan.find(id)
        if (!job) deny(404, `Job '${id}' not found`)
        const withData = String((c.query as Record<string, unknown> | undefined)?.data ?? '') === '1'
        return Response.json(redactList([job as JobRecord], withData)[0])
      })

      // Run a registered job NOW, by name.
      //
      // The admin surface could retry a job and cancel a job but not START
      // one, so the only way to exercise a nightly sweep was to wait until
      // 03:00 — which means a cron handler's behavior is untestable and, in
      // an incident, unrunnable. "Run the sweep now" is the ops verb this was
      // missing.
      //
      // POSTed to a NAME, not an id: an id is a job that already exists.
      // The body, if any, becomes the job's data — the same shape dispatch()
      // takes — so a scheduled handler that reads a parameter can be given a
      // different one by hand. Refuses an unregistered name rather than
      // queueing a job no worker will ever pick up.
      appRouter.post(`${basePath}/run/{name}`, async (ctx: unknown) => {
        const c = ctx as Record<string, unknown>
        await guard(c)
        const name = (c.route as Record<string, string>)?.name
        if (!handlers.has(name))
          deny(404, `No handler registered for '${name}'`)

        // TransportContext.body is already parsed by the transport — there is
        // no request to read here, and awaiting one would hang.
        const data = sentBody(c) ?? {}

        const id = await caravan.dispatch(name, data)
        return Response.json({ ok: true, id })
      })

      // Registered after `run/{name}`, or `run` is read as a job id and a job
      // named `retry` or `cancel` can never be run.
      appRouter.post(`${basePath}/{id}/retry`, async (ctx: unknown) => {
        const c = ctx as Record<string, unknown>
        await guard(c)
        const id = (c.route as Record<string, string>)?.id
        const ok = await caravan.retry(id)
        return Response.json({ ok })
      })

      appRouter.post(`${basePath}/{id}/cancel`, async (ctx: unknown) => {
        const c = ctx as Record<string, unknown>
        await guard(c)
        const id = (c.route as Record<string, string>)?.id
        const ok = await caravan.cancel(id)
        return Response.json({ ok })
      })
  }

  // ─── registerHandler ───────────────────────────────────────────────────────
  //
  // The one place a handler enters the registry. `handle()` and `schedule()`
  // both arrive here and differ in one bit: `declared` says whether the
  // registration is something the app's SOURCE states, or something a database
  // row asked for at boot. `registrations()` reports only the first, which is
  // what keeps `junction jobs` a fact about the code.

  function registerHandler(
    nameOrJob:   string | JobDefinition<never>,
    handler:     JobHandler<never> | undefined,
    handlerOpts: HandlerOptions,
    declared:    boolean
  ): void {
    // A definition already states everything a registration needs, so the
    // two forms differ only in where the values are read from.
    const def  = typeof nameOrJob === 'string' ? null : nameOrJob
    const name = typeof nameOrJob === 'string' ? nameOrJob : nameOrJob.name
    const fn   = (def ? def.handler : handler) as JobHandler | undefined
    const o    = def
      ? {
          queue:       def.queue,
          maxAttempts: def.maxAttempts,
          retryDelay:  def.retryDelay,
          onMissingActor: def.onMissingActor,
          timeout:     def.timeout,
          cron:        def.cron,
          timeZone:    def.timeZone,
          schedules:   def.schedules,
        }
      : handlerOpts

    if (typeof fn !== 'function')
      throw new Error(`[Caravan] handle('${name}') was given no handler function`)
    // Stated, not truthy: an empty expression is a clock that was asked for and
    // cannot be read, and reading it as none leaves a job that never fires.
    const clocked = o.cron != null
    if (clocked && o.schedules)
      throw new Error(`[Caravan] job "${name}" states both cron and schedules — one clock, or one per row, not both`)
    // Refused before anything below is written. A caller that catches this keeps
    // the registration it had, rather than this handler under the old clock.
    if (clocked) cron.check({ name, cron: o.cron!, timeZone: o.timeZone })

    const queue       = o.queue       ?? 'default'
    refuseEveryQueue(queue)   // before anything is registered, not in ensureQueue below
    const maxAttempts = o.maxAttempts ?? 3
    const retryDelay  = o.retryDelay  ?? []
    // Refused rather than coerced, like busyTimeout: '5s' becomes a run_at that
    // is not a number, and the failed attempt it was for cannot be recorded.
    if (!Array.isArray(retryDelay) || !retryDelay.every(isDelay))
      throw new Error(`[Caravan] job "${name}": retryDelay must be a list of milliseconds, got ${JSON.stringify(retryDelay)}`)
    const ownTimeout  = o.timeout

    const early = unresolved.get(name)
    if (early) {
      const { stmts } = rt()
      const retry_delay = JSON.stringify(retryDelay)
      for (const id of early.ids) stmts.rehome.run({ id, queue, max_attempts: maxAttempts, retry_delay })
      // Forgotten once moved: a locked database throws out of the loop, and the
      // handle() that is tried again still has to find them.
      unresolved.delete(name)
    }

    handlers.set(name, {
      name,
      handler:  fn,
      queue,
      maxAttempts,
      retryDelay,
      onMissingActor: o.onMissingActor ?? 'fail',
      // The queue's default applies to a handler that declares none, and is
      // resolved HERE rather than in the worker so `registrations()` reports
      // the bound that will actually be enforced. A snapshot showing `—` for
      // a job the queue does bound would be a true statement about the
      // handler and a false one about the app. A getter, because a handler
      // registered before boot() is here before junction.config.js has filled
      // `queueConf`, and a value read now would miss the file's `timeout`.
      get timeout() { return ownTimeout ?? queueConf[queue]?.timeout },
      cron:     o.cron,
      timeZone: o.timeZone,
      schedules: o.schedules,
      declared,
    })

    // A re-registration drops the rows the old one bound, since its spec may
    // name another model; a start() that already happened binds the new one now.
    unbindRows(name)
    if (o.schedules) {
      rowBound.set(name, { spec: o.schedules, queue, bound: new Map(), chain: Promise.resolve() })
      if (started) for (const tenant of scheduleDatabases()) void rebind(name, tenant)
    }

    // WHEN it runs is declared beside WHAT it does. The schedule is
    // registered here rather than in schedule() because handle() is the only
    // call autoload makes — a job file that could not reach this could
    // declare everything about itself except when it runs.
    if (clocked) {
      cron.add({
        name,
        cron:     o.cron!,
        timeZone: o.timeZone,
        // `actor: null` stated rather than inferred: a cron fire is the app's
        // own work by definition, and nothing about a timer should depend on
        // whether some unrelated request happened to be in scope when it fired.
        //
        // The id NAMES the fire — this job, this minute — rather than being a
        // fresh uuid, which is what makes a second instance's fire a no-op
        // instead of a second row. The scheduler is in-process and there is
        // no leader, so every instance fires and the primary key is what
        // settles it; a lease-held leader would instead miss fires whenever
        // the lease was between owners. Two clocks agreeing to within a
        // minute is the assumption, and it is the same one cron already
        // makes about firing at the right time at all.
        //
        // Built through `occurrenceKey` because a job name is caller-supplied
        // and this id becomes the jobs table's primary key: interpolated raw,
        // a job called `report:daily` fired at minute 5 and a job called
        // `report` fired at `daily:5` are one key, and one of the two fires
        // silently never runs. Byte-identical for a name without a `:`.
        //
        // A refused dispatch is left to reject: the scheduler reports it, and
        // tries a fixed-time fire again.
        fn: (fireMinute: number) =>
          caravan.dispatch(name, {}, { queue, actor: null, id: occurrenceKey('cron', name, ...fireParts({ cron: o.cron!, timeZone: o.timeZone }, fireMinute)) }),
      })
    } else {
      // Registering a name again replaces its schedule, and one that states no
      // `cron` replaces it with none: the old clock would go on firing onto the
      // old queue, or beside the per-row schedules with a payload naming no row.
      cron.remove(name)
    }

    ensureQueue(queue)
  }

  // ─── schedules bound from rows ─────────────────────────────────────────────
  //
  // `FJS-D1285`: a recurring wall-clock rule stored on a row binds one schedule
  // per row, and the walk in CronScheduler is what makes each occurrence fire
  // once across a daylight gap or overlap — the row id joins the minute in the
  // fire's id so two rows on one rule are two fires. The rows are read as the
  // app itself (`runAs(null)`), so the model's read policy must admit it.
  //
  // Under `createApp({ tenants })` there is no one client: each tenant's rows
  // are read in that tenant, its client tapped as it opens (`onTenantClient`),
  // and its fires carry the tenant in their dispatch and their id, so two
  // tenants' row 1 on one rule are two fires.

  // A tenant id holds no `:` (Litestone's SAFE_ID), so the name stays one per row.
  const rowScheduleName = (job: string, tenant: string | null, id: string): string =>
    tenant === null ? `${job}[${id}]` : `${job}[${tenant}:${id}]`

  /** The registry's tenants under `createApp({ tenants })`, else the app's one client. */
  function scheduleDatabases(): Array<string | null> {
    const registry = host?.tenants as { list?: () => string[] } | null | undefined
    if (!registry) return [null]
    // A registry that cannot list binds each tenant as its client first opens.
    return typeof registry.list === 'function' ? registry.list() : []
  }

  function unbindRows(job: string): void {
    const entry = rowBound.get(job)
    if (!entry) return
    for (const [tenant, rows] of entry.bound)
      for (const id of rows.keys()) cron.remove(rowScheduleName(job, tenant, id))
    rowBound.delete(job)
  }

  /**
   * Whether the registry has since deleted this tenant. Asked when a schedule
   * is about to fire rather than tapped, since a delete announces nothing and
   * may be another process's. `exists` is one key read and says no to every
   * in-memory tenant, so its no is checked against the list; a registry that
   * cannot answer has not said the tenant is gone.
   */
  function tenantGone(tenant: string | null): boolean {
    const registry = host?.tenants as { exists?: (id: string) => boolean; list?: () => string[] } | null | undefined
    if (tenant === null || typeof registry?.list !== 'function') return false
    try { return !registry.exists?.(tenant) && !registry.list().includes(tenant) }
    catch { return false }
  }

  /** Drop every job's schedules in one tenant; one created again under the id binds as a new one. */
  function unbindTenant(tenant: string | null): void {
    for (const [job, entry] of rowBound) {
      for (const id of entry.bound.get(tenant)?.keys() ?? []) cron.remove(rowScheduleName(job, tenant, id))
      entry.bound.delete(tenant)
    }
  }

  /**
   * Read a job's rows in one database, behind any read still in flight for it.
   * Two at once diff against one `prior`, and a row only the older one saw
   * stays scheduled with nothing left holding its name. An entry replaced
   * meanwhile, by a re-registration or a stop(), has nothing left to bind.
   */
  function queueBind(job: string, tenant: string | null): Promise<void> {
    const entry = rowBound.get(job)
    if (!entry) return Promise.resolve()
    const bind = entry.chain.then(() => rowBound.get(job) === entry ? bindRows(job, tenant) : undefined)
    entry.chain = bind.catch(() => {})
    return bind
  }

  /** Re-read a job's rows in one database, queued behind any read still in flight for it. */
  function rebind(job: string, tenant: string | null): Promise<void> {
    const model = rowBound.get(job)?.spec.model
    return queueBind(job, tenant).catch((err: unknown) => {
      if ((err as { name?: string })?.name !== 'ClientClosedError')
        console.warn(`[Caravan] job "${job}": rebinding its ${model} rows${tenant === null ? '' : ` in tenant "${tenant}"`} failed:`, err)
    })
  }

  async function bindRows(job: string, tenant: string | null): Promise<void> {
    const entry = rowBound.get(job)
    if (!entry) return
    const { spec, queue } = entry
    // Marked read before the read: opening a tenant's client inside it calls
    // the onTenantClient observer, which binds only a tenant not yet read.
    const prior = entry.bound.get(tenant) ?? new Map<string, RowRule>()
    entry.bound.set(tenant, prior)
    const rows = await readScheduleRows(job, spec, tenant)
    if (rowBound.get(job) !== entry) return

    const next = new Map<string, RowRule & { id: unknown }>()
    for (const r of rows) if (r.cron) next.set(String(r.id), r as RowRule & { id: unknown })

    for (const id of prior.keys())
      if (!next.has(id)) cron.remove(rowScheduleName(job, tenant, id))

    const bound = new Map<string, RowRule>()
    for (const [key, r] of next) {
      const was = prior.get(key)
      // An unchanged rule keeps its schedule: add() drops the walk's mark, and
      // a mark dropped inside an autumn repeat walks the doubled hour again.
      if (!r.zoneUnread && was && was.cron === r.cron && was.timeZone === r.timeZone && was.tenant === r.tenant) { bound.set(key, was); continue }
      const fireId = (fireMinute: number) => tenant === null
        ? occurrenceKey('cron', job, key, ...fireParts(r, fireMinute))
        : occurrenceKey('cron', job, tenant, key, ...fireParts(r, fireMinute))
      try {
        // Not the server's clock: that is the answer for a row with no zone.
        if (r.zoneUnread) throw new Error(`the app's own principal may not read its zone, '${spec.timeZone}'`)
        cron.add({
          name:     rowScheduleName(job, tenant, key),
          cron:     r.cron,
          timeZone: r.timeZone,
          fn: (fireMinute: number) => {
            // A tenant's rows end with it, and no write says so. Unbound after
            // the tick, which is walking the list this removes from.
            if (tenantGone(tenant)) { queueMicrotask(() => unbindTenant(tenant)); return }
            return caravan.dispatch(job, { id: r.id }, { queue, actor: null, tenant: r.tenant !== undefined ? r.tenant : tenant, id: fireId(fireMinute) })
          },
        })
        bound.set(key, { cron: r.cron, timeZone: r.timeZone, tenant: r.tenant })
      } catch (err) {
        // A rule stored before `@cron` guarded the column, or written in raw
        // SQL, or a zone the app may not read, refuses one row's schedule and
        // leaves every other row bound.
        if (was) cron.remove(rowScheduleName(job, tenant, key))
        console.warn(`[Caravan] job "${job}": ${spec.model} ${key} is not bound — ${(err as Error).message}`)
      }
    }
    entry.bound.set(tenant, bound)
  }

  async function readScheduleRows(
    job: string, spec: RowSchedules, tenant: string | null,
  ): Promise<ScheduleRow[]> {
    const app = host
    if (!app?.withDb)
      throw new Error(`[Caravan] job "${job}" binds its schedules from ${spec.model} rows, and this host has no Data client to read them through`)
    const read = (db: unknown) => readRowsFrom(job, spec, db, tenant)
    // Under strategy row no one principal holds every tenant's claim, so the
    // app's would read none of the rows: the sweep reads past policy, as the
    // commitment sweep does, and each fire then runs in its row's tenant.
    const root = app.db as { asSystem?: () => unknown } | null | undefined
    if (tenant === null && tenancyOf(root)?.strategy === 'row' && typeof root?.asSystem === 'function')
      return read(root.asSystem())
    if (!app.runAs) return app.withDb(read)
    return tenant === null
      ? app.runAs(null, () => app.withDb!(read))
      : app.runAs(null, { tenant }, () => app.withDb!(read))
  }

  /**
   * A tenant's client as the app first opens it: its writes rebind that
   * tenant's rows, and a tenant created after start is read now. Writes the
   * process makes before start rebind nothing — start reads every tenant — but
   * one to a tenant start() has already read rebinds, since start won't return to it.
   */
  function tapTenantSchedules(client: unknown, tenant: string): void {
    const db = client as ScheduleClient
    if (typeof db.$tapEvents !== 'function') return
    db.$tapEvents(e => {
      for (const [job, entry] of rowBound)
        if ((started || entry.bound.has(tenant)) && e?.model && scheduleReaches(db, entry.spec).includes(e.model)) void rebind(job, tenant)
    })
    if (!started) return
    for (const [job, entry] of rowBound)
      if (!entry.bound.has(tenant)) void rebind(job, tenant)
  }

  async function readRowsFrom(
    job: string, spec: RowSchedules, raw: unknown, tenant: string | null,
  ): Promise<ScheduleRow[]> {
    type Client = Record<string, { findMany?: (args: unknown) => Promise<Array<Record<string, unknown>>> } | undefined> & {
      $primaryKey?: (accessor: string) => string[]
      $tapEvents?:  (fn: (e: { model?: string }) => void) => () => void
      $schema?:     ScheduleClient['$schema']
    }
    const db = raw as Client
    // Invariant 2: `model Window` is `db.window`.
    const accessor = spec.model.charAt(0).toLowerCase() + spec.model.slice(1)
    // Litestone's client throws on an unknown table rather than answering undefined.
    let table: { findMany?: (args: unknown) => Promise<Array<Record<string, unknown>>> } | undefined
    try { table = db[accessor] } catch { table = undefined }
    if (typeof table?.findMany !== 'function')
      throw new Error(`[Caravan] job "${job}" binds its schedules from ${spec.model}, and the app's client has no model by that name`)
    const keys = typeof db.$primaryKey === 'function' ? db.$primaryKey(accessor) : ['id']
    if (keys.length !== 1)
      throw new Error(`[Caravan] job "${job}" binds its schedules from ${spec.model}, whose key is ${keys.join(' + ')} — a row schedule is named by one key column`)
    const key = keys[0]

    const [zoneHead, zoneField, ...deeper] = (spec.timeZone ?? '').split('.')
    if (deeper.length)
      throw new Error(`[Caravan] job "${job}": timeZone '${spec.timeZone}' is more than one relation away — a column of ${spec.model}, or relation.field`)
    const select: Record<string, unknown> = { [key]: true, [spec.cron]: true }
    if (zoneHead) select[zoneHead] = zoneField ? { ...PARENT_AS_NAMED, select: { [zoneField]: true } } : true
    // A parent the read policy refuses reads null, as no parent does; the
    // foreign key beside it is what tells the two apart.
    const zoneKeys = zoneField
      ? db.$schema?.models?.find(m => m.name === spec.model)?.fields.find(f => f.name === zoneHead)
        ?.attributes?.find(a => a.kind === 'relation')?.fields ?? []
      : []
    for (const fk of zoneKeys) select[fk] = true
    const tenantAt = rowTenantPath(db, accessor)
    if (tenantAt) selectAlong(select, tenantAt)

    if (tenant === null) tapScheduleWrites(db)
    const rows = await table.findMany({ select })
    return rows.map(r => {
      const holder = zoneField ? r[zoneHead] as Record<string, unknown> | null : r
      const zoneAt = zoneHead ? holder?.[zoneField ?? zoneHead] : undefined
      // A column withheld from the reader is absent; a null one is present.
      const zoneUnread = !!zoneHead && (holder
        ? !((zoneField ?? zoneHead) in holder)
        : zoneKeys.length > 0 && zoneKeys.every(fk => r[fk] !== null))
      return {
        id:       r[key],
        cron:     (r[spec.cron] as string | null) ?? null,
        timeZone: (zoneAt as string | null) ?? undefined,
        ...(zoneUnread ? { zoneUnread } : {}),
        ...(tenantAt ? { tenant: (readAlong(r, tenantAt) as string | null) ?? null } : {}),
      }
    })
  }

  /**
   * Under `tenancy { strategy row }` every tenant's rows share one file, so the
   * database names no tenant and a fire dispatched in it runs with no claim —
   * the tenancy deny then hides the very row it was bound from. The row's
   * tenant is the fire's, as a commitment's is (`FJS-2231`): its own column, or
   * for a model scoped through its parent the parent's, along the relations
   * Litestone's `$tenantPath` names — the ones its generated deny follows.
   */
  function rowTenantPath(raw: unknown, accessor: string): string[] | null {
    if (tenancyOf(raw)?.strategy !== 'row') return null
    const db = raw as { $tenantPath?: (accessor: string) => string[] | null }
    return typeof db.$tenantPath === 'function' ? db.$tenantPath(accessor) : null
  }

  /** Adds `a.b.c` to a findMany select, beside whatever the zone already selects through `a`. */
  function selectAlong(select: Record<string, unknown>, path: string[]): void {
    const [head, ...rest] = path
    if (!rest.length) { select[head] = true; return }
    const into = select[head] as { select?: Record<string, unknown> } | true | undefined
    const inner = typeof into === 'object' && into.select ? into.select : {}
    select[head] = { ...PARENT_AS_NAMED, select: inner }
    selectAlong(inner, rest)
  }

  function readAlong(row: Record<string, unknown>, path: string[]): unknown {
    let at: unknown = row
    for (const step of path) at = (at as Record<string, unknown> | null | undefined)?.[step]
    return at
  }

  // Litestone's tap sees every write the client makes — a seed's, an
  // `asSystem()` one's, a commitment's fire — which a service announcement
  // would not. A write to the model, or to the model a zone path reaches,
  // re-reads that job's rows.
  function tapScheduleWrites(read: ScheduleClient): void {
    // A scoped Litestone client throws on `$tapEvents` rather than lacking it.
    const db = (host?.db ?? read) as ScheduleClient
    if (untapRows || !db || typeof db !== 'object' || !('$tapEvents' in db) || typeof db.$tapEvents !== 'function') return
    untapRows = db.$tapEvents(e => {
      for (const [job, entry] of rowBound)
        if (e?.model && scheduleReaches(db, entry.spec).includes(e.model)) void rebind(job, null)
    })
  }

  /**
   * The models whose write can change a job's rows: its own, the one a zone
   * path reaches, and each parent its tenant is read through.
   */
  function scheduleReaches(db: ScheduleClient, spec: RowSchedules): string[] {
    const relatedTo = (model: string, rel: string) =>
      db.$schema?.models?.find(m => m.name === model)?.fields.find(f => f.name === rel)?.type?.name
    const out = new Set([spec.model])
    if (spec.timeZone?.includes('.')) {
      const through = relatedTo(spec.model, spec.timeZone.split('.')[0])
      if (through) out.add(through)
    }
    const accessor = spec.model.charAt(0).toLowerCase() + spec.model.slice(1)
    let at: string | undefined = spec.model
    for (const rel of (rowTenantPath(db, accessor) ?? []).slice(0, -1)) {
      at = at && relatedTo(at, rel)
      if (at) out.add(at)
    }
    return [...out]
  }

  // The whole of one dispatch, synchronously: nothing in it awaits, which is
  // what lets dispatchMany run N of them inside one transaction.
  const insertJob = (
    job:          JobRef,
    data:         unknown,
    dispatchOpts: DispatchOptions = {}
  ): string => {
    // A definition carries the one statement of its own name; a string is the
    // caller restating it. Both end up as the same row.
    const name  = typeof job === 'string' ? job : job.name
    // Refused by name. An empty key is a value that was looked up and not found,
    // and every dispatch that made the same mistake would share it: the second
    // one threw SQLite's own `UNIQUE constraint failed` out of the insert below.
    for (const key of ['id', 'unique'] as const)
      if (dispatchOpts[key] === '')
        throw new Error(`[Caravan] dispatch('${name}') — ${key} is an empty string. State a key, or leave it out.`)
    const id    = dispatchOpts.id ?? crypto.randomUUID()
    const delay = dispatchOpts.delay    ?? 0
    const prio  = dispatchOpts.priority ?? 0
    const now   = Date.now()

    const { stmts } = rt()

    // The registration's queue and retries, else the definition's own: a
    // dispatch made while the app is still being built precedes the autoload,
    // and a row on `default` for a handler on another queue is never claimed.
    const registered  = handlers.get(name)
      ?? (typeof job === 'string' ? undefined : job as Partial<JobDefinition>)
    const targetQueue = dispatchOpts.queue ?? registered?.queue ?? 'default'

    ensureQueue(targetQueue)

    // Deduplication — if a pending job with this unique key exists, return its id
    if (dispatchOpts.unique) {
      const existing = stmts.findByUniqueKey.get({ unique_key: dispatchOpts.unique })
      if (existing) return existing.id
    }

    // A STATED id is a claim of idempotency until the cleanup sweep deletes
    // the finished row — the id is the primary key, so the work is already
    // queued or already done. Checked
    // first because that is the cheap answer; the insert below is what
    // settles a race, since two processes can both read nothing here.
    if (dispatchOpts.id && stmts.getById.get({ id })) return id

    // WHO asked. Absent means "whoever is in scope", which is the ordinary
    // case and needs saying nowhere; an explicit `actor: null` means this is
    // the app's own work even though a request started it. Tested with `in`
    // rather than `??` for that reason — the same absent-is-not-null rule the
    // rest of the framework makes about a principal. A key holding `undefined`
    // is neither: an id the caller looked up and did not find, which read as
    // null would run a person's work as the app itself.
    if ('actor' in dispatchOpts && dispatchOpts.actor === undefined)
      throw new Error(`[Caravan] dispatch('${name}') — actor is undefined. Name the user, say null for the app's own work, or leave it out for whoever is in scope.`)
    const actorId = 'actor' in dispatchOpts
      ? dispatchOpts.actor as string | null
      : host?.principal?.()?.id ?? null

    // THROUGH WHOM. A bot acting for the person in scope goes on the row beside
    // them, or the work would run with the person's whole reach (`FJS-D2589`). A
    // stated actor who is somebody else is the app's own statement of who.
    const scoped     = host?.principal?.() ?? null
    const acting     = delegateOf(scoped)
    if ('delegate' in dispatchOpts && dispatchOpts.delegate === undefined)
      throw new Error(`[Caravan] dispatch('${name}') — delegate is undefined. Name the bot, or say null for the person alone.`)
    const delegateId = 'delegate' in dispatchOpts
      ? dispatchOpts.delegate as string | null
      : acting && actorId !== null && String(actorId) === String(scoped!.id) ? String(acting.id) : null
    if (delegateId !== null && actorId === null)
      throw new Error(`[Caravan] dispatch('${name}') — delegate '${delegateId}' acts for a person, and this job names none.`)

    // Where an operator was acting as that person, or the trail would put the
    // work down to the customer (`FJS-D2661`).
    if ('support' in dispatchOpts && dispatchOpts.support === undefined)
      throw new Error(`[Caravan] dispatch('${name}') — support is undefined. Pass the episode, or say null for the person alone.`)
    const support = 'support' in dispatchOpts
      ? dispatchOpts.support ?? null
      : actorId !== null && String(actorId) === String(scoped?.id) ? scoped?.support ?? null : null
    if (support !== null && actorId === null)
      throw new Error(`[Caravan] dispatch('${name}') — a support episode stands behind a person, and this job names none.`)

    // WHERE, on the same absent-is-not-null rule. A job queued inside a
    // request is for the tenant that asked for it and nothing has to be
    // said; `tenant: null` is work that belongs to no tenant, stated.
    if ('tenant' in dispatchOpts && dispatchOpts.tenant === undefined)
      throw new Error(`[Caravan] dispatch('${name}') — tenant is undefined. Name the tenant, say null for none, or leave it out for the one in scope.`)
    const tenantId = 'tenant' in dispatchOpts
      ? dispatchOpts.tenant as string | null
      : host?.tenant?.() ?? null

    // WHICH REQUEST, on the same absent-is-not-null rule as the two above. A
    // job queued inside a call belongs to it and nothing has to be said.
    const correlationId = 'correlationId' in dispatchOpts
      ? dispatchOpts.correlationId ?? null
      : host?.correlationId?.() ?? null

    const row = {
      id,
      queue:        targetQueue,
      name,
      // An absent payload is an empty one. `JSON.stringify(undefined)` is
      // undefined, which bound as NULL and surfaced as
      // `NOT NULL constraint failed: jobs.data` — a SQLite message naming
      // neither the job nor the caller. `null` is left alone: it is a value
      // somebody passed, and it round-trips.
      data:         encodePayload(name, data === undefined ? {} : data),
      status:       'pending',
      priority:     prio,
      max_attempts: registered?.maxAttempts ?? 3,
      retry_delay:  registered?.retryDelay
        ? JSON.stringify(registered.retryDelay)
        : null,
      unique_key:   dispatchOpts.unique ?? null,
      run_at:       now + delay,
      created_at:   now,
      actor_id:     actorId,
      delegate_id:  delegateId,
      support:      support === null ? null : JSON.stringify(support),
      tenant_id:    tenantId,
      correlation_id: correlationId,
    }

    // The primary key is the only thing that can decide a race between two
    // processes retrying the same stated id, so the collision is caught here
    // rather than prevented above. Without a stated id there is nothing to
    // collide with and the throw is a real failure.
    try {
      stmts.insert.run(row)
      if (!registered && !dispatchOpts.queue && !registryLoaded) {
        const early = unresolved.get(name) ?? { ids: [], pruneAt: 1_000 }
        early.ids.push(id)
        if (early.ids.length >= early.pruneAt) {
          early.ids     = early.ids.filter(e => stmts.getById.get({ id: e })?.status === 'pending')
          early.pruneAt = Math.max(1_000, early.ids.length * 2)
        }
        unresolved.set(name, early)
      }
    } catch (err) {
      if (dispatchOpts.id && isPrimaryKeyCollision(err)) return id
      // The index decided the race this dispatch lost. Ask it who won: the
      // caller asked for "do not queue this twice", and the answer to that is
      // the id of the job already doing the work, never a 500.
      if (dispatchOpts.unique && isUniqueKeyCollision(err)) {
        const winner = stmts.findByUniqueKey.get({ unique_key: dispatchOpts.unique })
        if (winner) return winner.id
        // Gone terminal between the collision and the read, which frees the
        // key — the partial index covers live jobs only. One more attempt;
        // a second collision is a live job again and answers above.
        try {
          stmts.insert.run(row)
          return id
        } catch (again) {
          if (isUniqueKeyCollision(again)) {
            const other = stmts.findByUniqueKey.get({ unique_key: dispatchOpts.unique })
            if (other) return other.id
          }
          throw again
        }
      }
      throw err
    }

    return id
  }

  const caravan: CaravanInstance = {

    name: 'caravan',
    configKeys: CARAVAN_CONFIG_KEYS,

    // ── dispatch ─────────────────────────────────────────────────────────────

    async dispatch(
      job:  JobRef,
      data: unknown,
      dispatchOpts: DispatchOptions = {}
    ): Promise<string> {
      return insertJob(job, data, dispatchOpts)
    },

    // One transaction for the lot: under synchronous = FULL every autocommitted
    // insert is its own fsync (1000 jobs took 3.5s against 0.2s under NORMAL),
    // and all-or-nothing is what a caller queueing a batch wants on a throw.
    async dispatchMany(
      job:  JobRef,
      data: unknown[],
      dispatchOpts: BulkDispatchOptions = {}
    ): Promise<string[]> {
      const { db } = rt()
      return db.transaction(() => data.map(d => insertJob(job, d, dispatchOpts)))()
    },

    // ── handle ───────────────────────────────────────────────────────────────

    handle(
      nameOrJob:   string | JobDefinition<never>,
      handler?:    JobHandler<never>,
      handlerOpts: HandlerOptions = {}
    ): void {
      registerHandler(nameOrJob, handler, handlerOpts, true)
    },

    // ── cancel ───────────────────────────────────────────────────────────────

    async cancel(id: string): Promise<boolean> {
      const { db, stmts } = rt()
      // One transaction, so a drain never reads the row cancelled and its
      // handler, which may run on, counted nowhere.
      const result = db.transaction(() => {
        stmts.orphan.run({ id })
        return stmts.cancel.run({ id, now: Date.now() })
      })()
      // Only a worker in THIS process can be told here. On another instance
      // the row is cancelled and its worker aborts the handler at its next
      // poll, when its row is no longer running under it (`FJS-2885`).
      if (result.changes > 0) pool.abort(id, new Error(`[Caravan] job ${id} was cancelled`))
      return result.changes > 0
    },

    // ── retry ────────────────────────────────────────────────────────────────

    async retry(id: string): Promise<boolean> {
      try {
        const result = rt().stmts.retryTerminal.run({ id, now: Date.now() })
        return result.changes > 0
      } catch (err) {
        // A terminal job keeps its `unique` key and stops holding it, so newer
        // work may be in flight under it. That job IS the retry: this one stays
        // as it was, and the answer is "not re-queued", never a raw constraint.
        if (isUniqueKeyCollision(err)) return false
        throw err
      }
    },

    // ── list ─────────────────────────────────────────────────────────────────

    list(listOpts: {
      queue?:  string
      status?: JobStatus
      limit?:  number
      offset?: number
    } = {}): JobRecord[] {
      return rt().stmts.listJobs.all({
        queue:  listOpts.queue  ?? null,
        status: listOpts.status ?? null,
        limit:  listOpts.limit  ?? 50,
        offset: listOpts.offset ?? 0,
      }) as JobRecord[]
    },

    // ── find ─────────────────────────────────────────────────────────────────

    find(id: string): JobRecord | null {
      return (rt().stmts.getById.get({ id }) as JobRecord | null) ?? null
    },

    // ── findByCorrelation ────────────────────────────────────────────────────

    findByCorrelation(correlationId: string): JobRecord[] {
      return rt().stmts.byCorrelation.all({ correlation_id: correlationId }) as JobRecord[]
    },

    // ── schedule (cron) ───────────────────────────────────────────────────────
    //
    // Sugar over handle(), so a recurring job registered here and one declared
    // in its own file are the same registration — there is no second place a
    // schedule can come from.

    schedule(
      name:      string,
      cronExpr:  string,
      handler:   JobHandler,
      schedOpts: { queue?: string; timeZone?: string } = {}
    ): void {
      // `declared: false` — this door is how a database ROW binds a clock, so
      // the set of these differs between two databases running one build.
      registerHandler(name, handler, {
        queue:    schedOpts.queue,
        timeZone: schedOpts.timeZone,
        cron:     cronExpr,
      }, false)
    },

    // ── unschedule ────────────────────────────────────────────────────────────
    //
    // Unbinds the clock and leaves the handler registered: a run already queued
    // under this name still has something to execute, and only the schedule
    // stopped being true.

    unschedule(name: string): boolean {
      return cron.remove(name)
    },

    // ── registrations ─────────────────────────────────────────────────────────
    //
    // Every registered handler's DECLARATION, name-sorted — what runs, on which
    // queue, on what schedule, with what retry budget. The handler function is
    // deliberately absent: this answers *what did this app say it would run*,
    // and a closure is not part of that answer.
    //
    // `nextRuns()` below is the other question and covers only the scheduled
    // ones, off a live clock. This one is a fact about the app, so it holds
    // still: two boots of the same code answer identically, which is what lets
    // it be committed and diffed. A schedule that stopped being registered is
    // otherwise invisible — every scheduled job in an app once stopped firing
    // at the first restart with every row still reading `scheduled`
    // (`FJS-327`), and nothing anywhere could have been asked.

    registrations(): ReturnType<CaravanInstance['registrations']> {
      return [...handlers.values()]
        .filter(h => h.declared)
        .map(h => ({
          name:        h.name,
          queue:       h.queue,
          cron:        h.cron     ?? null,
          timeZone:    h.timeZone ?? null,
          maxAttempts: h.maxAttempts,
          retryDelay:  [...h.retryDelay],
          timeout:     h.timeout ?? null,
        }))
        .sort((a, b) => a.name.localeCompare(b.name))
    },

    // ── nextRuns ──────────────────────────────────────────────────────────────

    nextRuns(): Array<{ name: string; cron: string; nextRun: Date | null }> {
      for (const entry of rowBound.values())
        for (const tenant of [...entry.bound.keys()]) if (tenantGone(tenant)) unbindTenant(tenant)
      return cron.nextRuns()
    },

    // ── stats ────────────────────────────────────────────────────────────────

    // Exact, and linear in the retention window: grouping 1M rows costs ~134ms.
    // Readiness deliberately does not come through here — it needs one number
    // and reads the query that answers it.
    stats(): CaravanStats {
      const { stmts } = rt()
      const rows = stmts.statsByQueue.all() as {
        queue: string; status: string; count: number
      }[]
      const oldest = stmts.oldestRunning.all() as {
        queue: string; started_at: number
      }[]
      const stranded = stmts.pendingByName.all()
        .filter(r => handlers.get(r.name)?.queue !== r.queue)
      return aggregateStats(rows, Object.keys(queueConf), oldest, Date.now(), stmts.allPauses.all(), stranded)
    },

    // ── queue ────────────────────────────────────────────────────────────────

    queue(name: string): QueueHandle {
      return queueHandle(name)
    },

    ...operatorVerbs(EVERY_QUEUE),

    // ── start ────────────────────────────────────────────────────────────────

    async start(): Promise<void> {
      if (started) return

      // Refused rather than run on, as openDb refuses its own two, and here
      // because a config file can state them after caravan() returned. A lease
      // that is no number makes the sweep's cutoff NULL, which reclaims every
      // running row, live ones included; a concurrency that is no number claims
      // nothing, for ever, on a queue stats() calls healthy.
      if (!(leaseMs >= 0))
        throw new Error(`[Caravan] lease must be a number of milliseconds (0 or more), got ${leaseMs}`)
      for (const [name, config] of Object.entries(queueConf))
        if (!((config.concurrency ?? 2) >= 0))
          throw new Error(`[Caravan] queue '${name}': concurrency must be a number (0 or more), got ${config.concurrency}`)

      const { db, stmts } = rt()

      // Job files FIRST. A job file names its own queue and may declare its
      // own cron, and both have to be known before the workers are built and
      // the scheduler starts.
      await loadJobFiles()
      registryLoaded = true
      unresolved.clear()

      // Before the clock starts, so the first tick sees every row's schedule,
      // and awaited, so a model the client lacks refuses the start by name.
      // Before the heartbeat and every timer too: a start refused here has left
      // nothing running, and the instance has not said it is alive. Before the
      // workers are built as well: a queue first named during the reads gets its
      // worker below, and nothing from there to `started` awaits.
      for (const job of rowBound.keys())
        for (const tenant of scheduleDatabases()) await queueBind(job, tenant)

      // Say this instance is alive BEFORE anything sweeps, so a second instance
      // starting at the same moment cannot read this one as dead.
      stmts.heartbeat.run({ id: ownerId, now: Date.now() })

      // Recover jobs abandoned by a crashed instance — and ONLY those. This
      // used to set every 'running' row back to 'pending', which is correct for
      // one process and catastrophic for two: starting a second instance while
      // the first was executing a job released that row and the second claimed
      // it, running the handler twice, concurrently, with the atomic claim
      // saying nothing because the second claim was legitimate (FJS-294).
      onTimer('owner sweep', sweepOwners)()

      // Heartbeat, recovery and owner pruning are one timer: the sweep is only
      // meaningful relative to a lease this instance is also renewing.
      ownerTimer = setInterval(onTimer('owner sweep', sweepOwners), heartbeatMs)
      if (ownerTimer.unref) ownerTimer.unref()

      // Cleanup sweep — remove old terminal jobs (done/dead/cancelled) on
      // start and every hour
      if (cleanupAfter > 0) {
        // One BATCH per pass, yielding to the event loop between them.
        //
        // The statement deletes up to CLEANUP_BATCH rows; the loop repeats
        // until a pass changes nothing. Both halves are load-bearing. Deleting
        // every expired row in one statement held the write lock for 11.5s over
        // 1M rows, and every dispatch and claim in every process waits on it —
        // but batching without the yield only slices the LOCK, since a
        // synchronous loop still holds this process for the whole sweep.
        const sweep = async (): Promise<void> => {
          // The hourly timer must not start a second sweep over a running one:
          // two loops delete each other's batches, so neither sees an empty
          // pass while the other is still finding rows.
          if (sweeping) return
          sweeping = true
          try {
            let removed = 0
            for (;;) {
              // Re-checked after every yield: stop() may have run since. Read
              // from `runtime` too, since a start() after it opened another.
              if (!runtime) return
              const { changes } = runtime.stmts.cleanup.run({ before: Date.now() - cleanupAfter })
              removed += changes
              if (changes === 0) break
              await new Promise(resolve => setTimeout(resolve, 0))
            }
            if (removed > 0) reclaimFreePages(rt().db)
          } catch (err) {
            console.warn('[Caravan] cleanup sweep failed and was skipped:', (err as Error)?.message ?? err)
          } finally {
            sweeping = false
          }
        }
        void sweep()
        sweepTimer = setInterval(() => void sweep(), 60 * 60 * 1_000)
        if (sweepTimer.unref) sweepTimer.unref()
      }

      // One worker per queue anything has named: opts, the config file, a job
      // file, an earlier dispatch.
      for (const [name, config] of Object.entries(queueConf)) {
        if (pool.has(name)) continue
        const worker = new QueueWorker(name, config, db, stmts, handlers, pollInterval, ownerId, telemetry, drainTimeout)
        worker._app = host
        pool.add(worker)
      }

      started = true
      pool.start()
      cron.start()
    },

    // ── stop ─────────────────────────────────────────────────────────────────

    async stop(): Promise<void> {
      cron.stop()
      untapRows?.()
      untapRows = null
      // A start() after this binds every row afresh, from a re-read. The entry
      // is replaced, not emptied: a read still in flight holds the old one, and
      // landing in this one it would mark as bound the rows removed here.
      for (const [job, entry] of rowBound) {
        for (const [tenant, rows] of entry.bound)
          for (const id of rows.keys()) cron.remove(rowScheduleName(job, tenant, id))
        rowBound.set(job, { ...entry, bound: new Map(), chain: Promise.resolve() })
      }
      if (sweepTimer) {
        clearInterval(sweepTimer)
        sweepTimer = null
      }
      stopping = true
      await pool.stop()
      // After the drain and not before it: a draining instance is still
      // executing its rows, and one that stops saying so has them reclaimed and
      // run a second time by another instance once the drain outlasts `lease`.
      if (ownerTimer) {
        clearInterval(ownerTimer)
        ownerTimer = null
      }
      stopping = false
      started  = false

      // Give this instance's rows back on the way out, so another instance
      // recovers them now rather than a lease from now. Only when nothing is in
      // flight: past its 30s deadline pool.stop() abandons a job whose handler
      // may still be running, and dropping the owner then would invite exactly
      // the double execution the owner exists to prevent — that row waits for
      // the lease, which is the one thing that can decide it.
      if (runtime && pool.totalInFlight === 0) {
        try { runtime.stmts.dropOwner.run({ id: ownerId }) } catch {}
      } else if (runtime) {
        // The lease decides only if it can expire. A start() after this would
        // renew it under the same id, for a row whose worker is gone, and no
        // instance could ever reclaim it.
        try { runtime.stmts.refundAbandoned.run({ owner: ownerId }) } catch {}
        ownerId = crypto.randomUUID()
      }

      // Closed BEFORE the handle goes: a handler abandoned past the drain
      // deadline is still running, and its completion write would otherwise
      // reject with `Database has closed` as an unhandled rejection.
      pool.markClosed()
      // Statements first: a close with one still live closes nothing.
      runtime?.stmts.finalize()
      runtime?.db.close()
      // The database the workers hold is now closed, so they cannot be reused;
      // a start() after this builds fresh ones against a freshly opened db.
      pool.clear()
      runtime    = null
      openedPath = null
    },

    // ── Junction plugin protocol ──────────────────────────────────────────────

    register(app: CaravanApp): void {
      // Expose caravan instance on app.jobs. own() refuses to overwrite an
      // existing owner — two plugins owning one name used to be last-write-wins,
      // and the loser just stopped working with no error anywhere.
      if (typeof app.own === 'function') app.own('jobs', caravan)
      else app.jobs = caravan

      // The app itself, held for the two things a job needs it for: reading who
      // is in scope at dispatch, and opening a scope to run the handler in.
      // Workers are normally built later, in start(), and read `host` then; the
      // backfill covers a queue that a dispatch before configure() built.
      host = app
      pool.each(worker => { worker._app = app })

      // Before the first request, since a tenant client already opened is not
      // replayed to an observer registered after it.
      if (typeof app.onTenantClient === 'function') app.onTenantClient(tapTenantSchedules)

      // Wire Junction telemetry — job lifecycle events flow to devtools feed
      if (app.telemetry) {
        telemetry = app.telemetry
        pool.each(worker => { worker._telemetry = telemetry })
      }

      // Wire into Junction's /metrics if available. Optional because Caravan
      // runs standalone against a host that is not a Junction app at all.
      if (typeof app.registerMetricsSource === 'function') {
        app.registerMetricsSource('jobs', () => caravan.stats())
      }

      // Readiness, for the failure the counts cannot show on their own: a queue
      // holding one stuck job reports `running: 1` for the life of the process,
      // which is what a queue doing steady work reports too (`FJS-295`). The
      // age of the oldest in-flight job is what separates them.
      //
      // Only work THIS instance is running, each job against its OWN `timeout`.
      // A handler that declared none (or 0) said it has no bound, and failing the
      // probe over it takes a healthy app out of a load balancer; so does a job
      // another process on the same jobs.db holds, which would take every
      // replica out at once over a fault only one of them has. A bounded attempt
      // normally leaves 'running' at its timeout, so twice that means its
      // outcome cannot be written.
      if (typeof app.registerReadiness === 'function') {
        app.registerReadiness('jobs', () => {
          const now = Date.now()
          // One indexed read and not `stats()`: the full aggregate groups every
          // row in the retention window — 1009ms per probe over 1M rows, on the
          // endpoint an operator hits BECAUSE something is already wrong.
          for (const { name, started_at } of rt().stmts.oldestOwned.all({ owner: ownerId })) {
            const timeout = handlers.get(name)?.timeout ?? 0
            if (timeout > 0 && now - started_at >= timeout * 2) return false
          }
          return true
        })
      }

    },

    async boot(app: CaravanApp): Promise<void> {
      // The caravan section of junction.config.js is read HERE and not in
      // register(), because register() runs at `app.configure(...)` time and
      // junction does not load that file until `start()`. Every app configures
      // its queue at module scope, so the whole block was unreachable for all
      // of them — except an app that hand-loads the config itself and passes it
      // to createApp, which is what made this look like it worked (`FJS-416`).
      //
      // boot() is the first hook that runs after junction's `load-config`
      // phase, and it is still before `service-routes` and `listen`, so the
      // admin routes this mounts are registered in time to be served.
      applyJunctionConfig(app)
      mountAdminRoutes(app)
      if (app.root) jobsDir = app.root
      await loadJobFiles()
    },

    // Workers, cron, heartbeat and the cleanup sweep. Not in boot(): a
    // one-shot boot queues a job and exits, and a worker started there would
    // claim work the serving process was owed.
    async work(_app: CaravanApp): Promise<void> {
      await caravan.start()
    },

    async shutdown(_app: CaravanApp): Promise<void> {
      await caravan.stop()
    },
  }

  caravan.start = inTurn(caravan.start)
  caravan.stop  = inTurn(caravan.stop)

  return caravan
}

// ─── defineJob ────────────────────────────────────────────────────────────────
//
// Used in *.job.ts files for autoloading. The __caravanJob marker lets
// autoload.ts identify valid exports. A job in `jobs/` is named by its file:
// the loader stamps the name, so the declaration states none. `name:` is for a
// name no filename can hold (`deployment:run`), and autoload refuses one that
// disagrees with the file rather than registering one name while every dispatch
// says another.
//
// The result is also the dispatch handle. `dispatch(sendEmail, { to })` states
// the name nowhere and types the payload from this handler, where a bare string
// is stated again at every call site and carries `unknown` on both sides.
//
//   export default defineJob({ handler: sweep, cron: '0 3 * * *' })
//
// A job that declares `cron` needs nothing in app.ts: WHEN it runs is part of
// the declaration, next to WHAT it does.

export function defineJob<T = unknown>(
  spec: JobSpec<T> & { handler: JobHandler<T> & PayloadGuard<T> }
): JobDefinition<T> {
  let stamped: string | undefined

  const def = {
    __caravanJob: true as const,
    handler:     spec.handler,
    queue:       spec.queue       ?? 'default',
    maxAttempts: spec.maxAttempts ?? 3,
    retryDelay:  spec.retryDelay  ?? [],
    onMissingActor: spec.onMissingActor ?? 'fail',
    timeout:     spec.timeout,
    cron:        spec.cron,
    timeZone:    spec.timeZone,
    schedules:   spec.schedules,
  } as Omit<JobDefinition<T>, 'name'> as JobDefinition<T>

  // A getter, so a job that is neither stamped nor named fails where its name
  // is first read instead of registering under `undefined`.
  Object.defineProperty(def, 'name', {
    enumerable: true,
    get(): string {
      const n = spec.name ?? stamped
      if (!n) {
        throw new Error(
          '[Caravan] this job has no name. Put it in jobs/ as `<name>.job.ts` — ' +
          'the file names it — or state `name:` on the definition.'
        )
      }
      return n
    },
  })
  Object.defineProperty(def, JOB_STAMP, { value: (n: string) => { stamped ??= n } })

  return def
}

// ─── retentionJob ─────────────────────────────────────────────────────────────
//
// `retention 90d` on a database is swept once inside createClient, so an API
// that stays up for a month prunes on the day it booted and never again. This
// is the job that sweeps on the clock. It needs only something with `$retain()`,
// so caravan takes no dependency on litestone.
//
// `client` is a thunk because the module that holds the client opens the
// database when it is imported: the queue loads a job file at boot, and a test
// that builds the app over createTestEnv's client would otherwise open
// db/app.db through `import { sys } from '../core/db.ts'`.

/** One row of litestone's `$retain()`, the part this job reads. */
export type RetentionRow = { model: string; removed: number; error?: string }

/** Anything that can sweep its declared retention policies — litestone's `db.asSystem()`. */
export type RetentionClient = { $retain(): Promise<RetentionRow[]> }

export function retentionJob(
  spec: { cron: string; client: () => RetentionClient | Promise<RetentionClient> }
): JobDefinition {
  return defineJob({
    cron: spec.cron,
    handler: async () => {
      const swept   = await (await spec.client()).$retain()
      const removed = swept.reduce((n, r) => n + r.removed, 0)

      // A table it could not sweep is a declared policy quietly not applying,
      // which is the failure this job exists to stop being invisible.
      for (const row of swept.filter(r => r.error))
        console.error(`[retention] ${row.model}: ${row.error}`)

      if (removed)
        console.log(`[retention] removed ${removed} row(s) across ${swept.filter(r => r.removed).length} table(s)`)
    },
  })
}
