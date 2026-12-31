// src/db.ts
// SQLite schema, migrations, and prepared statements for Caravan.
// Uses bun:sqlite directly — zero external dependencies.

import { Database } from 'bun:sqlite'
import type { JobRecord, CaravanStats, QueueStats } from './types.ts'

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS jobs (
    id            TEXT    PRIMARY KEY,
    queue         TEXT    NOT NULL DEFAULT 'default',
    name          TEXT    NOT NULL,
    data          TEXT    NOT NULL,
    status        TEXT    NOT NULL DEFAULT 'pending',
    priority      INTEGER NOT NULL DEFAULT 0,
    attempts      INTEGER NOT NULL DEFAULT 0,
    max_attempts  INTEGER NOT NULL DEFAULT 3,
    retry_delay   TEXT,
    -- NOT column-level UNIQUE. See jobs_unique_live below: a dedup key is
    -- unique among LIVE jobs, not for the life of the table.
    unique_key    TEXT,
    run_at        INTEGER NOT NULL,
    started_at    INTEGER,
    finished_at   INTEGER,
    error         TEXT,
    created_at    INTEGER NOT NULL,
    -- WHO asked for this work. The id of the principal in scope at dispatch,
    -- NULL when nobody was — a cron fire, a boot-time enqueue, standalone use.
    -- An id rather than a session: the standing is re-resolved when the job
    -- runs, so a caller demoted in between is graded at what they hold then.
    actor_id      TEXT,
    -- WHICH BOT was acting for that person, NULL when none was. Re-resolved with
    -- the actor when the job runs, so the work goes through only where both may
    -- do it.
    delegate_id   TEXT,
    support       TEXT,
    -- WHICH REQUEST asked for this work. Third sibling of actor_id and
    -- tenant_id and the same lifecycle: resolved at dispatch, carried on the
    -- row, read back when the job runs. Without it a job dispatched inside a
    -- request could not be joined to it in a log or a trace -- the two halves
    -- of one unit of work, and no id in common.
    correlation_id TEXT,
    -- WHICH TENANT the work is for, where the app declares tenancy. Resolved
    -- at dispatch and re-bound when the job runs, so a handler reaches the same
    -- rows the request that asked for it could. NULL is honest and common: an
    -- app with no tenancy, and work that is the app's own.
    --
    -- A tenant is stored where a session deliberately is not, and the two are
    -- not the same kind of thing. This is a pointer to a set of rows; the
    -- standing that decides what may be done with them is still re-resolved
    -- from actor_id when the job runs.
    tenant_id     TEXT,
    -- WHICH Caravan instance is executing this row. Written by the claim,
    -- cleared when the row leaves 'running'. Recovery cannot tell a crashed
    -- process's job from a live one's without it, and one jobs.db is trivially
    -- opened twice — two replicas, a web process beside a worker one.
    owner_id      TEXT,
    -- How far along the CURRENT attempt is, 0 to 1, as the handler last said.
    -- NULL until it says, and cleared by every claim so a retry does not open
    -- showing the failed attempt's number.
    progress      REAL
  );

  -- One row per Caravan instance that has started, with the last time it said
  -- so. This is what makes 'running' decidable across processes: a row whose
  -- owner is heartbeating belongs to somebody still executing it, and a row
  -- whose owner has gone quiet past the lease is work nothing is doing.
  CREATE TABLE IF NOT EXISTS job_owners (
    id         TEXT    PRIMARY KEY,
    started_at INTEGER NOT NULL,
    seen_at    INTEGER NOT NULL
  );

  -- An attempt whose row has left 'running' while its handler still executes:
  -- cancelled or timed out, and nothing in JavaScript stops a promise. The job
  -- row cannot carry it, because a retry or another claim overwrites the owner.
  -- Deleted when the handler returns; an instance that dies takes its rows with
  -- it. drain() counts these beside the running rows.
  CREATE TABLE IF NOT EXISTS job_orphans (
    job_id     TEXT    NOT NULL,
    owner_id   TEXT    NOT NULL,
    started_at INTEGER NOT NULL,
    queue      TEXT    NOT NULL,
    PRIMARY KEY (job_id, owner_id, started_at)
  );

  -- Recovery sweeps running rows by owner, every lease period.
  CREATE INDEX IF NOT EXISTS jobs_owner
    ON jobs(owner_id) WHERE status = 'running';

  -- Primary polling index: queue + status + priority + run_at
  CREATE INDEX IF NOT EXISTS jobs_poll
    ON jobs(queue, status, priority DESC, run_at);

  -- Status, then recency. The second column is what an admin list needs: a
  -- filtered list is WHERE status = ? ORDER BY created_at DESC LIMIT 50, and
  -- with an index on status alone SQLite prefers jobs_created and walks the
  -- whole table looking for rows a rare status has none of — status=running
  -- with nothing running took 353ms over 1M rows. An equality seek is a prefix
  -- match, so oldestRunning and the cleanup sweep keep the plan they had.
  CREATE INDEX IF NOT EXISTS jobs_status_created
    ON jobs(status, created_at DESC);

  -- Queue, then recency. jobs_poll already leads with queue, but its second
  -- column is status, so a queue-filtered list seeks the queue and then sorts
  -- every row in it: 263ms for a queue holding a third of 1M rows. The three
  -- list indexes are what make the admin list flat rather than fast-for-the-
  -- shape-you-happened-to-ask. They cost about 18MB per million rows each and
  -- one B-tree insert per dispatch, which is the right way round for a table
  -- read by a person during an incident and written at single-digit rows/s.
  CREATE INDEX IF NOT EXISTS jobs_queue_created
    ON jobs(queue, created_at DESC);

  -- The jobs one request dispatched, by the correlation id stamped at dispatch.
  -- It is how a caller that holds a request open — the MCP surface's await,
  -- FJS-D406 — finds the work it started without anything declaring it. Partial,
  -- so work dispatched outside any request adds nothing to it.
  CREATE INDEX IF NOT EXISTS jobs_correlation
    ON jobs(correlation_id, created_at) WHERE correlation_id IS NOT NULL;

  -- Recency, for the unfiltered admin list — the default view. Without it the
  -- ORDER BY is a full scan plus a temp b-tree: 680ms over 1M rows for a page
  -- of 50, on a screen somebody opens because something is already wrong.
  CREATE INDEX IF NOT EXISTS jobs_created
    ON jobs(created_at DESC);

  -- Strictly narrower than jobs_status_created and covering nothing it does
  -- not. Dropped rather than kept: an index costs every insert and every claim.
  DROP INDEX IF EXISTS jobs_status;

  -- Deduplication. A 'unique' key means "do not queue this twice AT ONCE" —
  -- it is a lock on work in flight, not an idempotency key for all time. The
  -- column used to carry a plain UNIQUE constraint, which said the opposite,
  -- and the two halves disagreed:
  --
  --   • dispatch() looked for a PENDING job with the key and, finding none,
  --     inserted — straight into the table-wide constraint the moment the
  --     first job had finished:
  --       500 GeneralError: UNIQUE constraint failed: jobs.unique_key
  --   • making the lookup match ANY status fixed that and broke the other side:
  --     a key derived from a row id ('courier-book:4') silently matched a job
  --     from a deleted order whose id SQLite had reused, and the new work never
  --     ran. Nothing failed; a courier was simply never booked.
  --
  -- A partial unique index says what was meant. Terminal jobs keep their key
  -- for inspection and stop blocking new work. Both halves were found in one
  -- afternoon by example/'s courier booking, 2026-08-06.
  CREATE UNIQUE INDEX IF NOT EXISTS jobs_unique_live
    ON jobs(unique_key) WHERE unique_key IS NOT NULL AND status IN ('pending', 'running');

  -- A queue that is PAUSED, one row while it is. In the file rather than in a
  -- worker, because one jobs.db is opened by every instance of the app: a pause
  -- held in memory stops the replica it was issued to and the other one goes on
  -- claiming. And it outlives a restart, which is the case an operator reaches
  -- for it in -- a crash loop the pause was meant to stop must not lift it.
  --
  -- Named for what it holds, not 'queues'. The SET of queues is derived from
  -- configuration, job files and dispatch (FJS-D198) and a table called queues
  -- would read as a second declaration of it.
  --
  -- The queue '*' is every queue, including one first named after the pause. A
  -- process outside the app cannot enumerate the set -- part of it lives in job
  -- files only the app imports -- so a pause that listed queues would let a cron
  -- whose queue has never held a row go on running.
  --
  -- holder is what may lift a pause that is not an operator's own (FJS-D262): a
  -- resume that states a holder deletes only a row carrying it, so a deploy
  -- lifting its pause cannot lift the one an operator put on a queue before it.
  CREATE TABLE IF NOT EXISTS queue_pauses (
    queue      TEXT    PRIMARY KEY,
    paused_at  INTEGER NOT NULL,
    actor_id   TEXT,
    reason     TEXT,
    holder     TEXT
  );

  -- Every operator verb run against a queue, append-only. The pause row says
  -- who is holding a queue NOW and is deleted by the resume; this is what is
  -- left of it afterwards, which is the question an incident review asks.
  CREATE TABLE IF NOT EXISTS queue_events (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    queue      TEXT    NOT NULL,
    verb       TEXT    NOT NULL,
    actor_id   TEXT,
    at         INTEGER NOT NULL,
    detail     TEXT
  );
  CREATE INDEX IF NOT EXISTS queue_events_queue
    ON queue_events(queue, at DESC);

  -- Lookup index for the dedup check and for admin queries by key.
  CREATE INDEX IF NOT EXISTS jobs_unique_key
    ON jobs(unique_key) WHERE unique_key IS NOT NULL;
