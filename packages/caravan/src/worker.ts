// src/worker.ts
// In-process polling worker. One polling loop per queue, each loop
// claiming and executing up to `concurrency` jobs concurrently.

import { AsyncLocalStorage } from 'node:async_hooks'
import { delegateOf } from '@frontierjs/toolbelt/gate'
import type { Database } from 'bun:sqlite'
import type { Statements } from './db.ts'
import type { JobContext, RegisteredHandler, QueueConfig, CaravanTelemetry, CaravanApp, SupportEpisode } from './types.ts'

const DEFAULT_RETRY_DELAY = [60_000, 300_000, 1_800_000] // 1m, 5m, 30m
const RETRY_JITTER = 0.25

// Jobs that failed together against one downed provider would otherwise all
// return at one instant. The declared delay is a floor -- a job waiting out a
// provider's rate-limit window must not come back early -- so jitter only adds.
export function retryDelayFor(declared: number[], attempt: number): number {
  const delays = declared.length > 0 ? declared : DEFAULT_RETRY_DELAY
  const base   = delays[Math.min(attempt - 1, delays.length - 1)]
  return base + Math.floor(Math.random() * base * RETRY_JITTER)
}

// `FJS-D655`: a fault's `retryAfterMs` is the earliest the provider will take
// the work again. Read flat like `retryable`, or from the `fault` object a
// classified error carries (`FJS-D201`). It comes from a provider's header, so
// a wait that ends past the last moment a Date can hold names no time, like NaN:
// the ladder stands. Kept, it parks the row for ever and `toISOString` throws on
// it inside `_execute`'s catch, which is an unhandled rejection.
const LAST_DATE_MS = 8.64e15

function retryAfterOf(err: unknown, now: number): number {
  const e = err as { retryAfterMs?: unknown, fault?: { retryAfterMs?: unknown } } | null
  const ms = e?.retryAfterMs ?? e?.fault?.retryAfterMs
  return typeof ms === 'number' && ms > 0 && now + ms <= LAST_DATE_MS ? ms : 0
}

/** A `retryDelay` step a run_at can be made from: past the last Date, the retry is an unhandled rejection. */
export function isDelay(ms: unknown): ms is number {
  return typeof ms === 'number' && Number.isFinite(ms) && Date.now() + ms * (1 + RETRY_JITTER) < LAST_DATE_MS
}

// What the row stores for a failure, always a string. A vendor's body assigned
// onto an Error makes `message` an object, which SQLite refuses to bind, and a
// thrown `Object.create(null)` has no text form, so String() throws from inside
// the catch: an unhandled rejection, over a row left 'running'.
function errorText(err: unknown): string {
  try { return String(err instanceof Error ? err.message : err) }
  catch { return 'the handler threw a value with no text form' }
}

// Both spellings again. The flat one is the thrower speaking of this request,
// so it wins, as in junction's `adopt`. An indeterminate fault may already have
// been applied, which is never retryable (`FJS-D655`).
function refusesRetry(err: unknown): boolean {
  const e = err as { retryable?: unknown, fault?: { retryable?: unknown, indeterminate?: unknown } } | null
  if (typeof e?.retryable === 'boolean') return !e.retryable
  return e?.fault?.retryable === false || e?.fault?.indeterminate === true
}

// Once per name per process. A queue shared by a process that has the handler
// and one that does not is the normal deployment, so the release is routine and
// a line per job would be the log.
const warnedNames = new Set<string>()

function warnNoHandler(name: string): void {
  if (warnedNames.has(name)) return
  warnedNames.add(name)
  console.warn(
    `[Caravan] no handler registered for job '${name}' in this process — the job was ` +
    `released back to 'pending' for a process that has one. No attempt was consumed.`
  )
}

// Taken at import, before any call exists. A timer keeps the async context it was
// made in, and a queue first named by a `handle()` inside a service call has its
// worker built there -- so every later job on it read that call's tenant.
const outsideAnyCall = AsyncLocalStorage.snapshot()

// ─── Single queue worker ──────────────────────────────────────────────────────

