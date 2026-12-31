// plugins/outbox/engine.ts
// The transactional outbox — an effect that survives a crash.
//
// `ctx.afterCommit(fn)` runs an effect only if the call succeeded and the
// transaction committed, which is the ORDERING half. It buys nothing against a
// crash: the process dies between the commit and the callback and the effect is
// simply never done, with nothing recorded anywhere that it was owed.
//
// `ctx.enqueue(job, payload)` is the durable half. It writes a row INSIDE the
// call's own transaction, so the intent is recorded if and only if the write it
// belongs to committed; a relay then hands the row to `app.jobs` and marks it
// delivered. The two are separate verbs and not one verb with a flag, because a
// closure cannot be persisted — everything durable is a NAME and a PAYLOAD, and
// the API says so rather than discovering it at the first crash.
//
// The row is in the app's OWN database and can be nowhere else (`FJS-D35`):
// litestone opens one connection per declared `database` block and the
// transaction manager holds main's alone, so a row in a second database
// survives the rollback that was supposed to take it. Caravan's queue is a
// separate file for the same reason, which is what makes the handoff between
// them at-least-once — see `deliverOutbox`.

import { delegateOf } from '../../auth/delegation.ts'
import type { SessionContext } from '../../auth/types.ts'
import { occurrenceKey } from '@frontierjs/toolbelt/history'
import { readFileSync } from 'node:fs'

import type { ServiceContext, EnqueueRef, EnqueueOptions, OutboxRelay, RequestMeta } from '../../core/context.ts'
import { callDb, callSlots, requestMeta, setCallDb } from '../../core/context.ts'
import type { App } from '../../core/app.ts'

/** The model `packages/junction/db/outbox.lite` declares, and its accessor. */
export const OUTBOX_MODEL    = 'OutboxMessage'
export const OUTBOX_ACCESSOR = 'outboxMessage'

// ─── The client ───────────────────────────────────────────────────────────────

/**
 * A Litestone client, minus every model — this module names exactly one and
 * cannot be typed against a generated client that has never heard of it.
 */
interface OutboxClient {
  $schema?:        { models?: Array<{ name: string; fields?: Array<{ name: string }> }> }
  $inTransaction?: boolean
  $tenancy?:       { strategy?: string } | null
  $backupStamp?():      { takenAt: string } | null
  $clearBackupStamp?(): void
  asSystem():      OutboxClient
  [accessor: string]: unknown
}

export interface OutboxRow {
  id:            string
  job:           string
  payload:       unknown
  actorId:       string | null
  tenantId:      string | null
  /** Absent on a database whose outbox was installed before the column. */
  delegateId?:   string | null
  support?:      SessionContext['support']
  claimedAt:     string | null
  deliveredAt:   string | null
  nextAttemptAt: string | null
  attempts:      number
  lastError:     string | null
  createdAt:     string
}