`

/**
 * Did this throw come from inserting a row whose primary key is taken?
 *
 * `dispatch({ id })` states an id to make a retried handoff a no-op, and two
 * processes retrying at once both read nothing before inserting — so the key
 * is what decides, and this is how that answer is told apart from a real
 * failure. Matched on the message because bun:sqlite surfaces the constraint
 * name there and nowhere else.
 */
export function isPrimaryKeyCollision(err: unknown): boolean {
  const message = (err as { message?: string } | null)?.message ?? ''
  return /UNIQUE constraint failed: jobs\.id/i.test(message)
}

/**
 * Did this throw come from the partial unique index on `unique_key`?
 *
 * `dispatch({ unique })` reads `findByUniqueKey` and then inserts, which is
 * check-then-act across processes: two of them read nothing and both insert,
 * and the loser used to surface a raw `UNIQUE constraint failed` out of an
 * HTTP request — a 500 under exactly the shape the option exists to make safe.
 * The index is what decides, so the loser asks it who won.
 */
export function isUniqueKeyCollision(err: unknown): boolean {
  const message = (err as { message?: string } | null)?.message ?? ''
  return /UNIQUE constraint failed: jobs\.unique_key/i.test(message)
}

/**
 * Run a statement that another process's lock can refuse, retrying briefly.
 *
 * SQLite does not invoke the busy handler for a journal-mode change or for the
 * schema-creation block, so `busy_timeout` covers neither: four processes
 * opening a jobs.db that does not exist yet — a fresh volume, first boot, the
 * deployment this package advertises — threw `database is locked` on 36 of 40
 * starts. Bounded and short: a lock held longer than this is a different
 * problem and is worth surfacing rather than waiting out.
 */
function withOpenRetry(label: string, fn: () => void): void {
  const deadline = Date.now() + 2_000
  for (;;) {
    try { fn(); return } catch (err) {
      const message = (err as { message?: string } | null)?.message ?? ''
      if (!/locked|busy/i.test(message) || Date.now() >= deadline)
        throw new Error(`[Caravan] ${label}: ${message}`, { cause: err })
      Bun.sleepSync(5 + Math.floor(Math.random() * 20))
    }
  }
}

export function openDb(
  path: string,
  busyTimeout = 5000,
  synchronous: 'NORMAL' | 'FULL' = 'NORMAL',
): Database {
  const db = new Database(path, { create: true })

  // Refused rather than coerced: `Number('5s') || 0` is zero, which is SQLite's
  // *fail immediately* — so a typo would silently buy the opposite of what it
  // asked for, on the one database every process in the app writes.
  // The ceiling is the pragma's own: it holds a 32-bit int, and a larger number
  // wraps to that same zero.
  if (!Number.isInteger(busyTimeout) || busyTimeout < 0 || busyTimeout > 2_147_483_647)
    throw new Error(`[Caravan] busyTimeout must be a whole number of milliseconds (0 to 2147483647), got ${JSON.stringify(busyTimeout)}`)
  // Refused for the same reason: reading 'full' as NORMAL drops the durability
  // it asked for without a word.
  if (synchronous !== 'NORMAL' && synchronous !== 'FULL')
    throw new Error(`[Caravan] synchronous must be 'NORMAL' or 'FULL', got ${JSON.stringify(synchronous)}`)
  // Set first, because it is connection-local and takes no lock, and because
  // everything below it is what a second process can be holding.
  //
  // A jobs database is shared by construction, so the wait is the normal case.
  // Configurable because the two callers want different answers: a worker
  // draining a batch can afford to wait, an API dispatching a job cannot
  // (`FJS-569` — and the wait blocks this process's event loop while it runs).
  db.exec(`PRAGMA busy_timeout = ${busyTimeout}`)

  // BEFORE the WAL switch, and that ordering is the whole of whether it works.
  // Going from `none` to `incremental` needs a rewrite SQLite will only do on a
  // database with nothing in it yet, and it reports success either way — set
  // after the mode change it reads back as 2 on this connection and 0 on the
  // next open, so the sweep's reclaim is a silent no-op for the life of the
  // file. Measured both orders.
  //
  // A database that already exists keeps its setting and its size: changing it
  // means a full VACUUM, which takes a lock and a second copy of the file, and
  // is the operator's call. The value is bounded anyway — the freelist is
  // reused by the next million jobs, so this is only about a queue that has
  // permanently shrunk.
  //
  // The mode is READ first and written only over `none`. The assignment is a
  // write transaction even on a file already in that mode, so a second process
  // opening beside a writer waited out `busyTimeout` and threw `database is
  // locked` out of a `stats()`. And FULL to INCREMENTAL is the one change
  // SQLite makes in place, which took a file that shrank itself off an operator
  // who had chosen it. Over `none` it takes only on an empty database.
  withOpenRetry('could not set auto_vacuum on the jobs database', () => {
    const mode = db.query<{ auto_vacuum: number }, []>('PRAGMA auto_vacuum').get()
    if (!mode?.auto_vacuum) db.exec('PRAGMA auto_vacuum = INCREMENTAL')
  })

  // WAL mode — readers don't block writers, better concurrent performance.
  //
  // The READ is inside the retry as well as the change: on a database another
  // process is mid-mode-change on, asking what the mode is throws the same
  // `database is locked` that setting it does.
  withOpenRetry('could not put the jobs database into WAL mode', () => {
    const mode = db.query<{ journal_mode: string }, []>('PRAGMA journal_mode').get()
    if (mode?.journal_mode?.toLowerCase() !== 'wal') db.exec('PRAGMA journal_mode = WAL')
  })
  db.exec('PRAGMA foreign_keys = ON')
  // WAL + NORMAL fsyncs at a checkpoint rather than at every commit: a dispatch
  // from an HTTP handler costs a fraction of a millisecond instead of 3ms, and
  // 2000 inserts take 136ms instead of 5913ms. What it trades is durability
  // across a POWER LOSS — not a process crash, which WAL survives either way —
  // where the last committed transactions can be lost. That is the right trade
  // for a queue: a lost claim is a running row whose owner never heartbeats
  // again, which the lease sweep already recovers by design. FULL is the option
  // for a deployment that would rather pay the fsync.
  db.exec(`PRAGMA synchronous = ${synchronous}`)

  // The whole schema step under one retry, for the same reason: N processes
  // reaching `CREATE … IF NOT EXISTS` on a file none of them has finished
  // creating is the same race, and the reads that decide the migration are
  // refused by the same lock.
  withOpenRetry('could not create the jobs schema', () => {
    migrateUniqueKey(db)
    // Before SCHEMA, not after: SCHEMA declares an index over `owner_id`, and on
    // a jobs table created before that column existed the index is a hard error
    // naming a column the same statement never adds.
    addColumn(db, 'actor_id')
    addColumn(db, 'delegate_id')
    addColumn(db, 'support')
    addColumn(db, 'correlation_id')
    addColumn(db, 'tenant_id')
    addColumn(db, 'owner_id')
    addColumn(db, 'progress', 'REAL')
    db.exec(SCHEMA)
  })

  return db
}