export class QueueWorker {
  readonly queue:       string
  private _concurrency: number
  private _interval:    number
  private _db:          Database
  private _stmts:       Statements
  private _handlers:    Map<string, RegisteredHandler>
  // WHICH instance this worker claims for. Every running row carries it, so
  // another instance's recovery can tell this worker's in-flight job from a
  // crashed process's abandoned one.
  private _owner:       string
  _telemetry:   CaravanTelemetry | null  // set by plugin register()
  _app:         CaravanApp | null = null // set by plugin register(), like _telemetry
  private _timer:       ReturnType<typeof setInterval> | null = null
  // In-flight attempts, by claimed record and not by job id: a cancelled or
  // reclaimed job can be claimed again here while its old handler still runs.
  private _running:     Set<object> = new Set()
  // One controller per in-flight attempt, behind `ctx.signal`. Per attempt and
  // not per job: a retry is a new attempt and must not open already aborted.
  // The entry is also WHICH attempt holds the job here -- a newer claim takes
  // it over, and an attempt that finds another's no longer writes the row.
  private _aborts:      Map<string, AbortController> = new Map()
  private _stopping:    boolean = false
  private _refilling:   boolean = false           // a `_refill` is already waiting for its turn
  // The reason stop() aborts with, kept so an attempt that ends on it can be
  // told from one that failed by itself.
  private _stopReason:  Error | null = null
  // The database this worker holds has been closed. Set before `db.close()`
  // rather than after: a handler abandoned past the drain deadline is still
  // running, and its completion write used to reject with `Database has closed`
  // as an UNHANDLED REJECTION, which takes the process down on the ordinary
  // SIGTERM path. There is nothing to write once the handle is gone — the row
  // waits for the lease, which is the only thing that can decide it.
  private _closed:      boolean = false
  private _drainTimeout: number
  constructor(
    queue:        string,
    config:       QueueConfig,
    db:           Database,
    stmts:        Statements,
    handlers:     Map<string, RegisteredHandler>,
    pollInterval: number,
    owner:        string,
    telemetry:    CaravanTelemetry | null = null,
    drainTimeout: number = 30_000,
  ) {
    this.queue        = queue
    this._concurrency = config.concurrency ?? 2
    this._interval    = pollInterval
    this._db          = db
    this._stmts       = stmts
    this._handlers    = handlers
    this._telemetry   = telemetry
    this._owner       = owner
    this._drainTimeout = drainTimeout
  }

  start(): void {
    if (this._timer) return
    this._stopping = false
    // Stagger queue start times slightly to reduce lock contention
    const jitter = Math.floor(Math.random() * 200)
    // Held in `_timer` too: a stagger nobody holds outlives a stop() inside it,
    // and then starts an interval that nothing can clear.
    this._timer = outsideAnyCall(() => setTimeout(() => {
      this._timer = setInterval(() => this._poll(), this._interval)
      if (this._timer.unref) this._timer.unref()
      // Run immediately without waiting for first interval
      this._poll()
    }, jitter))
  }

  async stop(): Promise<void> {
    this._stopping = true
    if (this._timer) {
      clearInterval(this._timer)
      this._timer = null
    }
    // Wait for in-flight jobs to finish.
    //
    // A hardcoded 30s is the whole shutdown budget of a deployment whose SIGTERM
    // grace is shorter: one unbounded stuck handler and every stop takes 30s and
    // is then killed mid-drain anyway (`FJS-295`). The bound is the app's to
    // state, and the default is unchanged.
    const deadline = Date.now() + this._drainTimeout
    while (this._running.size > 0 && Date.now() < deadline) {
      // The poll is off, and it is what hears a cancel made on another
      // instance (`FJS-2885`); unasked here, the drain waits out its whole
      // timeout on work somebody already called off.
      this._abortLost()
      await Bun.sleep(100)
    }
    // Past the deadline the handler is abandoned and the database is about to
    // close under it; the signal is the only way it learns that.
    this._stopReason = new Error('[Caravan] the worker stopped before this attempt finished')
    for (const id of [...this._aborts.keys()])
      this.abort(id, this._stopReason)
  }

  /**
   * Tell a running attempt on THIS worker that it is over. Returns whether one
   * was running here; the row's status is not touched, the caller owns that.
   */
  abort(id: string, reason: unknown): boolean {
    const controller = this._aborts.get(id)
    if (!controller) return false
    if (!controller.signal.aborted) controller.abort(reason)
    return true
  }

  /** The database is about to close; stop writing to it. */
  markClosed(): void {
    this._closed = true
  }

  get inFlight(): number {
    return this._running.size
  }