interface OutboxTable {
  create(args:     { data: Record<string, unknown> }): Promise<OutboxRow>
  update(args:     { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<OutboxRow>
  updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }>
  removeMany(args: { where: Record<string, unknown> }): Promise<{ count: number }>
  findMany(args:   Record<string, unknown>): Promise<OutboxRow[]>
  count(args?:     Record<string, unknown>): Promise<number>
}

/** Reading an unknown property off a Litestone client throws by design. */
export function hasOutboxModel(client: unknown): boolean {
  let models: Array<{ name: string }> | undefined
  try {
    models = (client as OutboxClient)?.$schema?.models
  } catch { return false }
  return Array.isArray(models) && models.some(m => m.name === OUTBOX_MODEL)
}

/**
 * The outbox table, through the system bypass.
 *
 * `@@gate(8)` says nothing below `asSystem()` has anything to say to this
 * model, and that includes the request whose effect this is: an outbox row is
 * the framework's bookkeeping, not the caller's data.
 */
function outboxTable(client: OutboxClient): OutboxTable {
  return client.asSystem()[OUTBOX_ACCESSOR] as OutboxTable
}

/**
 * Whether every tenant's rows share this one database (`strategy row`), where a
 * client belongs to no tenant and only the row can say whose work it is.
 */
function sharedByTenants(client: OutboxClient): boolean {
  return client.$tenancy?.strategy === 'row'
}

/**
 * The rows each request wrote, for the kick that follows its commit. One pass
 * takes whatever is owed, so the request in scope is the one that asked for
 * only some of what it hands over.
 */
const writtenIn = new WeakMap<RequestMeta, Set<string>>()

// ─── enqueue ──────────────────────────────────────────────────────────────────

export type { EnqueueRef, EnqueueOptions }

export async function enqueueOutbox(
  ctx:  ServiceContext,
  job:  EnqueueRef,
  data: unknown,
  opts: EnqueueOptions = {}
): Promise<string> {
  const id = await writeOutboxRow(ctx, job, data, opts)
  kickAfterCommit(ctx)
  return id
}

const kicks = new WeakMap<ServiceContext, () => void>()

/**
 * Kick the relay once this call's row is durable, for the latency alone: the
 * sweep finds the row regardless.
 *
 * Through `afterCommit`, because a nested call that returned has not
 * committed. A relay kicked at its return reads the row inside the caller's
 * open transaction and queues the job, and a rollback cannot take that back.
 */
function kickAfterCommit(ctx: ServiceContext): void {
  let kick = kicks.get(ctx)
  if (!kick) kicks.set(ctx, kick = () => kickRelay(ctx))
  // One pass takes every row the call wrote. Asked of the queue, not a flag: a
  // refused transaction drops its effects, and a later enqueue needs its own.
  if (!callSlots(ctx).afterCommit.includes(kick)) ctx.afterCommit(kick)
}

/** Not awaited: the caller is waiting on a response and the row is committed. */
function kickRelay(ctx: ServiceContext): void {
  const relay = ctx.app.outbox as OutboxRelay
  // The call's own client, so the pass is one query and not a tenant walk.
  void relay.deliver({ db: callDb(ctx), tenant: ctx.locals?.tenantId ?? null }).catch((err: unknown) => {
    // Best-effort: the row is committed, and the relay's timer finds it.
    ctx.app.logger?.error?.('[Junction] outbox delivery kick failed', {
      service: ctx.service,
      method:  String(ctx.method),
      error:   (err as Error)?.message,
    })
  })
}

async function writeOutboxRow(
  ctx:  ServiceContext,
  job:  EnqueueRef,
  data: unknown,
  opts: EnqueueOptions,
): Promise<string> {
  const name = typeof job === 'string' ? job : job.name
  const db   = callDb(ctx) as OutboxClient | undefined
  const at   = `${ctx.service}.${String(ctx.method)}`

  if (!db || typeof db.asSystem !== 'function')
    throw new Error(
      `ctx.enqueue('${name}') in '${at}': the call's client ($.db) is not a Litestone client. ` +
      `The outbox row has to be written on the connection the call is already writing through — ` +
      `build the app with createApp({ db }).`
    )

  if (!hasOutboxModel(db))
    throw new Error(
      `ctx.enqueue('${name}') in '${at}': this schema declares no ${OUTBOX_MODEL}. ` +
      `Run 'fli outbox:install' to import it, or use ctx.afterCommit(fn) for an effect that may be lost in a crash.`
    )

  // The whole guarantee. Outside a transaction the row and the write it belongs
  // to are two independent statements, so the intent can be recorded for a call
  // that then fails — which is the failure this exists to remove, wearing the
  // other face. Asked of the CONNECTION rather than of `transactional:`,
  // because a hook can run against a method the declaration does not name.
  if (db.$inTransaction !== true)
    throw new Error(
      `ctx.enqueue('${name}') in '${at}': no transaction is open. ` +
      `An outbox row is only worth writing if it rolls back with the write it belongs to — ` +
      `declare transactional: ['${String(ctx.method)}'] on the '${ctx.service}' service.`
    )

  if (!(ctx.app && 'outbox' in ctx.app && ctx.app.outbox))
    throw new Error(
      `ctx.enqueue('${name}') in '${at}': no outbox relay is installed, so this row would never be delivered. ` +
      `app.configure(outbox()) — it needs app.jobs, so configure caravan too.`
    )

  const actorId = 'actor' in opts
    ? opts.actor ?? null
    : ctx.user?.id ?? null

  // The bot acting for that person (`FJS-D2589`). Work recorded for them without
  // it would run with their whole reach, so a schema with no column refuses.
  const acting     = delegateOf(ctx.user)
  if ('delegate' in opts && opts.delegate === undefined)
    throw new Error(`ctx.enqueue('${name}') in '${at}': delegate is undefined — name the bot, or say null for the person alone.`)
  const delegateId = 'delegate' in opts ? opts.delegate as string | null
    : acting && actorId !== null && String(actorId) === String(ctx.user!.id) ? String(acting.id) : null
  const records = (column: string): boolean =>
    !!db.$schema?.models?.find(m => m.name === OUTBOX_MODEL)?.fields?.some(f => f.name === column)
  if (delegateId !== null && !records('delegateId'))
    throw new Error(
      `ctx.enqueue('${name}') in '${at}': a bot is acting for this caller, and this ${OUTBOX_MODEL} has no ` +
      `delegateId column to record it in, so the work would run as the person alone. ` +
      `Run 'fli outbox:install' and 'fli db:migrate'.`)

  // An operator acting as that person (`FJS-D2661`), on the same terms.
  const support = actorId !== null && String(actorId) === String(ctx.user?.id) ? ctx.user?.support ?? null : null
  if (support !== null && !records('support'))
    throw new Error(
      `ctx.enqueue('${name}') in '${at}': a support operator is acting as this caller, and this ${OUTBOX_MODEL} has no ` +
      `support column to record them in, so the trail would name the customer. ` +
      `Run 'fli outbox:install' and 'fli db:migrate'.`)

  // The call's own tenant under `strategy row` (a claim resolved per call), or
  // the one runAs / a job stated. Recorded for a person too: it is a pointer to
  // rows, never authority, and the relay hands it back as Caravan records it.
  const tenantId = (ctx.locals as { tenantId?: string | null } | undefined)?.tenantId
    ?? ctx.app?.tenant?.() ?? null

  const row = await outboxTable(db).create({
    data: { job: name, payload: data ?? {}, actorId, tenantId, ...(delegateId !== null ? { delegateId } : {}), ...(support !== null ? { support } : {}) },
  })

  const meta = requestMeta()
  if (meta) writtenIn.set(meta, (writtenIn.get(meta) ?? new Set()).add(row.id))
  return row.id
}

/** What `enqueueOutboxOn` states beyond a call's `EnqueueOptions`. */
export interface EnqueueOnOptions extends EnqueueOptions {
  /**
   * The tenant the row records. Default: the one in scope (`app.tenant()`),
   * which a job started by `runAs` already has; state it where the writer
   * holds a client the scope does not name.
   */
  tenant?: string | null
  /** What a refusal names the writer as: `ctx.enqueue('x') in '<service>.<method>'`. */
  at?:     { service: string; method: string }
}

/**
 * Write an outbox row on a client the caller already holds, for a writer that
 * is not a service call — a job, a receiver, a commitment's fire.
 *
 * `enqueueOutbox` reads a call's client, tenant and actor off a ServiceContext,
 * and a job has none, so its only option inside `app.withDb(db =>
 * db.$transaction(…))` was `afterCommit` — the effect a crash loses. The rule
 * is the call's, unchanged: `db` must be the TRANSACTION's client, because a
 * row written outside it is an intent recorded for a write that may roll back.
 * The actor defaults to `null`, since this is the app's own work. An actor who
 * is the principal in scope brings the bot or operator acting for them. No kick
 * follows: nothing here knows when the transaction commits, so the caller
 * runs `app.outbox.deliver({ db, tenant })` after it for the latency, and the
 * relay's timer finds the row regardless.
 */
export function enqueueOutboxOn(
  app:  { outbox?: unknown; tenant?: () => string | null; principal?: App['principal'] },
  db:   unknown,
  job:  EnqueueRef,
  data: unknown,
  opts: EnqueueOnOptions = {}
): Promise<string> {
  const call = {
    locals: { tenantId: opts.tenant }, service: 'outbox', method: 'enqueueOn',
    ...opts.at, app, auth: undefined, user: app.principal?.() ?? undefined,
  } as unknown as ServiceContext
  setCallDb(call, db)
  const { tenant: _t, at: _a, ...row } = opts
  return writeOutboxRow(call, job, data, { actor: null, ...row })
}

// ─── The relay ────────────────────────────────────────────────────────────────

// ─── Which databases hold rows ────────────────────────────────────────────────
//
// `ctx.enqueue` writes through `$.db`, which under
// `tenancy { strategy database }` is THIS TENANT's client. The relay used to
// read `app.db` and nothing else, so the row was written to one file and looked
// for in another — and every guard on the path passed: the tenant file carries
// the same schema so the enqueue was accepted, and `createApp({ tenants })`
// sets no `db`, so the relay's own empty-check reported a clean pass over an
// empty queue forever (`FJS-365`).
//
// So the relay resolves the same set of databases the request path can write
// to. Two shapes are legal — the outbox is per tenant, or it is schema-global
// in a `database` block that is not — and the AMBIGUOUS one refuses, on
// `ctx.enqueue`'s own stated ground that a row nothing delivers is worse than
// a refusal.

interface TenantRegistryLike {
  list(): string[]
  get(id: string): Promise<unknown>
  /**
   * litestone's own scan over every tenant: bounded fan-out, and each client
   * opened COLD so walking the registry does not become the pool's working
   * set. Optional because the registry is duck-typed across the dependency
   * boundary — the same reason `retain?` is optional on junction's other
   * `TenantRegistryLike` — and the fallback below is the hot sequential walk
   * this used to do everywhere.
   */
  query?(
    fn:    (db: unknown, id: string) => Promise<unknown>,
    opts?: { concurrency?: number },
  ): Promise<Array<{ tenantId: string; result: unknown; error?: unknown }>>
}

/** A tenant whose database does not carry the model. Not a result. */
const SKIPPED = Symbol('database.skipped')

/**
 * Refuse the shape that cannot be resolved: rows are written to the tenant's
 * file by every request, and `app.db` is a real database that is nobody's, so
 * half of them would never be delivered.
 */
function assertOneOutboxHome(app: App): void {
  const db       = app.db as OutboxClient | undefined
  const registry = (app as { tenants?: TenantRegistryLike }).tenants
  if (!registry || !db || !hasOutboxModel(db)) return
  throw new Error(
    `[Junction] outbox: this app was built with BOTH createApp({ db }) and ` +
    `createApp({ tenants }), and ${OUTBOX_MODEL} is declared in the app-level ` +
    `database as well as in the tenants'. A row is written to whichever client ` +
    `the call ran through, so half of them would never be delivered. Declare ` +
    `the outbox in one place: drop the app-level db, or move ${OUTBOX_MODEL} ` +
    `into a database block that is not per-tenant.`
  )
}

/**
 * Run `fn` against every database this app's outbox rows can be in.
 *
 * An app with no tenancy is one call and `null`. An app with a tenant registry
 * is one call per tenant — the honest cost of having put the rows there.
 */
async function forEachOutboxDatabase<T>(
  app: App,
  fn:  (db: OutboxClient, tenant: string | null) => Promise<T>,
): Promise<T[]> {
  assertOneOutboxHome(app)
  return forEachAppDatabase(app, db => hasOutboxModel(db as OutboxClient),
    (db, tenant) => fn(db as OutboxClient, tenant))
}

/**
 * Run `fn` against every database this app can hold rows in that `has` accepts
 * — `app.db` alone, or one call per tenant off the registry. Shared by every
 * timer that sweeps rows (the outbox relay, the commitments sweep), because
 * the walk has one right answer and it is not the obvious one.
 *
 * It goes through `registry.query`, which opens each client COLD. That word is
 * the whole of this function. `registry.get(id)` is the request path's verb and
 * it PROMOTES, so walking the registry with it makes the walk the pool's
 * working set: measured against a real registry, one idle pass over 20 tenants
 * evicted the tenant currently being served (`FJS-778`). A timer is not a
 * caller.
 */
export async function forEachAppDatabase<T>(
  app: App,
  has: (db: unknown) => boolean,
  fn:  (db: unknown, tenant: string | null) => Promise<T>,
): Promise<T[]> {
  const db       = app.db as unknown
  const registry = (app as { tenants?: TenantRegistryLike }).tenants

  if (!registry) return db && has(db) ? [await fn(db, null)] : []

  if (typeof registry.query !== 'function') {
    const out: T[] = []
    for (const id of registry.list()) {
      const client = await registry.get(id)
      if (has(client)) out.push(await fn(client, id))
    }
    return out
  }

  // `query` captures a per-tenant error rather than throwing, which would turn
  // a database this pass could not reach into a clean pass over an empty set
  // — `FJS-365`'s failure wearing a different face. The first one is rethrown,
  // so the caller's own catch logs it.
  const results = await registry.query(async (client, id) =>
    has(client) ? await fn(client, id) : SKIPPED)

  const failed = results.find(r => r.error)
  if (failed) throw failed.error

  return results.map(r => r.result).filter(r => r !== SKIPPED) as T[]
}

export interface DeliverOptions {
  /** How many rows one pass may take. */
  batch?:          number
  /** A claim older than this is retaken — a relay died mid-handoff. */
  claimTimeoutMs?: number
  /**
   * How many attempts a row gets before it is DEAD. Default 10; `0` never
   * gives up. See `backoffFor` for what the ladder costs in wall-clock.
   */
  maxAttempts?:    number
  /** The first retry delay, doubling per attempt. Default 5000. */
  retryBackoffMs?: number
  /**
   * Deliver from THIS client alone, skipping the walk entirely.
   *
   * The post-commit kick's own database: the call knows which client it wrote
   * the row through, so under `strategy database` the kick is one query rather
   * than a scan of every tenant in the registry to find the one it came from.
   */
  db?:             unknown
  /** The tenant `db` belongs to, which travels with the dispatch. */
  tenant?:         string | null
}

export interface DeliverResult {
  delivered: number
  failed:    number
}

/** Never gives up before this many ms, whatever `maxAttempts` allows. */
const MAX_BACKOFF_MS = 60 * 60 * 1_000

/**
 * The defaults live here rather than in the plugin because three exported
 * functions read them and the plugin is not on the path of any of them: an
 * operator calling `pendingOutbox(app)` must grade dead by the same number the
 * relay retries by, or the count and the behavior disagree.
 */
export const DEFAULT_MAX_ATTEMPTS      = 10
export const DEFAULT_RETRY_BACKOFF_MS  = 5_000

/**
 * How long after a failed attempt this row may be tried again.
 *
 * Doubling from `base`, capped at an hour. At the default base and cap a row
 * has spent about 43 minutes by its tenth attempt, which is what makes the cap
 * inert until somebody raises `maxAttempts` — it is there for that case and
 * not for the default one.
 */
function backoffFor(attempts: number, base: number): number {
  return Math.min(base * 2 ** Math.max(0, attempts - 1), MAX_BACKOFF_MS)
}

/**
 * Rows this relay may take right now: undelivered, not claimed by a relay that
 * is still alive, past their backoff, and not dead.
 *
 * `attempts` is counted at the CLAIM, so a relay that dies mid-handoff spends
 * one — which is what makes the cap a bound on *this row is stuck* rather than
 * on *this row failed*, and it is the reason the two OR groups cannot be
 * folded: a stale claim and an elapsed backoff are two different ways a row
 * became available again.
 */
function owedWhere(now: Date, stale: Date, maxAttempts: number, heldBefore: string | null): Record<string, unknown> {
  return {
    deliveredAt: null,
    ...(maxAttempts > 0 ? { attempts: { lt: maxAttempts } } : {}),
    ...(heldBefore ? { createdAt: { gt: heldBefore } } : {}),
    AND: [
      { OR: [{ claimedAt:     null }, { claimedAt:     { lt:  stale } }] },
      { OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now   } }] },
    ],
  }
}

