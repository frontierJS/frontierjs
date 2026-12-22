# Concurrency

`bun:sqlite` is **synchronous**. Every query blocks the thread that issued it —
there is no pool, no round trip, and no `await` that yields while SQLite works.
Litestone's methods are `async`, but that is about hooks, policies and the
transaction lock; the SQL itself runs to completion inside one tick.

That is mostly why it is fast. A query that would cost a network hop to Postgres
costs a function call here, and the whole class of pool exhaustion, connection
leaks and *too many clients already* does not exist. The trade is that a call
which takes a long time takes it out of everything else in the process.

This page is the practical half: which calls can be long, what to do about each,
and where the knob is. The examples use this schema:

```lite
database audit {
  path   "./audit.db"
  model  AuditTrail
}
model AuditTrail { id Int @id @default(autoincrement()); operation String; model String; createdAt DateTime @default(now()); @@db(audit); @@gate(8) }

model User {
  id    Int    @id
  email String @unique
}
```


---

## The rule underneath everything

**A SQLite call blocks its thread for as long as it runs.** In a single-process
server that thread is the event loop, so it blocks every other request too.

Three things make a call long, and they have different answers:

| Why it is long | Answer |
| --- | --- |
| Waiting for a write lock another **process** holds | `busyTimeout` — bound it, below |
| Waiting for a write lock **this process** holds | Never wait. Below — it deadlocks |
| The query itself is slow (a big scan, an aggregate, `VACUUM`) | Make it fast, or move it off the loop |

An ordinary indexed read is tens of microseconds and none of this applies to it.

---

## Waiting for another process

SQLite serializes writers with a file lock. A connection that finds it held
either waits or fails at once with `SQLITE_BUSY`, and `busy_timeout` is which.
**SQLite's default is zero** — fail at once — which is almost never what an app
wants, so litestone sets a floor on every connection it opens.

Measured, one connection holding the write lock and a second trying to write:

| | |
| --- | --- |
| No timeout | fails at once |
| Timeout, holder never releases | waits the whole timeout, then fails |
| Timeout, holder commits partway through | waits until the commit, then commits |

The last row is the point. This is a **cross-process device**: the holder is
making progress on its own, so there is something to wait for.

### The knob

```js
const db = await createClient({
  path: './schema.lite',
  databases: ':memory:',
  busyTimeout: 15_000,          // ms; 0 means fail immediately
})
```

Per database, when one of them wants a different answer:

```js
const db = await createClient({
  path: './schema.lite',
  databases: ':memory:',
  busyTimeout: { default: 5_000, audit: 250 },
})
```


For a process that constructs no client — the CLI, a migration, a worker started
by a supervisor:

```
LITESTONE_BUSY_TIMEOUT=30000 bunx litestone migrate apply
```

**Precedence is option → env → default (5000).** A malformed value is refused by
name at `createClient`, and so is a key naming a database the schema does not
declare — a dropped key is a database silently keeping the default, which is the
kind of silence this whole area is full of.

Litestone applies the same number to every connection it opens: main's write and
read handles, the tenant registry and each tenant's file, and the CLI's handles.

`@frontierjs/caravan` (`caravan({ busyTimeout })`) and Junction's SQLite
cache (`createSqliteCache({ busyTimeout })`) have their own, because they own
their own connections.

### There is deliberately no `database { }` spelling

`FJS-D155`. How long to wait for another process is a fact about **this**
process, and the same `schema.lite` is opened by an API answering a person —
which cannot afford to wait — and by a queue draining a batch, which can. A
declaration is one answer to a question that differs by who is asking. Same
reason a relative `database { path }` resolves against the working directory:
code is written against the process.

### Picking a number

It is a bound on how long **one call can block this process**. So:

- **A request path**: low. 5000 means a request can sit for five seconds; two
  such requests and the process is not answering anybody. If contention here is
  routine, the fix is not a bigger number.
- **A job worker in its own process**: high. It has nobody to keep waiting, and
  giving up means a retry that contends again.
- **A migration or a CLI command against a live database**: high, via the env
  var. It runs once and losing to a busy app is worse than waiting.