/**
 * Add a nullable TEXT column to a jobs table created before it existed.
 *
 * `CREATE TABLE IF NOT EXISTS` leaves an existing table exactly as it was, so
 * without this every dispatch against an old jobs.db fails on an unknown
 * column. Unlike the unique_key rebuild this is a plain ADD COLUMN — nullable
 * with no default, which SQLite appends in place.
 *
 * What NULL means differs per column and both readings are the honest one.
 * `actor_id`: nothing recorded who asked, so the job runs as the app itself.
 * `delegate_id`: nobody was acting for the actor.
 * `support`: no support episode was running, or none was recorded.
 * `tenant_id`: nothing recorded which tenant, which is every app that declares
 * no tenancy and every job that is the app's own work.
 * `owner_id`: nothing recorded which process is executing it, so a running row
 * carrying NULL is reclaimed by the first instance that sweeps — the same
 * answer this package gave before owners existed.
 */
function addColumn(db: Database, name: string, type: 'TEXT' | 'REAL' = 'TEXT'): void {
  const cols = db.query<{ name: string }, []>(`PRAGMA table_info(jobs)`).all()
  // No table at all — this is a fresh database and SCHEMA creates it with the
  // column already in it.
  if (cols.length === 0) return
  if (cols.some(c => c.name === name)) return
  // The read above is check-then-act across processes: the replicas of one
  // deploy open the same older file together and all find the column missing.
  // The loser is told the column is there, which is what it was asking for.
  try { db.exec(`ALTER TABLE jobs ADD COLUMN ${name} ${type}`) } catch (err) {
    if (!/duplicate column name/i.test((err as { message?: string } | null)?.message ?? '')) throw err
  }
}

/**
 * Drop the table-wide UNIQUE on `unique_key` from a database created before
 * 2026-08-06.
 *
 * `CREATE TABLE IF NOT EXISTS` does nothing to a table that already exists, so
 * an existing jobs.db would keep the old constraint and keep 500-ing on a
 * repeat dispatch — with a schema that no longer explains why. SQLite cannot
 * drop a column constraint, so this is the standard rebuild: new table, copy,
 * drop, rename, in one transaction.
 *
 * Cheap to skip: one sqlite_master read, and the string it looks for cannot
 * appear in the current schema.
 */