/**
 * Rows created at or before this instant are HELD (`FJS-D665`) — at, since a row
 * the copy holds can share the stamp's millisecond. The database came out
 * of a backup taken then, and a row it recorded as undelivered may have been
 * delivered after the backup and before whatever the restore replaced. A mail,
 * webhook or charge sent twice cannot be taken back, so such a row waits for an
 * operator to `release()` or `drop()` it rather than for the relay.
 */
function heldBefore(db: OutboxClient): string | null {
  return '$backupStamp' in db ? db.$backupStamp!()?.takenAt ?? null : null
}

interface JobDispatcher {
  dispatch(name: string, data: unknown, opts: Record<string, unknown>): Promise<string>
}

/**
 * One pass: claim what is owed, hand it to the queue, mark it delivered.
 *
 * **At-least-once, and no version of this is not.** The queue is a different
 * SQLite file, so the insert there and the delivery mark here cannot be one
 * transaction; a crash between them replays. The replay is a no-op rather than
 * duplicate work because the dispatch states the outbox row's id and caravan
 * treats a taken primary key as work already queued. The id is NAMESPACED
 * (`occurrenceKey('outbox', id)`): the jobs table is shared with every id a
 * caller states on a dispatch of their own, and a bare row id meant outbox row
 * 7 and a caller's `7` were one primary key, so whichever arrived second was
 * silently treated as already done. That leaves exactly one
 * hole, a handler that runs, crashes the process before caravan marks the job
 * done, and is retried by the queue. That is the queue's own retry contract,
 * so a handler must be idempotent either way.
 */