- **A fire-and-forget write** (an audit row): low or `0`. Its failure is
  swallowed by design, so blocking the loop to place a row nobody awaits is the
  wrong trade — `{ audit: 250 }`.

---

## Waiting for yourself deadlocks

Two connections to one file **in one process** cannot wait for each other.
A dozen lines, measured:

```js
import { Database } from 'bun:sqlite'

const path = './deadlock.db'
const a = new Database(path); a.run('PRAGMA journal_mode = WAL'); a.run('CREATE TABLE t (v TEXT)')
const b = new Database(path); b.run('PRAGMA busy_timeout = 300')

a.run('BEGIN IMMEDIATE')
setTimeout(() => { a.run('COMMIT'); console.log('holder committed') }, 50)   // will not get a turn

const t0 = performance.now()
try { b.run("INSERT INTO t VALUES ('b')") }          // blocks the loop for the whole busy_timeout
catch (e) { console.log(`b threw ${e.code} after ${Math.round(performance.now() - t0)} ms`) }
```

```
b threw SQLITE_BUSY after 300 ms — the holder's 50 ms timer never got a turn
holder committed
```


`b` blocks the thread, so the timer that would release `a` cannot run, so the
wait can only ever expire. A larger timeout makes it strictly worse.

**What keeps this from happening in litestone** is that `$transaction` takes a
FIFO lock per client, in JavaScript, before it touches SQLite. Two transactions
on one client queue in the promise chain and never contend for the file lock.

**What you have to do** is not defeat it:

- **One client per database file per process.** `createClient` twice on one path
  is two connections that can deadlock. `db.$setAuth(u)`, `db.asSystem()` and
  `db.$scopedBy(...)` are all views over the same handles — those are free.
- **Under `strategy database`**, each tenant is its own file, so tenants never
  contend with each other. The registry is shared, and it is the one to watch.
- **Do not `await` something slow inside `$transaction`.** The lock is held for
  the whole callback, so an HTTP call or a mail send inside one stalls every
  other transaction in the process — and the write lock is held on disk the
  whole time, which stalls every other *process* too. In a Junction service the
  answers are `ctx.afterCommit(fn)` for an effect that must happen once after
  the commit, and `ctx.enqueue(job, payload)` for one that must survive a crash.

### `now()` is the clock, not the commit order

A `create` or `createMany` that queues behind that lock reads the client's clock
**after** it holds the lock, so its `@default(now())` and `@updatedAt` are no
earlier than the stamps of the transaction it waited on. That is the most the
clock can say: two writes from different clients or processes still read two
clocks, and a stamp read under the lock is not a position in the commit order.
**A column that must order rows by commit is a `@sequence`** — the counter is
bumped inside the write, so a later commit always carries a higher number
([sequences.md](sequences.md)).

---

## When the query itself is slow

The timeout has nothing to say here — nothing is contended, the work is just
long. Options, cheapest first:

1. **Make it not slow.** An index, a narrower `select`, `select: false` on a
   write that does not need the row back. See [performance.md](performance.md).
2. **Bound it.** A report over the whole table is a different feature from a
   screen: paginate it, or precompute it on a schedule.
3. **Move it off the loop.** Two ways, and they are the same mechanism from
   SQLite's point of view.

### Another process

A job worker, run as its own process against the same file. It contends the way
any second process does, which is what `busyTimeout` is for. This is the default
answer, and it is why `@frontierjs/caravan`'s queue is a database rather than an
in-memory list — though note that `app.jobs` workers run **in the API's own
process** unless you start a separate one, so a long handler blocks the API.

**A second process announces nothing to the first unless the database says so.**
`$tapEvents` is a callback list on one client, so a worker's writes reached a
serving process's subscribers never — every live list, `record(id)` and `changed`
reload stale with nothing marking it (`FJS-642`). Declare it:

```lite
database main {
  path     "./db/app.db"
  announce crossProcess     // default: inProcess
}
```

Each announced write then records a row in the database, and every other process
on this machine reads it and hands it to its own `$tapEvents` subscribers — the
same seam, so nothing above Litestone can tell a foreign event from a local one.
It costs a measurable fraction of a single-row write and nothing on a bulk one,
which is why it is declared rather than default. Old rows are
swept by later writes, so the table stays small whether or not anything taps.