  // ── Poll for work ───────────────────────────────────────────────────────────

  private _poll(): void {
    if (this._stopping || this._closed) return
    this._abortLost()
    const available = this._concurrency - this._running.size
    if (available <= 0) return

    for (let i = 0; i < available; i++) {
      const job = this._claim()
      if (!job) break
      this._execute(job)   // intentionally not awaited — fire and track
    }
  }

  // An attempt whose row is no longer 'running' under this owner was cancelled
  // from another instance (or reclaimed from a stalled one); cancel() can only
  // abort in its own process, so the row is the one place this worker can hear
  // it. Bounded by the poll interval.
  private _abortLost(): void {
    if (this._aborts.size === 0) return
    let held: Set<string>
    try {
      held = new Set(this._stmts.runningOwnedBy.all({ owner: this._owner }).map(r => r.id))
    } catch {
      return   // locked or closing; the next poll asks again
    }
    for (const id of [...this._aborts.keys()])
      if (!held.has(id)) this.abort(id, new Error(`[Caravan] job ${id} was cancelled or reclaimed by another instance`))
  }

  private _claim() {
    // Only what this process can run. A claim it has no handler for used to
    // become a terminal failure, so a web process polling beside a worker one
    // destroyed the worker's work (`FJS-675`).
    // Read off the registry on every claim: a late `handle()` that moves a name
    // to another queue changes who serves it without changing how many there are.
    const names = [...this._handlers.values()]
      .filter(h => h.queue === this.queue)
      .map(h => h.name)
    if (names.length === 0) return null

    const now = Date.now()

    // Read-only, no lock. Without it every poll of every queue opened a write
    // transaction whether or not anything was pending, which on one shared file
    // is self-inflicted contention per replica.
    try {
      if (!this._stmts.anyPending.get({ queue: this.queue, now })) return null
    } catch {
      return null
    }

    // BEGIN IMMEDIATE ensures atomic claim even with multiple in-process pollers
    let job: ReturnType<typeof this._stmts.claimNext.get> = null

    const params: Record<string, unknown> = { queue: this.queue, now, owner: this._owner }
    names.forEach((n, i) => { params['n' + i] = n })

    try {
      this._db.exec('BEGIN IMMEDIATE')
      job = this._stmts.claimNextNamed(names.length).get(params)
      this._db.exec('COMMIT')
    } catch (_err) {
      try { this._db.exec('ROLLBACK') } catch {}
      // Busy lock is expected under concurrency — not an error
      return null
    }

    return job ?? null
  }

  // ── Execute a claimed job ───────────────────────────────────────────────────