export async function deliverOutbox(
  app:  App,
  opts: DeliverOptions = {}
): Promise<DeliverResult> {
  const jobs = ('jobs' in app ? app.jobs : undefined) as unknown as JobDispatcher | undefined
  if (typeof jobs?.dispatch !== 'function') return { delivered: 0, failed: 0 }

  // A named client is the post-commit kick: the call already knows which
  // database it wrote the row through, so there is nothing to walk. Under
  // `strategy database` this is the difference between one query and a scan of
  // the whole registry on every committed call that enqueued anything.
  if (opts.db) return deliverFrom(opts.db as OutboxClient, jobs, opts.tenant ?? null, opts)

  const total: DeliverResult = { delivered: 0, failed: 0 }
  const each  = await forEachOutboxDatabase(app, (db, tenant) => deliverFrom(db, jobs, tenant, opts))
  for (const one of each) {
    total.delivered += one.delivered
    total.failed    += one.failed
  }
  return total
}

/** One pass over one database. */
async function deliverFrom(
  db:     OutboxClient,
  jobs:   JobDispatcher,
  tenant: string | null,
  opts:   DeliverOptions,
): Promise<DeliverResult> {
  const batch   = opts.batch          ?? 50
  const timeout = opts.claimTimeoutMs ?? 30_000
  const maxTry  = opts.maxAttempts    ?? DEFAULT_MAX_ATTEMPTS
  const base    = opts.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS

  const table  = outboxTable(db)
  const shared = sharedByTenants(db)
  const meta   = requestMeta()
  const own    = meta && writtenIn.get(meta)
  const now    = new Date()
  const stale  = new Date(now.getTime() - timeout)

  const owed = await table.findMany({
    where:   owedWhere(now, stale, maxTry, heldBefore(db)),
    orderBy: { createdAt: 'asc' },
    limit:   batch,
  })

  let delivered = 0
  let failed    = 0

  for (const row of owed) {
    // Compare-and-set on the claim we read. Two relays over one database — two
    // app processes, or a sweep overlapping a post-commit kick — both see the
    // row, and only the one whose UPDATE matches takes it. `attempts` is half of
    // it: a relay that took the row and failed has put `claimedAt` back to null.
    const claimed = await table.updateMany({
      where: { id: row.id, deliveredAt: null, claimedAt: row.claimedAt, attempts: row.attempts },
      data:  { claimedAt: now, attempts: row.attempts + 1 },
    })
    if (claimed.count !== 1) continue

    try {
      // The tenant travels with the work, because the handler's own writes go
      // back to the database this row came out of. Under `strategy database`
      // that is a different FILE, so a dispatch that named no tenant would run
      // the effect against the app's own — which is nobody's.
      // Under `strategy row` the database is every tenant's, so the row says
      // which: without it a swept delivery of the app's own work ran in no
      // tenant and its handler read nothing (`FJS-2508`).
      // And only the row: `tenant` there is the kicking call's, which answered
      // for work recorded in none. Null is stated, for the delegate's reason.
      const forTenant = row.tenantId ?? (shared ? null : tenant)
      await jobs.dispatch(row.job, row.payload, {
        id:    occurrenceKey('outbox', row.id),
        actor: row.actorId,
        // Stated even when null, or the relay's own scope would answer.
        delegate: row.delegateId ?? null,
        support:  row.support ?? null,
        ...(forTenant !== null || shared ? { tenant: forTenant } : {}),
        // The kick runs inside one request and takes every request's rows, so
        // the scope's id is right for the rows that request wrote and no other.
        ...(own?.has(row.id) ? {} : { correlationId: null }),
      })
      await table.update({ where: { id: row.id }, data: { deliveredAt: new Date() } })
      delivered++
    } catch (err) {
      // Release the claim so the next pass is not waiting out the stale-claim
      // timeout, and put the row's next attempt far enough out that a queue
      // which is refusing is not asked again on every tick. `attempts` is
      // already counted and stays counted: past `maxAttempts` the row simply
      // stops matching `owedWhere`, which is the whole of what dead means.
      failed++
      await table.update({
        where: { id: row.id },
        data:  {
          claimedAt:     null,
          nextAttemptAt: new Date(now.getTime() + backoffFor(row.attempts + 1, base)),
          lastError:     (err as Error)?.message ?? String(err),
        },
      })
    }
  }

  return { delivered, failed }
}