function migrateUniqueKey(db: Database): void {
  const isOld = () => {
    const row = db.query<{ sql: string }, []>(
      `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'jobs'`
    ).get()
    return !!row?.sql && /unique_key\s+TEXT\s+UNIQUE/i.test(row.sql)
  }
  if (!isOld()) return

  // IMMEDIATE, and asked again under the lock: a process that waited here for
  // another one's rebuild would otherwise rebuild the finished table a second
  // time, dropping every column added since and whatever they already held.
  db.exec('BEGIN IMMEDIATE')
  try {
    if (!isOld()) { db.exec('ROLLBACK'); return }
    db.exec(`
      CREATE TABLE jobs_new (
        id            TEXT    PRIMARY KEY,
        queue         TEXT    NOT NULL DEFAULT 'default',
        name          TEXT    NOT NULL,
        data          TEXT    NOT NULL,
        status        TEXT    NOT NULL DEFAULT 'pending',
        priority      INTEGER NOT NULL DEFAULT 0,
        attempts      INTEGER NOT NULL DEFAULT 0,
        max_attempts  INTEGER NOT NULL DEFAULT 3,
        retry_delay   TEXT,
        unique_key    TEXT,
        run_at        INTEGER NOT NULL,
        started_at    INTEGER,
        finished_at   INTEGER,
        error         TEXT,
        created_at    INTEGER NOT NULL
      );
      INSERT INTO jobs_new SELECT
        id, queue, name, data, status, priority, attempts, max_attempts,
        retry_delay, unique_key, run_at, started_at, finished_at, error, created_at
      FROM jobs;
      DROP TABLE jobs;
      ALTER TABLE jobs_new RENAME TO jobs;
    `)
    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
}

// ─── Prepared statement wrappers ──────────────────────────────────────────────

// Bun 1.3+ requires named bind params to be passed with their SQL prefix
// (e.g. `{ $id: x }` not `{ id: x }`). To keep call sites readable, we wrap
// each prepared statement so callers can still pass plain-keyed objects.

type BindObject = Record<string, unknown>

function prefixKeys(params: BindObject): BindObject {
  const out: BindObject = {}
  for (const k in params) out['$' + k] = params[k]
  return out
}

interface WrappedStatement<R, P extends BindObject> {
  run(params: P): { changes: number; lastInsertRowid: number | bigint }
  get(params: P): R | null
  all(params?: P): R[]
}

// bun-types declares run/get/all as taking only positional bindings, so a
// named-parameter object is rejected at compile time even though bun:sqlite
// accepts it at runtime. Narrow the gap in one place rather than at each call.
interface NamedBindStatement {
  run(params: BindObject): { changes: number; lastInsertRowid: number | bigint }
  get(params: BindObject): unknown
  all(params?: BindObject): unknown[]
}

function wrap<R, P extends BindObject>(
  stmt: ReturnType<Database['prepare']>
): WrappedStatement<R, P> {
  const s = stmt as unknown as NamedBindStatement
  return {
    run: (p) => s.run(prefixKeys(p)),
    get: (p) => (s.get(prefixKeys(p)) as R | null) ?? null,
    all: (p) => (p ? s.all(prefixKeys(p)) : s.all()) as R[],
  }
}

/**
 * One batch of the cleanup sweep. Measured rather than round: at 1 000 the
 * per-pass overhead dominates (550ms longest lock hold, 10.1s total over 1M
 * rows) and at 50 000 the subselect costs more than the batch saves (1338ms,
 * 14.4s). The middle is 249ms and 5.3s — the shape is not monotonic, so this is
 * a number to re-measure and not one to reason about.
 */
export const CLEANUP_BATCH = 10_000

/**
 * The statements whose QUERY PLAN is the thing that must not regress.
 *
 * Held here, and prepared from here, because `EXPLAIN QUERY PLAN` needs the
 * text: a prepared statement stringifies with its parameters expanded to their
 * last bound values, so `status = ?` comes back as `status = NULL` and plans
 * the opposite way. A test that copied these strings instead would grade
 * SQLite rather than this module, and would keep passing after the module
 * changed.
 */
export const PLANNED = {
  // No WHERE. The filter this used to carry enumerated every status there is,
  // so it selected nothing out — and it steered SQLite onto the status index
  // and a temp b-tree for the grouping: at 1M rows a 1009ms scan, on a path
  // `registerMetricsSource` requires to be SYNCHRONOUS. Grouping the table
  // whole is answered from jobs_poll, which already leads with (queue, status):
  // 134ms, same rows. A status this build does not know is dropped by
  // `aggregateStats`, which is where that judgement belongs.
  stats: `
    SELECT queue, status, COUNT(*) as count
    FROM   jobs
    GROUP  BY queue, status
  `,

  // One statement per FILTER SHAPE, rather than one carrying
  // `($queue IS NULL OR queue = $queue)`.
  //
  // A statement is planned once, before anything is bound, so under the
  // combined form SQLite cannot know whether the parameter will be null and
  // must plan for the branch that matches every row — it never uses an index on
  // the column being tested. Written out, it seeks. Measured over 1M rows:
  // `status=running` with nothing running took 385ms combined and 0.1ms here,
  // and that is the first query somebody runs when work has stopped moving.
  listAll:    `SELECT * FROM jobs ORDER BY created_at DESC LIMIT $limit OFFSET $offset`,
  listQueue:  `SELECT * FROM jobs WHERE queue = $queue ORDER BY created_at DESC LIMIT $limit OFFSET $offset`,
  listStatus: `SELECT * FROM jobs WHERE status = $status ORDER BY created_at DESC LIMIT $limit OFFSET $offset`,
  listBoth:   `SELECT * FROM jobs WHERE queue = $queue AND status = $status ORDER BY created_at DESC LIMIT $limit OFFSET $offset`,

  // Every job one request dispatched, oldest first. Capped, because a request
  // that fans out is not a reason to read a table: the caller waiting on these
  // wants to know they finished, and a hundred is past what one call starts.
  byCorrelation: `SELECT * FROM jobs WHERE correlation_id = $correlation_id ORDER BY created_at LIMIT 100`,

  // One BATCH of the sweep, not the whole of it. The statement this replaced
  // deleted every expired row in one transaction, holding the write lock for
  // 11.5s over 1M rows while every dispatch and every claim in every process
  // waited on it. The caller loops until a pass changes nothing.
  cleanup: `
    DELETE FROM jobs
    WHERE id IN (
      SELECT id FROM jobs
      WHERE status IN ('done', 'dead', 'cancelled')
        AND (finished_at < $before OR finished_at IS NULL)
      LIMIT ${CLEANUP_BATCH}
    )
  `,
} as const

/**
 * Hand back pages the cleanup sweep freed, where the database can.
 *
 * A no-op unless `auto_vacuum` is INCREMENTAL, which only a database created
 * since that pragma was added will be — asked rather than assumed, because
 * `incremental_vacuum` on a database in any other mode is silently nothing and
 * the caller would have no way to tell that from a reclaim of zero pages.
 *
 * Bounded per call: this holds a write lock like any other statement, and the
 * sweep that calls it has just spent its budget being careful about exactly
 * that.
 */
export function reclaimFreePages(db: Database, pages = 1_000): void {
  const mode = db.query<{ auto_vacuum: number }, []>('PRAGMA auto_vacuum').get()
  if (mode?.auto_vacuum !== 2) return
  db.exec(`PRAGMA incremental_vacuum(${pages})`)
}

export function buildStatements(conn: Database) {

  // Every statement prepared below is kept, so `finalize` can release it.
  // bun's `close()` is `sqlite3_close_v2`, which waits for the last prepared
  // statement: with one still live it frees no file descriptor and never folds
  // the WAL into the file, and it reports success (`FJS-D172`).
  const prepared: { finalize(): void }[] = []
  const db = {
    prepare: ((sql: string) => {
      const stmt = conn.prepare(sql)
      prepared.push(stmt)
      return stmt
    }) as Database['prepare'],
  }

  /** Release every statement. The caller closes the database next. */
  const finalize = (): void => {
    for (const stmt of prepared.splice(0)) stmt.finalize()
  }

  // ── Insert ──────────────────────────────────────────────────────────────────

  const insert = wrap<void, {
    id: string; queue: string; name: string; data: string
    status: string; priority: number; max_attempts: number
    retry_delay: string | null; unique_key: string | null
    run_at: number; created_at: number; actor_id: string | null; delegate_id: string | null; support: string | null; correlation_id: string | null
    tenant_id: string | null
  }>(db.prepare(`
    INSERT INTO jobs
      (id, queue, name, data, status, priority, max_attempts, retry_delay, unique_key, run_at, created_at, actor_id, delegate_id, support, tenant_id, correlation_id)
    VALUES
      ($id, $queue, $name, $data, $status, $priority, $max_attempts, $retry_delay, $unique_key, $run_at, $created_at, $actor_id, $delegate_id, $support, $tenant_id, $correlation_id)
  `))

  // ── Claim next job (atomic — uses RETURNING to avoid race conditions) ────────
  // SQLite's BEGIN IMMEDIATE ensures only one worker claims a job at a time.

  const claimNext = wrap<JobRecord, { queue: string; now: number; owner: string }>(db.prepare(`
    UPDATE jobs SET
      status     = 'running',
      started_at = $now,
      owner_id   = $owner,
      progress   = NULL,
      attempts   = attempts + 1
    WHERE id = (
      SELECT id FROM jobs
      WHERE  queue  = $queue
        AND  status = 'pending'
        AND  run_at <= $now
        AND  NOT EXISTS (SELECT 1 FROM queue_pauses WHERE queue IN ($queue, '*'))
      ORDER BY priority DESC, run_at ASC
      LIMIT 1
    )
    RETURNING *
  `))

  // A process only claims what it can run. The handler set is a fact about
  // this process, so the name list is bound rather than compiled in, and the
  // statement is cached per list SIZE — the shape of the SQL is the only thing
  // that varies. `releaseClaim` above stays the backstop: an autoloaded handler
  // registered between the claim and the execute is still possible.
  const claimCache = new Map<number, WrappedStatement<JobRecord, BindObject>>()
  const claimNextNamed = (count: number) => {
    let stmt = claimCache.get(count)
    if (!stmt) {
      const names = Array.from({ length: count }, (_, i) => `$n${i}`).join(', ')
      stmt = wrap<JobRecord, BindObject>(db.prepare(`
        UPDATE jobs SET
          status     = 'running',
          started_at = $now,
          owner_id   = $owner,
          progress   = NULL,
          attempts   = attempts + 1
        WHERE id = (
          SELECT id FROM jobs
          WHERE  queue  = $queue
            AND  status = 'pending'
            AND  run_at <= $now
            AND  name IN (${names})
            AND  NOT EXISTS (SELECT 1 FROM queue_pauses WHERE queue IN ($queue, '*'))
          ORDER BY priority DESC, run_at ASC
          LIMIT 1
        )
        RETURNING *
      `))
      claimCache.set(count, stmt)
    }
    return stmt
  }

  // ── Mark done ───────────────────────────────────────────────────────────────
  // Guarded on 'running': cancel() can land while the attempt is in flight, and
  // an unguarded UPDATE writes 'done' over the cancellation the caller asked for.
  // `changes` is 0 when that happens — the worker reads it before announcing.
  //
  // Guarded on the OWNER for the same reason across processes: a stalled
  // instance whose lease expired has had its row reclaimed and re-run
  // elsewhere, and its late completion must not land on the attempt that
  // replaced it. `owner_id` is cleared here so a reclaim sweep never has to
  // decide anything about a row that is no longer running.

  const markDone = wrap<void, { id: string; now: number; owner: string }>(db.prepare(`
    UPDATE jobs SET
      status      = 'done',
      finished_at = $now,
      owner_id    = NULL,
      error       = NULL
    WHERE id = $id AND status = 'running' AND owner_id = $owner
  `))

  // ── Report progress ─────────────────────────────────────────────────────────
  // Same owner guard as the completion: a cancelled or reclaimed attempt that
  // goes on reporting must not write onto the row that replaced it.

  const setProgress = wrap<void, { id: string; progress: number; owner: string }>(db.prepare(`
    UPDATE jobs SET progress = $progress
    WHERE id = $id AND status = 'running' AND owner_id = $owner
  `))

  // ── Mark failed (will retry or transition to terminal 'dead' depending on caller) ─
  // Same guard, and it carries more: without it a cancelled job whose handler
  // then threw is written back to 'pending' and runs again.

  const markFailed = wrap<void, {
    id: string; status: string; run_at: number; error: string; now: number; owner: string
  }>(db.prepare(`
    UPDATE jobs SET
      status      = $status,
      finished_at = $now,
      error       = $error,
      run_at      = $run_at,
      owner_id    = NULL
    WHERE id = $id AND status = 'running' AND owner_id = $owner
  `))

  // ── Release a claim this process cannot execute ─────────────────────────────
  //
  // *I cannot do this* is not *this cannot be done*. A process with no handler
  // for a name used to mark the row terminally failed, so a web process polling
  // beside a worker one — or the old replica of a rolling deploy — destroyed
  // work the process that owns the handler was about to do. The attempt the
  // claim consumed is given back with it.

  // The attempts a stop() walks away from, counted back. The rows stay
  // 'running' for the lease to decide, since their handlers may still be going,
  // but recovery marks a last attempt dead, and a deploy that outlasted the
  // drain is not the job's failure. Only a process that died says nothing here.
  const refundAbandoned = wrap<void, { owner: string }>(db.prepare(`
    UPDATE jobs SET attempts = MAX(attempts - 1, 0)
    WHERE  owner_id = $owner AND status = 'running'
  `))

  const releaseClaim = wrap<void, { id: string; owner: string }>(db.prepare(`
    UPDATE jobs SET
      status     = 'pending',
      started_at = NULL,
      owner_id   = NULL,
      attempts   = MAX(attempts - 1, 0)
    WHERE id = $id AND status = 'running' AND owner_id = $owner
  `))

  // ── Is there anything to claim? ─────────────────────────────────────────────
  //
  // Read-only, so it takes no write lock. `_claim` opened BEGIN IMMEDIATE on
  // every poll of every queue whether or not anything was pending — 3 write
  // transactions a second per replica on one shared file, with nothing to do.

  const anyPending = wrap<{ one: number }, { queue: string; now: number }>(db.prepare(`
    SELECT 1 AS one FROM jobs
    WHERE queue = $queue AND status = 'pending' AND run_at <= $now
      AND NOT EXISTS (SELECT 1 FROM queue_pauses WHERE queue IN ($queue, '*'))
    LIMIT 1
  `))

  // ── Queue pauses ────────────────────────────────────────────────────────────
  //
  // The claim above carries the pause INSIDE its own WHERE rather than a worker
  // reading it first. A check-then-claim has a window: a claim already past the
  // check lands after pause() returns, and drain() then reports a queue as quiet
  // with a job starting in it. Inside the statement, the claim's BEGIN IMMEDIATE
  // and the pause's insert are ordered by the write lock, so a claim either sees
  // the row or committed before it existed — and drain() waits for that one.

  const pauseQueue = wrap<void, { queue: string; at: number; actor: string | null; reason: string | null; holder: string | null }>(db.prepare(`
    INSERT INTO queue_pauses (queue, paused_at, actor_id, reason, holder)
    VALUES ($queue, $at, $actor, $reason, $holder)
    ON CONFLICT(queue) DO NOTHING
  `))

  // An unstated holder lifts whatever is there -- an operator may always resume.
  // A stated one lifts only its own row.
  const resumeQueue = wrap<void, { queue: string; holder: string | null }>(db.prepare(`
    DELETE FROM queue_pauses WHERE queue = $queue AND ($holder IS NULL OR holder = $holder)
  `))

  const getPause = wrap<PauseRow, { queue: string }>(db.prepare(`
    SELECT queue, paused_at, actor_id, reason, holder FROM queue_pauses WHERE queue = $queue
  `))

  // The pause a claim in this queue is actually stopped by: its own row first,
  // then the pause over every queue. Answering with the own row alone reports a
  // queue as unpaused while '*' holds it.
  const pauseInForce = wrap<PauseRow, { queue: string }>(db.prepare(`
    SELECT queue, paused_at, actor_id, reason, holder FROM queue_pauses
    WHERE queue IN ($queue, '*') ORDER BY queue = '*' LIMIT 1
  `))

  const allPauses = db.prepare<PauseRow, []>(
    `SELECT queue, paused_at, actor_id, reason, holder FROM queue_pauses`)

  // Every instance's running rows, not this process's — a drain that waited
  // only on its own workers would report a queue quiet while another replica
  // is midway through a job in it. The orphans are the handlers still executing
  // after their row was cancelled or timed out; one whose instance has stopped
  // heartbeating is executing nowhere.
  const runningInQueue = wrap<{ count: number }, { queue: string; cutoff: number }>(db.prepare(`
    SELECT
      (SELECT COUNT(*) FROM jobs WHERE status = 'running' AND ($queue = '*' OR queue = $queue))
      + (SELECT COUNT(*) FROM job_orphans
         WHERE ($queue = '*' OR queue = $queue)
           AND owner_id IN (SELECT id FROM job_owners WHERE seen_at >= $cutoff)) AS count
  `))

  // Run while the row is still 'running', before the write that moves it on.
  const orphan = wrap<void, { id: string }>(db.prepare(`
    INSERT OR IGNORE INTO job_orphans (job_id, owner_id, started_at, queue)
    SELECT id, owner_id, started_at, queue FROM jobs
    WHERE id = $id AND status = 'running' AND owner_id IS NOT NULL AND started_at IS NOT NULL
  `))

  // Read before the delete, so an ordinary completion takes no second write lock.
  const isOrphan = wrap<{ one: number }, { id: string; owner: string; started: number }>(db.prepare(`
    SELECT 1 AS one FROM job_orphans WHERE job_id = $id AND owner_id = $owner AND started_at = $started
  `))

  const orphanReturned = wrap<void, { id: string; owner: string; started: number }>(db.prepare(`
    DELETE FROM job_orphans WHERE job_id = $id AND owner_id = $owner AND started_at = $started
  `))

  const pruneOrphans = db.prepare<void, []>(`
    DELETE FROM job_orphans WHERE owner_id NOT IN (SELECT id FROM job_owners)
  `)

  // The rows an instance still holds. A worker compares this against its
  // in-flight attempts: one missing was cancelled or reclaimed by someone else,
  // and nothing else tells its handler (served by jobs_owner).
  const runningOwnedBy = wrap<{ id: string }, { owner: string }>(db.prepare(`
    SELECT id FROM jobs WHERE status = 'running' AND owner_id = $owner
  `))

  // Pending only: a running row has an owner whose completion write is guarded
  // on the row existing, and waiting for it is drain's job. Delayed rows are
  // pending, so a purge takes the retry ladder's waiting attempts too.
  const purgeQueue = wrap<void, { queue: string }>(db.prepare(`
    DELETE FROM jobs WHERE status = 'pending' AND ($queue = '*' OR queue = $queue)
  `))

  // Instances that have heartbeated since the cutoff. Zero on a file that exists
  // is the answer that tells a pause it was written where nobody is claiming.
  const liveOwners = wrap<{ count: number }, { cutoff: number }>(db.prepare(`
    SELECT COUNT(*) AS count FROM job_owners WHERE seen_at >= $cutoff
  `))

  const recordQueueEvent = wrap<void, { queue: string; verb: string; actor: string | null; at: number; detail: string | null }>(db.prepare(`
    INSERT INTO queue_events (queue, verb, actor_id, at, detail)
    VALUES ($queue, $verb, $actor, $at, $detail)
  `))

  const queueEvents = wrap<{ id: number; queue: string; verb: string; actor_id: string | null; at: number; detail: string | null }, { queue: string; limit: number }>(db.prepare(`
    SELECT id, queue, verb, actor_id, at, detail FROM queue_events
    WHERE queue = $queue ORDER BY at DESC, id DESC LIMIT $limit
  `))

  // Every queue the DATA names. The set is derived (FJS-D198), and a process
  // only knows the queues its own configuration and job files declare — a web
  // process asked to pause the worker process's queue must still find it. The
  // audit names queues too: a purge deletes the rows and a resume deletes the
  // pause, and the queue they were run on would otherwise be refused as a typo.
  const queuesInData = db.prepare<{ queue: string }, []>(`
    SELECT DISTINCT queue FROM jobs
    UNION
    SELECT queue FROM queue_pauses WHERE queue != '*'
    UNION
    SELECT queue FROM queue_events WHERE queue != '*'
  `)

  // ── Cancel ──────────────────────────────────────────────────────────────────
  // Allows cancelling pending OR running jobs. Interrupting a running handler is
  // its ctx.signal, aborted by the worker; a handler that ignores the signal runs
  // on, and the status guard on markDone/markFailed is what stops its late finish
  // from overwriting the cancelled row.

  const cancel = wrap<void, { id: string; now: number }>(db.prepare(`
    UPDATE jobs SET
      status      = 'cancelled',
      finished_at = $now
    WHERE id = $id AND status IN ('pending', 'running')
  `))

  // ── Retry a terminal job ────────────────────────────────────────────────────
  // Works on both 'dead' and 'cancelled' — explicit retry intent overrides
  // whatever stopped the job in the first place.

  const retryTerminal = wrap<void, { id: string; now: number }>(db.prepare(`
    UPDATE jobs SET
      status    = 'pending',
      error     = NULL,
      attempts  = 0,
      run_at    = $now
    WHERE id = $id AND status IN ('dead', 'cancelled')
  `))

  // ── Stats ───────────────────────────────────────────────────────────────────
  // No bind params — used directly via stmt.all() with no key prefixing needed.

  // `done` is counted too, and it is the only number here that says the queue
  // is WORKING: without it a healthy busy queue reports zeros on every line,
  // which is what an empty one reports. It counts the retention window rather
  // than all time — the cleanup sweep deletes terminal jobs past
  // `cleanupAfter`, and that is what makes it a rate instead of a total.
  // Text and reasoning: PLANNED.stats.
  const statsByQueue = db.prepare<
    { queue: string; status: string; count: number }, []
  >(PLANNED.stats)

  // How long the oldest in-flight job on each queue has been in flight.
  //
  // The counting query above cannot see a stall: a queue with one stuck job
  // reports `running: 1` for as long as the process lives, which is what a
  // queue doing steady work also reports (`FJS-295`). A count that never moves
  // says nothing; a count that never moves beside an age climbing past an hour
  // is unmistakable, and no threshold has to be guessed to say it.
  //
  // Asked of the DATABASE rather than an in-process set, so a job another
  // instance is holding is in the answer too — which is the shape a stall
  // actually has in a deployment with two replicas.
  const oldestRunning = db.prepare<
    { queue: string; started_at: number }, []
  >(`
    SELECT queue, MIN(started_at) AS started_at
    FROM   jobs
    WHERE  status = 'running' AND started_at IS NOT NULL
    GROUP  BY queue
  `)

  // The oldest attempt this instance holds of each job, for readiness, which
  // grades each against that job's own `timeout`.
  const oldestOwned = wrap<{ name: string; started_at: number }, { owner: string }>(db.prepare(`
    SELECT name, MIN(started_at) AS started_at
    FROM   jobs
    WHERE  owner_id = $owner AND status = 'running'
    GROUP  BY name
  `))

  // Pending work by name, for `stranded`: a row whose name no handler serves on
  // its queue waits with nothing logged (`FJS-3569`).
  const pendingByName = db.prepare<
    { queue: string; name: string; count: number }, []
  >(`
    SELECT queue, name, COUNT(*) AS count
    FROM   jobs
    WHERE  status = 'pending'
    GROUP  BY queue, name
  `)

  // A row dispatched by name before its handler registered took the defaults;
  // the registration is the one statement of all three. Pending only, since a
  // claimed row already ran under what it had.
  const rehome = wrap<never, { id: string; queue: string; max_attempts: number; retry_delay: string | null }>(db.prepare(`
    UPDATE jobs SET queue = $queue, max_attempts = $max_attempts, retry_delay = $retry_delay
    WHERE  id = $id AND status = 'pending'
  `))

  // ── Get by ID ───────────────────────────────────────────────────────────────

  const getById = wrap<JobRecord, { id: string }>(db.prepare(`
    SELECT * FROM jobs WHERE id = $id
  `))

  // ── Deduplication check ─────────────────────────────────────────────────────
  //
  // IN FLIGHT — pending or running. A `unique` key is a lock on work that has
  // not finished yet, not an idempotency key for all time; the partial unique
  // index in SCHEMA enforces exactly this set, so the guard and the constraint
  // now agree about how long a key lasts. See the comment there for the two
  // ways they used to disagree.
  //
  // `running` matters: without it, a second dispatch while the first job is
  // executing slips past the guard and hits the index instead of returning the
  // job already doing the work.
  const findByUniqueKey = wrap<JobRecord, { unique_key: string }>(db.prepare(`
    SELECT * FROM jobs
    WHERE unique_key = $unique_key AND status IN ('pending', 'running')
    LIMIT 1
  `))

  // ── List jobs ────────────────────────────────────────────────────────────────

  // Four prepared statements and not a string built per call: a prepared
  // statement is reused, and SQL assembled at the call site is where a
  // caller-supplied name reaches a pattern. Text and reasoning: PLANNED.list*.
  const listAll    = wrap<JobRecord, { limit: number; offset: number }>(db.prepare(PLANNED.listAll))
  const listQueue  = wrap<JobRecord, { queue: string; limit: number; offset: number }>(db.prepare(PLANNED.listQueue))
  const listStatus = wrap<JobRecord, { status: string; limit: number; offset: number }>(db.prepare(PLANNED.listStatus))
  const listBoth   = wrap<JobRecord, { queue: string; status: string; limit: number; offset: number }>(db.prepare(PLANNED.listBoth))

  // Text and reasoning: PLANNED.byCorrelation.
  const byCorrelation = wrap<JobRecord, { correlation_id: string }>(db.prepare(PLANNED.byCorrelation))

  const listJobs = {
    all(p: { queue: string | null; status: string | null; limit: number; offset: number }): JobRecord[] {
      const { queue, status, limit, offset } = p
      if (queue != null && status != null) return listBoth.all({ queue, status, limit, offset })
      if (queue != null)                    return listQueue.all({ queue, limit, offset })
      if (status != null)                   return listStatus.all({ status, limit, offset })
      return listAll.all({ limit, offset })
    },
  }

  // ── Ownership: heartbeat, recovery, pruning ─────────────────────────────────
  //
  // The three statements that make a second instance on one jobs.db safe. A
  // running row is owned; an owner says it is alive on a timer; recovery
  // reclaims only the rows of an owner that has stopped saying so.
  //
  // Two instances is not an exotic deployment — two replicas behind a load
  // balancer, a web process beside a worker one, a drive started while the dev
  // server runs. Before this, `start()` set EVERY running row back to pending,
  // so the second instance re-ran whatever the first was executing, and the
  // claim that IS atomic could not tell: the second run was a legitimate claim
  // of a row that recovery had just released.

  const heartbeat = wrap<void, { id: string; now: number }>(db.prepare(`
    INSERT INTO job_owners (id, started_at, seen_at)
    VALUES ($id, $now, $now)
    ON CONFLICT(id) DO UPDATE SET seen_at = $now
  `))

  // Graceful shutdown. Dropping the row makes this instance's rows reclaimable
  // at once instead of after the lease — the caller only does it once nothing
  // is in flight, so there is no attempt to hand over.
  const dropOwner = wrap<void, { id: string }>(db.prepare(`
    DELETE FROM job_owners WHERE id = $id
  `))

  // A running row is abandoned when its owner is unknown, or last said it was
  // alive before the cutoff. NULL is the pre-owners database and reads the same
  // way: nothing is known to be executing it.
  //
  // The lost attempt counts: claimNext already took it. A row with none left is
  // dead here, because the process that would have written that is the one that
  // went. Sent back to 'pending' instead, a job that takes its process down
  // runs again after every restart, for ever.
  const reclaimAbandoned = wrap<JobRecord, { cutoff: number; now: number }>(db.prepare(`
    UPDATE jobs SET
      status      = CASE WHEN attempts >= max_attempts THEN 'dead'     ELSE 'pending'   END,
      started_at  = CASE WHEN attempts >= max_attempts THEN started_at ELSE NULL        END,
      finished_at = CASE WHEN attempts >= max_attempts THEN $now       ELSE finished_at END,
      error       = CASE WHEN attempts >= max_attempts
        THEN 'the process running it stopped before the attempt finished, and no attempt was left'
        ELSE error END,
      owner_id    = NULL
    WHERE status = 'running'
      AND (owner_id IS NULL
           OR owner_id NOT IN (SELECT id FROM job_owners WHERE seen_at >= $cutoff))
    RETURNING *
  `))

  const pruneOwners = wrap<void, { cutoff: number }>(db.prepare(`
    DELETE FROM job_owners WHERE seen_at < $cutoff
  `))

  // ── Cleanup old terminal jobs ───────────────────────────────────────────────

  // Text and reasoning: PLANNED.cleanup and CLEANUP_BATCH.
  const cleanup = wrap<void, { before: number }>(db.prepare(PLANNED.cleanup))

  return {
    insert,
    claimNext,
    claimNextNamed,
    markDone,
    setProgress,
    markFailed,
    cancel,
    releaseClaim,
    refundAbandoned,
    anyPending,
    pauseQueue,
    resumeQueue,
    getPause,
    pauseInForce,
    allPauses,
    runningInQueue,
    orphan,
    isOrphan,
    orphanReturned,
    pruneOrphans,
    runningOwnedBy,
    purgeQueue,
    liveOwners,
    recordQueueEvent,
    queueEvents,
    queuesInData,
    retryTerminal,
    statsByQueue,
    oldestRunning,
    oldestOwned,
    pendingByName,
    rehome,
    getById,
    findByUniqueKey,
    listJobs,
    byCorrelation,
    cleanup,
    heartbeat,
    dropOwner,
    reclaimAbandoned,
    pruneOwners,
    finalize,
  }
}

export type Statements = ReturnType<typeof buildStatements>

/** Where the jobs database is when nothing says otherwise. The bin reads it too. */
export const DEFAULT_DB_PATH  = './db/jobs.db'

/** How long an instance may go without a heartbeat before its work is abandoned. */
export const DEFAULT_LEASE_MS = 30_000

/** The queue name a pause over every queue is stored under. Never a queue of its own. */
export const EVERY_QUEUE = '*'

export type PauseRow = { queue: string; paused_at: number; actor_id: string | null; reason: string | null; holder: string | null }

// ─── Stats aggregation ────────────────────────────────────────────────────────

export function aggregateStats(
  rows:    { queue: string; status: string; count: number }[],
  queues:  string[],
  oldest:  { queue: string; started_at: number }[] = [],
  now:     number = Date.now(),
  pauses:  { queue: string; paused_at: number }[] = [],
  stranded: { queue: string; count: number }[] = [],
): CaravanStats {
  const zero = (): QueueStats => ({
    pending: 0, running: 0, done: 0, dead: 0, cancelled: 0, oldestRunningMs: null, pausedMs: null, stranded: 0,
  })

  // No prototype: a queue NAME is a key here, and on a plain object the row of a
  // queue called `constructor` is counted onto the global `Object`.
  const result: CaravanStats = {
    queues: Object.create(null),
    total:  zero(),
  }

  // Pre-populate all known queues with zeros
  for (const q of queues) {
    result.queues[q] = zero()
  }

  for (const row of rows) {
    // Add unknown queues that appear in DB
    if (!result.queues[row.queue]) {
      result.queues[row.queue] = zero()
    }

    const status = row.status as keyof QueueStats
    if (status in result.queues[row.queue]) {
      result.queues[row.queue][status] += row.count
      result.total[status]             += row.count
    }
  }

  // `null` where nothing is running, never 0: a queue with nothing in flight has
  // no age, and 0 would read as *started this instant* on the one line somebody
  // checks to see whether work is moving.
  for (const row of oldest) {
    if (!result.queues[row.queue]) result.queues[row.queue] = zero()
    const age = Math.max(0, now - row.started_at)
    result.queues[row.queue].oldestRunningMs = age
    result.total.oldestRunningMs = result.total.oldestRunningMs == null
      ? age
      : Math.max(result.total.oldestRunningMs, age)
  }

  // A paused queue and an idle one report the same counts, so the pause has to
  // be a field of its own. An AGE rather than a flag, for `oldestRunningMs`'s
  // reason and one more: `/metrics` keeps numbers only, so a boolean would never
  // reach a series — and *paused for longer than an hour* is the rule worth
  // alerting on, since the pause somebody forgot is the one that costs.
  //
  // The '*' row is every queue's pause and names no queue of its own, so it is
  // applied to each one after its own row, and the longer of the two is the age.
  const longer = (a: number | null, b: number) => a == null ? b : Math.max(a, b)
  const every  = pauses.find(p => p.queue === EVERY_QUEUE)
  for (const row of pauses) {
    if (row.queue === EVERY_QUEUE) continue
    if (!result.queues[row.queue]) result.queues[row.queue] = zero()
    const age = Math.max(0, now - row.paused_at)
    result.queues[row.queue].pausedMs = longer(result.queues[row.queue].pausedMs, age)
    result.total.pausedMs = longer(result.total.pausedMs, age)
  }
  if (every) {
    const age = Math.max(0, now - every.paused_at)
    for (const q of Object.values(result.queues)) q.pausedMs = longer(q.pausedMs, age)
    result.total.pausedMs = longer(result.total.pausedMs, age)
  }

  for (const row of stranded) {
    if (!result.queues[row.queue]) result.queues[row.queue] = zero()
    result.queues[row.queue].stranded += row.count
    result.total.stranded             += row.count
  }

  return result
}