  private async _execute(record: NonNullable<ReturnType<typeof this._stmts.claimNext.get>>): Promise<void> {
    this._running.add(record)

    const handler = this._handlers.get(record.name)

    if (!handler) {
      // Give it back rather than failing it. The claim filter above normally
      // makes this unreachable; a handler registered between the claim and here
      // is the case that keeps it. The attempt goes back too — a process that
      // cannot run the work has not tried it.
      await this._release(record)
      this._running.delete(record)
      warnNoHandler(record.name)
      return
    }

    // An older attempt still running here is over. A handler that blocked its
    // loop inside `_poll` is claimed back in that same pass, before `_abortLost`.
    this.abort(record.id, new Error(`[Caravan] job ${record.id} was cancelled or reclaimed, and claimed again`))
    const controller = new AbortController()
    this._aborts.set(record.id, controller)

    // The statements' owner guard names an INSTANCE, so it cannot tell two
    // attempts of one job on this worker apart: cancel() then retry(), a retry
    // after a timeout, or a row reclaimed while a handler blocked and claimed
    // back here. An attempt that was replaced writes nothing, asked at each try.
    const mine   = (fn: () => { changes: number }) => () =>
      this._aborts.get(record.id) === controller ? fn() : { changes: 0 }
    const write  = (fn: () => { changes: number }) => this._write(mine(fn))
    const settle = (fn: () => { changes: number }) => this._settle(record, mine(fn))

    const startMs = Date.now()
    this._telemetry?.emit('caravan.job.start', {
      id:    record.id,
      queue: record.queue,
      name:  record.name,
    })

    let data: unknown
    try {
      data = JSON.parse(record.data)
    } catch {
      data = {}
    }

    // The handler runs on behalf of whoever asked for the work — the principal
    // recorded at dispatch, re-resolved now rather than replayed from a stored
    // session, so a caller demoted in between is graded at what they hold now.
    // `null` (cron, boot, standalone) is the app's own system principal.
    //
    // The TENANT recorded beside it is re-bound for the length of the handler,
    // so a service call inside it reaches the same rows the request that asked
    // for the work could. Storing it is not the captured privilege storing a
    // session would be: it names which rows, and the standing that decides
    // what may be done with them is the re-resolved principal above.
    //
    // Junction's runAs opens an AsyncLocalStorage scope, so a service call
    // inside the handler that names no auth inherits this principal without
    // being handed anything. Standalone, there is no runAs and no principal;
    // the handler is called directly and ctx.user is null.
    const runAs = this._app?.runAs
    const delegate = record.delegate_id ?? null
    const support  = record.support ? JSON.parse(record.support) as SupportEpisode : null
    // Set once the job's own actor has resolved. A PRINCIPAL_MISSING after that
    // is the handler's: it acted for somebody else, who is gone.
    let resolved = false
    const run = async (user: unknown | null) => {
      resolved = true
      // A host that does not know the option hands back the person alone.
      if (runAs && delegate !== null && String(delegateOf(user)?.id) !== delegate) throw Object.assign(new Error(
        `[Caravan] job '${record.name}' (${record.id}) was queued by '${delegate}' acting for ` +
        `'${record.actor_id}', and this app resolved the person without it. Upgrade @frontierjs/junction.`
      ), { retryable: false })
      if (runAs && support && !(user as { support?: SupportEpisode | null } | null)?.support) throw Object.assign(new Error(
        `[Caravan] job '${record.name}' (${record.id}) was queued by a support operator acting as ` +
        `'${record.actor_id}', and this app resolved the person alone. Upgrade @frontierjs/junction.`
      ), { retryable: false })
      const ctx: JobContext = {
        id:       record.id,
        queue:    record.queue,
        name:     record.name,
        data,
        attempts: record.attempts,
        actorId:  record.actor_id ?? null,
        delegateId: record.delegate_id ?? null,
        tenantId: record.tenant_id ?? null,
        correlationId: record.correlation_id ?? null,
        signal:   controller.signal,
        user: user as JobContext['user'],
        app:      this._app as unknown as JobContext['app'],
        progress: (fraction: number) => {
          if (typeof fraction !== 'number' || !(fraction >= 0 && fraction <= 1))
            throw new Error(
              `[Caravan] job '${record.name}' (${record.id}) reported progress ${JSON.stringify(fraction)}, ` +
              `which is not a fraction from 0 to 1.`
            )
          write(() => this._stmts.setProgress.run({ id: record.id, progress: fraction, owner: this._owner }))
        },
      }
      // Typed present (FJS-D1138), so standalone a read must say what is
      // missing. Non-enumerable, so spreading or logging ctx does not throw.
      if (!this._app) Object.defineProperty(ctx, 'app', {
        enumerable: false,
        get: () => {
          throw new Error(
            `[Caravan] job '${record.name}' read ctx.app, but Caravan is running standalone ` +
            `with no Junction app. Register it with app.configure(caravan()) in app.ts.`
          )
        },
      })
      await handler.handler(ctx)
    }

    // Settles when the HANDLER does, which a timeout does not wait for.
    let returned: Promise<unknown> = Promise.resolve()
    try {
      const as = (actor: string | null) =>
        runAs!.call(this._app, actor, {
          tenant:   record.tenant_id ?? null,
          delegate: actor === null ? null : delegate,
          support:  actor === null ? null : support,
        }, run) as Promise<void>
      // A departed actor is permanent, so it never climbs the ladder: it
      // fails now naming the job, or runs as the app where the job said so.
      const invoke = runAs
        ? () => as(record.actor_id ?? null).catch((e: unknown) => {
            if (resolved || (e as { code?: string })?.code !== 'PRINCIPAL_MISSING') throw e
            // Never as the app: a bot's work is held to what the bot may do.
            if (delegate !== null) throw Object.assign(new Error(
              `[Caravan] job '${record.name}' (${record.id}) — '${record.actor_id}', or '${delegate}' ` +
              `acting for them, no longer resolves, so it failed without retrying.`
            ), { retryable: false })
            // Run as the app, an operator's work would name neither of them.
            if (support) throw Object.assign(new Error(
              `[Caravan] job '${record.name}' (${record.id}) was queued by a support operator acting as ` +
              `'${record.actor_id}', who no longer resolves, so it failed without retrying.`
            ), { retryable: false })
            if (handler.onMissingActor === 'system') return as(null)
            throw Object.assign(new Error(
              `[Caravan] job '${record.name}' (${record.id}) — its actor '${record.actor_id}' ` +
              `no longer resolves, so it failed without retrying. Declare ` +
              `onMissingActor: 'system' to run it as the app instead.`
            ), { retryable: false })
          })
        : () => run(null)
      const work = invoke()
      returned = work.catch(() => {})
      await this._bounded(work, handler.timeout, record, controller)
      const doneMs = Date.now()
      // 0 changes means cancel() took the row out of 'running' mid-attempt and
      // the guard held. The outcome is 'cancelled', so announce nothing.
      // 0 changes ALSO means another instance reclaimed this row while the
      // handler ran — the owner guard, and `settle` for a replacement on this
      // same instance, keep that completion off the attempt that replaced it.
      const { changes } = await settle(() => this._stmts.markDone.run({ id: record.id, now: doneMs, owner: this._owner }))
      if (changes > 0) this._telemetry?.emit('caravan.job.done', {
        id:         record.id,
        queue:      record.queue,
        name:       record.name,
        durationMs: doneMs - startMs,
      })
    } catch (err) {
      const error   = errorText(err)
      const max     = handler.maxAttempts
      const attempt = record.attempts  // already incremented by claimNext

      // The shutdown ended this attempt, not the job, and a handler that watches
      // ctx.signal must not fare worse than one that ignores it: that row is
      // recovered and re-run, so this one is given back too. Not where the error
      // says `retryable: false`, which means the work may already be applied.
      if (this._stopReason && controller.signal.reason === this._stopReason
          && !refusesRetry(err)) {
        await settle(() => this._stmts.releaseClaim.run({ id: record.id, owner: this._owner }))
        return
      }

      const failedAt = Date.now()
      // `retryable: false` means the work may already have been applied — an
      // unkeyed POST that got a 5xx may have charged — so another attempt is
      // the double charge FJS-D194 exists to stop, and it fails now.
      if (attempt >= max || refusesRetry(err)) {
        const { changes } = await settle(() => this._stmts.markFailed.run({
          id:     record.id,
          status: 'dead',
          run_at: record.run_at,
          error,
          now:    failedAt,
          owner:  this._owner,
        }))
        if (changes > 0) {
          // Said out loud as well as emitted and stored: an app with no
          // telemetry wired shows a container log with no trace of a job that
          // dies on every fire, and jobs.db is not where an operator looks first.
          console.error(
            `[Caravan] job '${record.name}' (${record.id}) on queue '${record.queue}' ` +
            `is dead after ${attempt} attempt${attempt === 1 ? '' : 's'}: ${error}`
          )
          this._telemetry?.emit('caravan.job.failed', {
            id:         record.id,
            queue:      record.queue,
            name:       record.name,
            error,
            attempts:   attempt,
            status:     'dead',
            durationMs: failedAt - startMs,
          })
        }
      } else {
        // The ladder is the floor when the provider named nothing, and the
        // provider's own window is the floor when it did -- never the shorter.
        const delay = Math.max(retryDelayFor(handler.retryDelay, attempt), retryAfterOf(err, failedAt))
        const runAt = failedAt + delay

        const { changes } = await settle(() => this._stmts.markFailed.run({
          id:     record.id,
          status: 'pending',
          run_at: runAt,
          error,
          now:    failedAt,
          owner:  this._owner,
        }))
        if (changes > 0) {
          // The default ladder is over six minutes long, so waiting for the
          // dead line leaves a job refused on every attempt looking healthy.
          console.warn(
            `[Caravan] job '${record.name}' (${record.id}) on queue '${record.queue}' ` +
            `failed attempt ${attempt} of ${max}, retrying at ${new Date(runAt).toISOString()}: ${error}`
          )
          this._telemetry?.emit('caravan.job.failed', {
            id:         record.id,
            queue:      record.queue,
            name:       record.name,
            error,
            attempts:   attempt,
            status:     'pending',
            retryAt:    runAt,
            durationMs: failedAt - startMs,
          })
        }
      }
    } finally {
      this._running.delete(record)
      if (this._aborts.get(record.id) === controller) this._aborts.delete(record.id)
      // Chained here, after the outcome is written, so nothing can record this
      // attempt as an orphan once its record has been cleared.
      void returned.then(() => this._returned(record))
      // Claim the next job now rather than at the next tick. Throughput was
      // exactly `concurrency / pollInterval` — 2 jobs a second at the defaults,
      // 99% of it sleeping with capacity free and work queued. The interval is
      // the backstop for work that ARRIVES while nothing is running.
      this._refill()
    }
  }