/** Drop delivered rows past their retention. They are kept for inspection. */
export async function sweepOutbox(app: App, retentionMs: number): Promise<number> {
  const before = new Date(Date.now() - retentionMs)
  const each   = await forEachOutboxDatabase(app, db => sweepFrom(db, before))
  return each.reduce((n, one) => n + one, 0)
}

async function sweepFrom(db: OutboxClient, before: Date): Promise<number> {
  const removed = await outboxTable(db).removeMany({
    where: { deliveredAt: { lt: before, not: null } },
  })
  return removed.count
}

/**
 * Refuse a shape the relay cannot resolve, at boot.
 *
 * The relay's own pass logs and continues — an intermittent database error is
 * not a reason to take the process down — so a misconfiguration discovered
 * there would be one line in a log and a queue that never drains. This is the
 * same question asked where it can still be a refusal.
 *
 * It does NOT open a tenant, because the answer does not need one: what cannot
 * be resolved is an app declaring the model in two places, which is decidable
 * from `app.db` and the presence of a registry. Walking anyway meant a boot
 * that opened every tenant database an app has.
 */
export async function assertOutboxShape(app: App): Promise<void> {
  assertOneOutboxHome(app)
}

export interface OutboxCounts {
  /** Owed and still to be tried. */
  pending: number
  /** Past `maxAttempts`: still here, with its `lastError`, and untouched. */
  dead:    number
  /** Older than the backup a restored database came out of; waits for an operator. */
  held:    number
}