**One process meant is declared too.** Junction warns at boot about a database
that never wrote `announce`, since it cannot count the replicas itself; writing
`announce inProcess` states the default and silences it (`FJS-D851`). A
scaffolded app writes it.

Three things it does not promise, all stated rather than approximated:

- **One machine.** Two processes share a file; a second machine shares nothing
  and hears nothing.
- **At-most-once across a crash.** The row is recorded after the write's own
  transaction commits, so a process that dies in the microseconds between them
  loses that one announcement — the same trade Junction's `ctx.afterCommit`
  makes, for the same reason.
- **The row arrives as it is NOW.** The table carries the id, never the row, so
  the receiving process re-reads it — which is what keeps the plaintext of an
  `@encrypted` column out of a table beside the ciphertext, and what makes the
  row the shape that process's own reads produce.

### A worker thread

`node:worker_threads` works with `bun:sqlite`, and a worker is a second thread of
execution, so it has the property that matters: it makes progress while the main
thread is blocked, and vice versa. Measured — the main loop kept ticking
through a hold taken inside a worker, and a main thread waiting on a lock a
*worker* held waited and then committed, where the same shape on one thread
deadlocks:

```js
import { Worker } from 'node:worker_threads'
import { Database } from 'bun:sqlite'
import { writeFileSync } from 'node:fs'

const path = './report.db'
new Database(path).close()   // the file exists


writeFileSync('./report-worker.js', `
  import { Database } from 'bun:sqlite'
  import { parentPort, workerData } from 'node:worker_threads'
  const conn = new Database(workerData.path)
  conn.run('PRAGMA busy_timeout = 5000')
  parentPort.postMessage(conn.query('SELECT count(*) AS n FROM sqlite_master').get())
`)
const w = new Worker('./report-worker.js', { workerData: { path } })
const report = await new Promise((res, rej) => { w.on('message', res); w.on('error', rej) })
console.log(report)   // { n: 0 } — counted on a second thread, the main loop free meanwhile
```


Open a connection inside the worker (a `Database` handle cannot be transferred),
give it the same `busy_timeout`, and treat it as a separate process in every
respect — including that it cannot see the parent's transaction.

Worth it for a genuinely CPU-or-IO-heavy read: a large export, an FTS rebuild, a
report. Not worth it for ordinary queries, where the handoff costs more than the
query.

---

## No two may overlap — `scope` and `@@exclude`

A booking, a shift, a leave request: *no two of these may share an instant for
one person* is uniqueness over a RANGE, and a check written in a service guards
only the callers that run it. Declare it instead:

```lite
scope person(employeeId)

model Shift {
  id         Int       @id @default(autoincrement())
  employeeId Int
  startsAt   DateTime
  endsAt     DateTime?
  @@exclude(person, range: [startsAt, endsAt])
}

model LeaveRequest {
  id         Int    @id @default(autoincrement())
  employeeId Int
  fromDate   String @date
  toDate     String @date
  @@exclude(person, range: [fromDate, toDate])
}
```

Every `create`, `createMany`, `upsert`, `upsertMany`, `restore`, and every
`update`/`updateMany` naming the key or an end of the range, notes the key.
When the outermost write unit commits, every member row under that key — on
every model citing the scope — is read and compared, and an overlap refuses the
unit with `OverlapConflictError` (409, marked on the written model's start
field). A delete is never graded.

- **The lock is the write transaction.** The grade runs with `BEGIN IMMEDIATE`
  held on every database file, so no other writer, in this process or another,
  lands a row between the read and the commit. There is no `$lock` to take.
- **It reads under the Data boundary.** A manager who cannot read an employee's
  leave is still refused by it; the refusal names the other row by model and id
  and quotes nothing of it.
- **A range is `[start, end)`**, the interval `@@effective` reads by: a shift
  ending at 17:00 and one starting at 17:00 do not overlap. A null start is
  *always has been*, a null end is *still going*. An end before its start is
  refused.
- **A day meets an instant at UTC midnight**, and the range is half-open like
  every other: leave with `fromDate: '2026-10-01', toDate: '2026-10-03'` covers
  the 1st and the 2nd, and a shift on the 3rd is allowed. Whose midnight it is
  has no spelling yet (`FJS-D351`).