  // The next claim takes its own turn of the event loop. This runs in a
  // microtask, and a handler whose awaits never reach real I/O (bun:sqlite is
  // synchronous) finishes in one too, so polling from here ran the whole backlog
  // before any timer, request or signal: the heartbeat went stale past the lease
  // though no single handler had blocked. One waiting turn covers every job that
  // finished in this one -- a turn each would multiply by `concurrency`.
  private _refill(): void {
    if (this._refilling) return
    this._refilling = true
    setImmediate(() => {
      this._refilling = false
      this._poll()
    })
  }

  /**
   * A write whose handle may have gone. `stop()` marks the worker closed before
   * closing the database, and a handler abandoned past the drain deadline still
   * settles afterwards — its write has nowhere to land and must not reject.
   */
  private _write(fn: () => { changes: number }): { changes: number } {
    if (this._closed) return { changes: 0 }
    try { return fn() } catch { return { changes: 0 } }
  }

  /** The handler has returned; a drain need not wait on this attempt any more. */
  private _returned(record: { id: string; started_at: number | null }): void {
    const key = { id: record.id, owner: this._owner, started: record.started_at! }
    this._write(() => this._stmts.isOrphan.get(key) ? this._stmts.orphanReturned.run(key) : { changes: 0 })
  }

  /**
   * The write that takes a row OUT of 'running', tried until it lands.
   *
   * `busyTimeout` bounds one try, not the outcome. Another process can hold the
   * lock for longer, and a swallowed refusal leaves a row nothing is executing
   * under an owner that is still heartbeating, which no sweep reclaims: the
   * outcome is lost, the unique key stays locked, and the work runs again once
   * this process stops. The slot is held while it waits, so `stop()` drains it.
   * The owner guard in the statement decides if the row was taken meanwhile.
   */
  private async _settle(record: { id: string; name: string }, fn: () => { changes: number }): Promise<{ changes: number }> {
    for (let said = false; !this._closed;) {
      try { return fn() } catch (err) {
        if (!said) console.warn(
          `[Caravan] the outcome of job '${record.name}' (${record.id}) could not be written ` +
          `and will be tried until it is: ${(err as Error)?.message ?? err}`
        )
        said = true
      }
      await Bun.sleep(Math.min(this._interval, 1_000))
    }
    return { changes: 0 }
  }