/** Rows owed, across every database this app writes them to. */
export async function pendingOutbox(app: App, opts: DeliverOptions = {}): Promise<number> {
  return (await outboxCounts(app, opts)).pending
}

/**
 * What the table holds, in one walk.
 *
 * Two counts and not one, because a dead row is owed forever and would keep
 * `pending` off zero for the life of the app — which is the number a readiness
 * probe and an operator both read as *the relay is behind*. Dead is DERIVED
 * from `attempts` against the cap rather than stamped on the row, so raising
 * `maxAttempts` revives every row it covers, and that is the way back.
 */
export async function outboxCounts(app: App, opts: DeliverOptions = {}): Promise<OutboxCounts> {
  const maxTry = opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS
  const each   = await forEachOutboxDatabase(app, db => countFrom(db, maxTry))

  return each.reduce<OutboxCounts>((sum, one) => ({
    pending: sum.pending + one.pending,
    dead:    sum.dead    + one.dead,
    held:    sum.held    + one.held,
  }), { pending: 0, dead: 0, held: 0 })
}

// A held row is counted as held whatever its attempts, so the three numbers
// partition the undelivered rows.
async function countFrom(db: OutboxClient, maxTry: number): Promise<OutboxCounts> {
  const table  = outboxTable(db)
  const before = heldBefore(db)
  const fresh  = before ? { createdAt: { gt: before } } : {}
  const owed   = await table.count({ where: { deliveredAt: null } })
  const held   = before ? await table.count({ where: { deliveredAt: null, createdAt: { lte: before } } }) : 0
  const dead   = maxTry > 0
    ? await table.count({ where: { deliveredAt: null, attempts: { gte: maxTry }, ...fresh } })
    : 0
  return { pending: owed - dead - held, dead, held }
}