- **A time of day is a range under a key that names the day.** A `String @time`
  pair is accepted as a range, graded as seconds past midnight, but it shares
  no point with an instant or a day, so a scope holding one holds only clock
  members. `scope personDay(personId, dayId)` is one key of two fields: Monday
  09:00–12:00 and Tuesday 09:00–12:00 share a person and no time, and under
  `scope person(personId)` alone they would be called an overlap.
- **A range end or a key may be read through a to-one `@from`.** A roster's
  Assignment holds the person and reads the rest off its Shift:
  `dayId Int @from(shift, dayId)` and `startLocal String @time @from(shift,
  startLocal)` under `scope personDay(personId, dayId)`. A write to the Shift's
  hours or day regrades every person on it, under the key the write moved them
  to (`FJS-D989`, `FJS-D2443`). An Assignment whose Shift is missing,
  soft-deleted or a template holds no time. The parent's column must be stored:
  an aggregate `@from`, an unstored column and a `@from` of a `@from` are
  refused at parse (`FJS-D911`).
- **A row outside `where:` occupies nothing**, and neither does a soft-deleted
  or template row. `@@exclude(person, range: [startsAt, endsAt], where: status
  != "cancelled")` frees a cancelled shift's hours; a write naming a field of
  the predicate is graded, so un-cancelling into an overlap is refused. The
  predicate is read off the row alone — `auth()`, `now()` and another model are
  refused at parse, as for a partial `@@unique` (`FJS-1569`).
- **A key is graded whole** once a write touches it, so a key that already holds
  an overlap refuses the next write under it until the overlap is removed. A
  raw `asSystem().sql` write goes around the rule, as it goes around a CHECK
  litestone cannot emit.

## At most N per key — `@@rate`

How many rows one key may hold, and in what window. A `@@check` sees one row
and cannot count, and a hook or route guard is where Invariant 6 says access
does not live, so the count is a schema word (`FJS-D1119`, `FJS-D2295`). A
quota per caller keys a `@createdBy` column, which the write stamps from the
principal and the caller cannot name:

```lite
model User {
  id   Int    @id @default(autoincrement())
  name String
  @@auth
}

model Comment {
  id        Int      @id @default(autoincrement())
  body      String
  authorId  Int?     @createdBy
  createdAt DateTime @default(now())
  @@rate([authorId], max: 5, per: 1m)
  @@rate([authorId], max: 200, per: 1d)
}
```

Every write that lands a row notes its key, and the count is graded where
`@@exclude`'s is — at the outermost commit, inside `BEGIN IMMEDIATE` — so a
`createMany` of six, or six creates in one `$transaction`, roll back whole, and
two writers cannot each see room for one. The refusal is `RateLimitError`: 409,
naming the key, with `retryAt` (ISO) and `retryAfter` (seconds) saying when the
oldest row in the way leaves the window.

- **`per:` is read off the client's clock**, the one `@default(now())` stamps
  `at:` with (`createdAt` unless said), so an injected clock moves both. A row
  whose `at` is exactly `per` old has left the window.
- **No `per:` is a cap on every row of the key**: `@@rate([slotId], max: 20)`.
- **A null key is nobody's count**: a visitor with no principal writes a null
  `@createdBy`, so a public model whose visitors need a quota keys something
  they do carry.
- **A soft-deleted row still counts**, because deleting the flood must not
  reopen the window it filled; a template row does not.
- **`asSystem()` is held to it**, as to `@@check`. A raw `asSystem().sql`
  write goes around it.
- **`where:` says which rows count**, read off the row alone as `@@exclude`'s
  is: no `auth()`, no `now()`, no other model. An update that moves a row into
  it is graded, so promoting a waitlist past the cap is refused, in bulk too.

A window can be read from the parent instead of written into the schema:
`per: days(relation.column)` reads an `Int` number of days off the row the
written row names, at the write, so changing the number holds from the next
write. A null number, or a row naming no parent, has no window and no cap.
One hop only, the same reach `@zoned` has:

```lite
model Account {
  id                   Int  @id @default(autoincrement())
  surveyMinDaysBetween Int?
}

model Survey {
  id        Int      @id @default(autoincrement())
  clientId  Int
  accountId Int
  account   Account  @relation(fields: [accountId], references: [id])
  createdAt DateTime @default(now())
  @@rate([clientId], max: 1, per: days(account.surveyMinDaysBetween))
}
```

A client of an account holding `90` gets one survey in any 90 days, and the
refusal's `per` reads `90d`.

The limit is read the same way: `max: slot.cap` reads an `Int` off the row the
written row names, at the write, and a null there is no cap. With no `per:` and
a `where:`, that is a live-row cap per parent, a sign-up sheet whose slots hold
`cap` confirmed places and a waitlist behind them:

```lite
model Slot {
  id  Int  @id @default(autoincrement())
  cap Int?
}

model Signup {
  id     Int    @id @default(autoincrement())
  slotId Int
  slot   Slot   @relation(fields: [slotId], references: [id])
  status String @default("confirmed")
  @@rate([slotId], max: slot.cap, where: status == 'confirmed')
}
```

The refusal's `max` is the number the slot held at the write. Lowering a cap
below the places already taken refuses nothing until the next confirmed write.

## WAL, and what it does not fix

Litestone opens main in WAL mode. WAL means **readers do not block writers and
writers do not block readers** — a read connection can serve while a write
transaction is open. It does *not* mean writers do not block writers: SQLite has
one writer at a time, and that is the lock everything above is about.

Litestone also uses `BEGIN IMMEDIATE` rather than a deferred `BEGIN`, so a
transaction takes the write lock up front. A deferred begin upgrades to a write
lock partway through, which surfaces as `SQLITE_BUSY` on a statement in the
middle of a transaction that had already done work. **`busy_timeout` does not
cover that failure.** A deferred transaction that has READ holds a snapshot, and
if another writer committed since, no amount of waiting makes the snapshot
current, so SQLite answers `SQLITE_BUSY_SNAPSHOT` at once. `$transaction` and
migrations take the lock up front. Raw code you write does not unless you ask:
`BEGIN` through `$raw`, and `bun:sqlite`'s `db.transaction(fn)` (use
`.immediate(...)`), are both deferred.

Two things reach across the WAL guarantee, which is why the read connection is
given the timeout too: a checkpoint, and recovery after a writer crashed. The
switch INTO WAL is a third: on a file not yet in WAL that another process is
writing, it needs the lock, so every connection litestone opens sets the
timeout first (`applyWal` in `src/core/pragmas.js`, `FJS-655`, `FJS-1331`).

### Durability: `synchronous = NORMAL`

Main runs WAL with `synchronous = NORMAL`, which fsyncs at a checkpoint rather
than at every commit. **A process crash loses nothing.** A committed
transaction is in the WAL, and the next open replays it. **A power loss or
kernel panic can lose the last transactions committed before it**, and they are
lost whole, never half-written. The file is never corrupted by this. That is the
trade every SQLite-in-production setup makes, and it is fixed here rather than
per database: caravan measured `FULL` at many times slower for the same inserts
(`FJS-695`). A deployment that cannot lose an acknowledged write to a power cut
wants replication (`replication.md`), which bounds the loss by time rather than
by fsync.

---

## Quick reference

| Symptom | Cause | Fix |
| --- | --- | --- |
| `SQLITE_BUSY` in ~1ms | a connection with no timeout | it should be one litestone opened — file it |
| `SQLITE_BUSY` after exactly the timeout, from one process | two clients on one file in one process | one client per file |
| `SQLITE_BUSY` instantly inside a transaction, timeout set | a deferred `BEGIN` in raw code read, then tried to write | `BEGIN IMMEDIATE`, or `db.transaction(fn).immediate()` |
| Requests stall in bursts | a long transaction, probably awaiting something | `ctx.afterCommit` / `ctx.enqueue` |
| Requests stall while a job runs | a worker in the API's process | run the worker separately |
| A migration loses to a live app | the CLI's default wait | `LITESTONE_BUSY_TIMEOUT=30000` |
| Audit rows go missing under load | the trail write lost the lock and was dropped | it warns once per model; raise `{ audit: N }` if the loss matters |

Background: `FJS-569`, `FJS-D155`, and `src/core/pragmas.js`.