  private async _release(record: { id: string; name: string }): Promise<void> {
    await this._settle(record, () => this._stmts.releaseClaim.run({ id: record.id, owner: this._owner }))
  }

  // ── The bound on one attempt ────────────────────────────────────────────────
  //
  // Without a declared timeout this is the promise, unchanged — absent means no
  // bound, honestly, the same contract every declaration here has.
  //
  // With one, the wait is bounded and the attempt fails on the ordinary path:
  // the caller's catch counts it, applies the retry ladder and emits
  // `caravan.job.failed` exactly as a throw would. That uniformity is the point
  // — a timeout is a failure, not a fifth status.
  //
  // WHAT IT CANNOT DO IS STOP THE HANDLER. Nothing in JavaScript cancels a
  // promise, so the abandoned invocation keeps running and may still be writing
  // while the retry runs. It can only ASK: `ctx.signal` aborts at the timeout,
  // and a handler that passes it to its fetch or checks it between steps stops;
  // one that ignores it is the case below. Two consequences, both handled here
  // rather than left to chance:
  //
  //   - Its later rejection has no reader once the race is lost, and an
  //     unhandled rejection takes the process down. It is caught below.
  //   - Its later settlement is the single most useful thing a person
  //     debugging this can be told — *the work you gave up on finished after
  //     45 minutes* — so it is announced rather than swallowed silently.
  //
  // A handler that never yields is unreachable from here: the timer needs the
  // event loop. Same ground as the heartbeat in `FJS-294`.
  private _bounded(
    work:    Promise<void>,
    timeout: number | undefined,
    record:  { id: string; queue: string; name: string },
    controller: AbortController
  ): Promise<void> {
    if (!timeout || timeout <= 0) return work

    let timer: ReturnType<typeof setTimeout> | null = null
    let abandoned = false
    const startedAt = Date.now()

    // Attached BEFORE the race, so there is never a tick on which this promise
    // can reject with nobody listening.
    work.then(
      () => { if (abandoned) this._orphanSettled(record, startedAt, null) },
      (err: unknown) => { if (abandoned) this._orphanSettled(record, startedAt, err) },
    )

    const bound = new Promise<never>((_, reject) => {
      const expire = () => {
        abandoned = true
        this._write(() => this._stmts.orphan.run({ id: record.id }))
        this._telemetry?.emit('caravan.job.timeout', {
          id: record.id, queue: record.queue, name: record.name, timeout,
        })
        const error = new Error(
          `Job '${record.name}' exceeded its ${timeout}ms timeout. The attempt is ` +
          `failed and may retry; a handler that does not watch ctx.signal was NOT ` +
          `stopped and may still be running.`
        )
        // Before the reject: the abort listeners run synchronously, and a
        // handler that throws on abort loses the race to this error rather
        // than replacing its message.
        controller.abort(error)
        reject(error)
      }
      // A timer holds a signed 32-bit delay and fires after 1ms past it, so a
      // bound over 24.8 days (or Infinity) would fail every attempt at once.
      // It is waited out in legs the timer can hold.
      let left = timeout
      const arm = () => {
        const leg = Math.min(left, 2 ** 31 - 1)
        left -= leg
        timer = setTimeout(left > 0 ? arm : expire, leg)
        if (timer.unref) timer.unref()
      }
      arm()
    })

    return Promise.race([work, bound]).finally(() => { if (timer) clearTimeout(timer) })
  }