// ─── after a restore ──────────────────────────────────────────────────────────

/**
 * Every held row, across every database the relay walks, with the tenant it
 * belongs to — what an operator reads before choosing to release or drop.
 */
export async function heldOutbox(app: App): Promise<Array<OutboxRow & { tenant: string | null }>> {
  const each = await forEachOutboxDatabase(app, async (db, tenant) => {
    const before = heldBefore(db)
    if (!before) return []
    const rows = await outboxTable(db).findMany({
      where:   { deliveredAt: null, createdAt: { lte: before } },
      orderBy: { createdAt: 'asc' },
    })
    return rows.map(r => ({ ...r, tenant }))
  })
  return each.flat()
}

/**
 * Hand every held row back to the relay: the operator has checked that none of
 * them reached the outside world. Answers how many were released.
 */
export async function releaseOutbox(app: App): Promise<number> {
  const each = await forEachOutboxDatabase(app, async db => {
    const before = heldBefore(db)
    if (!before) return 0
    const n = await outboxTable(db).count({ where: { deliveredAt: null, createdAt: { lte: before } } })
    db.$clearBackupStamp!()
    return n
  })
  return each.reduce((n, one) => n + one, 0)
}

/**
 * Delete held rows the operator knows were delivered — those named by `ids`,
 * or all of them. Dropping all of them settles the restore; dropping some
 * leaves the rest held for a `release()`. Answers how many went.
 */
export async function dropOutbox(app: App, ids?: string[]): Promise<number> {
  const each = await forEachOutboxDatabase(app, async db => {
    const before = heldBefore(db)
    if (!before) return 0
    const { count } = await outboxTable(db).removeMany({
      where: { deliveredAt: null, createdAt: { lte: before }, ...(ids ? { id: ids } : {}) },
    })
    if (!ids) db.$clearBackupStamp!()
    return count
  })
  return each.reduce((n, one) => n + one, 0)
}

/**
 * Everything one tick of the relay does, over ONE walk of the databases.
 *
 * Deliver, sweep and count were three exported functions and the plugin called
 * all three, so a tenanted app resolved its whole registry three times per
 * pass. They stay three functions because an operator legitimately asks for one
 * of them; the relay asks for a PASS, which is one traversal.
 */