  private _orphanSettled(
    record:    { id: string; queue: string; name: string },
    startedAt: number,
    err:       unknown
  ): void {
    const durationMs = Date.now() - startedAt
    this._telemetry?.emit('caravan.job.orphan', {
      id:    record.id,
      queue: record.queue,
      name:  record.name,
      durationMs,
      error: err == null ? null : errorText(err),
    })
    // Said out loud as well as emitted: an app with no telemetry wired is
    // exactly the app that will otherwise never learn a timed-out handler ran
    // to completion after its retry had already done the work again.
    console.warn(
      `[Caravan] '${record.name}' (${record.id}) ${err == null ? 'finished' : 'threw'} ` +
      `${durationMs}ms after starting — past its timeout, so the attempt had already ` +
      `been failed. Its effects happened anyway.`
    )
  }
}

// ─── Worker pool — one QueueWorker per named queue ────────────────────────────

export class WorkerPool {
  private _workers: Map<string, QueueWorker> = new Map()

  add(worker: QueueWorker): void {
    this._workers.set(worker.queue, worker)
  }

  /** Is there already a worker for this queue? */
  has(queue: string): boolean {
    return this._workers.has(queue)
  }

  /** Visit every worker — how the plugin backfills `_app` and `_telemetry`. */
  each(fn: (worker: QueueWorker) => void): void {
    for (const w of this._workers.values()) fn(w)
  }

  start(): void {
    for (const w of this._workers.values()) w.start()
  }

  async stop(): Promise<void> {
    await Promise.all([...this._workers.values()].map(w => w.stop()))
  }

  /** Abort a running attempt, on whichever worker of THIS process holds it. */
  abort(id: string, reason: unknown): boolean {
    let hit = false
    for (const w of this._workers.values()) if (w.abort(id, reason)) hit = true
    return hit
  }

  /** Tell every worker the database is about to close. */
  markClosed(): void {
    for (const w of this._workers.values()) w.markClosed()
  }

  /**
   * Forget every worker. Called after stop() closes the database: a worker
   * holds the Database and its prepared statements, so a restart must build
   * new ones rather than poll through a closed handle.
   */
  clear(): void {
    this._workers.clear()
  }

  get totalInFlight(): number {
    let n = 0
    for (const w of this._workers.values()) n += w.inFlight
    return n
  }
}