export async function outboxPass(
  app:         App,
  opts:        DeliverOptions = {},
  retentionMs: number = 0,
): Promise<DeliverResult & OutboxCounts> {
  const jobs   = ('jobs' in app ? app.jobs : undefined) as unknown as JobDispatcher | undefined
  const maxTry = opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS
  const before = new Date(Date.now() - retentionMs)

  const each = await forEachOutboxDatabase(app, async (db, tenant) => {
    const sent = typeof jobs?.dispatch === 'function'
      ? await deliverFrom(db, jobs, tenant, opts)
      : { delivered: 0, failed: 0 }
    if (retentionMs > 0) await sweepFrom(db, before)
    // After the delivery, so it counts what this pass could not take rather
    // than what it was about to.
    return { ...sent, ...await countFrom(db, maxTry) }
  })

  return each.reduce((sum, one) => ({
    delivered: sum.delivered + one.delivered,
    failed:    sum.failed    + one.failed,
    pending:   sum.pending   + one.pending,
    dead:      sum.dead      + one.dead,
    held:      sum.held      + one.held,
  }), { delivered: 0, failed: 0, pending: 0, dead: 0, held: 0 })
}

// ─── What the plugin claims ───────────────────────────────────────────────────

/** `app.outbox`. Present only when `app.configure(outbox())` installed it. */
export interface OutboxApi extends OutboxRelay {
  /**
   * Write the row `ctx.enqueue` names, on the call's own connection. The verb
   * is the context's and the table is this battery's, so the core reaches the
   * write through the slot rather than importing it.
   */
  enqueue(ctx: ServiceContext, job: EnqueueRef, data: unknown, opts?: EnqueueOptions): Promise<string>
  /**
   * The same row for a writer with no call — a job or receiver inside
   * `app.withDb(db => db.$transaction(tx => …))`. `db` is the transaction's
   * client; kick `deliver({ db, tenant })` after it commits for latency.
   */
  enqueueOn(db: unknown, job: EnqueueRef, data: unknown, opts?: EnqueueOnOptions): Promise<string>
  /** Run one delivery pass now. The relay's own timer calls this. */
  deliver(opts?: DeliverOptions): Promise<DeliverResult>
  /** Drop delivered rows past their retention. Answers how many went. */
  sweep(retentionMs?: number): Promise<number>
  /** How many rows are still owed. For a health endpoint, and for tests. */
  pending(): Promise<number>
  /** Owed and dead, separately — what `/metrics` reports. */
  counts(): Promise<OutboxCounts>
  /**
   * One tick of the relay: deliver, sweep, and refresh what `/metrics` and the
   * health check answer — all over ONE walk of the databases.
   *
   * `deliver()` is the narrower verb and refreshes no count, deliberately: a
   * metrics source must be synchronous, so those numbers are as of the last
   * PASS. This is the unit the timer runs, reachable by hand because otherwise
   * nothing but the clock can produce the state those two surfaces report.
   */
  pass(): Promise<DeliverResult & OutboxCounts>
  /** The rows a restore left held (`FJS-D665`), each with its tenant. */
  held(): Promise<Array<OutboxRow & { tenant: string | null }>>
  /** Send every held row: none of them reached the outside world. */
  release(): Promise<number>
  /** Delete held rows that were delivered — `ids`, or all of them. */
  drop(ids?: string[]): Promise<number>
}

// ─── The shipped schema fragment ──────────────────────────────────────────────

/**
 * `db/outbox.lite`, for an app that assembles its schema as ONE STRING in
 * memory rather than importing the file from `schema.lite`.
 *
 * The same two ways in that `@frontierjs/auth` offers, and for the same reason:
 * `fli outbox:install` writes an `import` line into the app's own schema, and
 * this is what an app building the text itself calls instead. Same bytes both
 * ways — a hand copy is what drifts.
 *
 * `database` retargets `@@db(main)`, which is what `import … into <db>` does on
 * the other path. Anchored to the line: the file discusses the attribute in its
 * own header, and a bare substring replace rewrites that prose too.
 */
export function outboxSchemaFragment(database = 'main'): string {
  const text = readFileSync(new URL('../../../db/outbox.lite', import.meta.url), 'utf8')
  return database === 'main'
    ? text
    : text.replace(/^([ \t]*)@@db\(main\)/gm, `$1@@db(${database})`)
}

// The battery fills its own slot (`FJS-D640`); augment, never redeclare `App.outbox`.
declare module '../../core/app.ts' {
  interface AppOutbox extends OutboxApi {}
}
