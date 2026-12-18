---
id: sqlive-borrowings
status: reading
dated: 2026-12-17
---

# Idea — What sqlive's change detection would give Litestone, measured

**Do not cite as behavior — see `VERIFYING.md`.** Read from sqlive.kcrz.dev,
its docs and its `INTERNALS.md` on 2026-12-17. sqlive was not cloned or run, and
its benchmarks are the author's own. Every *Measured* line below was run on
this tree the same day (Bun 1.4.5, Linux, one laptop) with throwaway probes
that are not in the tree; re-probe before planning from a number.

**Not planned.** One item looks worth building and one worth a spike; three are
not recommended, each with the reason and what would make it worth another look.

sqlive (MIT, a TypeScript prototype, tested on macOS only) turns a SQLite
`SELECT` into a subscription: the current rows, then `added`/`changed`/`removed`
events when any writer commits a change that affects them. Triggers stored in
the file record every change, a watch on the `-wal` file notices commits, and
three filters decide which queries rerun: the tables a commit wrote, the columns
an `UPDATE` changed, and a row test that runs the query over only the changed
rows.

| # | Idea | Reading |
| - | ---- | ------- |
| 1 | A random test of the live matcher against a full rerun | **Worth building.** The first run found three defects. |
| 2 | Let SQLite grade a row that is in hand | **Worth a spike.** The only item that would remove code from Litestone. |
| 3 | Capture changes with triggers | **Not worth it here.** Same cost, and it loses four things announcements carry today. |
| 4 | A changed-column mask | **Not worth it here.** Junction has the idea already and it needs no trigger. |
| 5 | Prune the log to the slowest reader | **Not worth it here.** One schema in about 65 uses the log. |

## 1. A random test of the live matcher against a full rerun

sqlive's tests hold 44 live queries under random writes and after every step
compare each live result with a fresh run.

*FJS today:* a pushed row is kept or removed in a live list by
`packages/toolbelt/src/match/match.js`, which runs in the browser and copies
SQLite's comparison rules by hand. `test/specs/match.spec.js` is hand-written
cases. `packages/litestone/test/in-list.test.ts` compares one operator with
SQLite. Nothing generates filters.

*Measured:* 60 random rows and random filters over eight column kinds, every
operator the matcher names, text operands at number columns as a URL sends
them. Each filter went to a real client's `findMany` and to `matchesQuery`, and
every decided answer had to agree.

- **Three classes disagreed**, and each is filed:
  - `FJS-4811`: a number operand at a `String` column. SQLite turns the number
    to text before comparing and the matcher compares as JavaScript does, in
    both directions. 1,297 of 423,060 graded rows.
  - `FJS-4812`: `NOT: { nick: 'x' }` drops a row whose `nick` is NULL, where
    the `not` operator keeps it. The matcher keeps it under both.
  - `FJS-4813`: an empty `notIn` is dropped from the where, so under `OR` it
    returns too few rows and under `NOT` every row. This one is Litestone's
    defect and the matcher is right.
- **With those three kept out of the generator, 900,000 graded rows agreed.**
  `LIKE` wildcards in an operand, ASCII-only case folding, text at a number
  column, NULL under `not` and `notIn`, floats and array operators all hold.

*Not covered by the probe:* the `$`-prefixed wire spelling through junction's
`parseWhere`, `near`, `Date` operands, and writes over time. It graded a fixed
set of rows, so it tested the matcher and not the tether's handling of event
order.

*What building it means:* a spec in toolbelt cannot import Litestone
(`FJS-D26`), so the test sits in `packages/litestone/test/` beside
`in-list.test.ts`, which already imports the matcher. A seeded generator, a
fixed step count, and a failure that prints the filter and the row.

## 2. Let SQLite grade a row that is in hand

sqlive decides whether a changed row affects a query by running the query over
a stand-in for the table that holds only that row, so SQLite's own types,
affinity and collation give the answer.

**This does not replace `match.js`.** The matcher runs in the browser, which
has no SQLite, and the server holds no subscriber's query. What it could
replace is the JS half of a row policy. `policyVerdict`
(`packages/litestone/src/core/policy.js`) evaluates `@@allow`/`@@deny` in
JavaScript wherever there is a row and no query: `$readAs` grading a broadcast
per recipient, the create check, the post-update check, and the verdict a
screen's buttons read. The rule *a row policy compiles twice and both halves
agree* exists because of it, and `FJS-668`, `FJS-713` and `FJS-719` are what
the two halves disagreeing has cost.

*Measured* (one row, an owner rule and a one-hop rule, prepared statements):

| Grading one row | Own-column rule | One-hop rule |
| --- | --- | --- |
| `$readAs`, the JS half today | 3.6 µs | 7.1 µs |
| SQL over a one-row source | 0.8 µs | 2.0 µs |
| SQL against the real table by id | 0.9 µs | 1.3 µs |

- **Affinity and collation hold only with a cast per column.** A source built
  as `SELECT CAST(?1 AS INTEGER), CAST(?2 AS TEXT) COLLATE NOCASE` answered as
  the real table did for a text `'5'` at an integer column and for `'ABC'` at a
  `NOCASE` column. Bare `VALUES (?, ?)` got both wrong.
- **It grades a row that is not in the table**, which the real-table form
  cannot: a create before its insert, a removal, and the before-image that
  `FJS-1425` grades to tell a reader a row was taken from them.
- **Many principals grade in one statement.** 50 principals passed as a JSON
  array took 12.7 µs for the write, 0.25 µs each.
- **The subquery's spelling decides the cost.** The hop written as `EXISTS`
  took 23.7 µs; written as the scalar subquery Litestone already compiles
  (`FJS-499`) it took 2.0 µs.

*What it would change:* Litestone compiles its own SQL, so it needs none of
sqlive's name shadowing. The policy would compile against a one-row source
under any name, and the row in hand would be turned back into column values (a
JSON array as text, a boolean as 0 or 1, a `@map` name). `evalJs`, `evalPath`,
`evalCheck`, `evalSome` and `affinityOf` would have no caller. A `check()` over
a to-many relation, which the JS half throws on and a broadcast therefore
refuses, would become decidable.

*What stands in the way:* the hidden-parent rule (`FJS-1704`, `FJS-1712`) is
JS-only and has no SQL spelling yet; `testing.js` evaluates a policy with no
client open; the gate and an app's `getLevel` stay in JavaScript whatever
happens here; and the row a broadcast carries has computed and `@from` fields a
column list does not hold.

*Worth revisiting when:* the two halves next disagree, or a new policy form makes the JS
half the expensive one to write. It changes a rule in
`packages/litestone/CLAUDE.md`, so it starts at `decision-rules`.

## 3. Capture changes with triggers

sqlive records every change with `AFTER INSERT/UPDATE/DELETE` triggers, so a
write from any process or from the `sqlite3` shell is seen.

*FJS today:* `announce crossProcess` records an announcement from Litestone's
own write path into `_litestone_events`, after the write commits (`FJS-D173`).

*Measured:*

- **The cost is the same.** A single-row insert took 28 µs bare, 83 µs with
  today's recorder and 73 µs with a trigger.
- **A bulk write gets worse.** One `UPDATE` over 20,000 rows went from 21 ms to
  45 ms and wrote 20,000 event rows. Today it records one row with a count.
- **A trigger closes the crash gap.** Its row is written in the write's own
  transaction, and a rollback left none.
- **It sees a foreign writer.** A `sqlite3` shell update was recorded.

*What it loses:*

- **The writer.** The trigger's row carried no writer, so a process cannot skip
  its own events and every local event would arrive twice.
- **The event vocabulary.** A soft delete is an `UPDATE` to SQLite and a
  `remove` to a subscriber, a named transition has no name in a trigger, and an
  update that changed nothing still fired.
- **The `@@anonymous` hold.** A transaction that wrote an `@@anonymous` row
  announces nothing (`FJS-D1704`); a trigger records it.
- **`INSERT OR REPLACE` recorded a create and no remove**, and a table-rebuild
  migration left no trigger on the new table, so each model adds three more
  triggers to every migration and to the three-schema compare.

*Why not:* the two gains are small here. The crash gap is the microseconds
between two commits, and the foreign writers in this tree are a `sqlite3`
shell in development and a restore, which replaces the file and which no
trigger sees. One schema declares `announce crossProcess`
(`fjs-prototypes/charter`).

*Worth revisiting when:* a process that is not Litestone writes to an app's file in
production.

## 4. A changed-column mask

sqlive's trigger records which columns an `UPDATE` changed, and a query that
reads none of them is not rerun.

*FJS today:* Junction does this for rooms. `columnsUnmoved`
(`packages/junction/src/transport/channels.ts`, `FJS-3303`) compares the
before-image with the result and skips the regrade when no column the policy
reads moved. A row frame has no such check, so an update that moved only a
column a reader cannot see still sends that reader a frame equal to the one
they hold.

*Why not from sqlive:* the mask needs no trigger. In-process it is the
difference between two images the event already carries, and across processes
the writer knows the keys it wrote and could record their names, which are not
row data (`FJS-D173`). No app has shown the wasted frame as a cost.

*Worth revisiting when:* a model writes a hidden column often enough to show up in frame
counts. The change is `FJS-3303`'s check applied to row frames.

## 5. Prune the log to the slowest reader

sqlive's watchers each record a read position every 2 s, the log is pruned to
the slowest, and a watcher silent for 60 s is dropped and reruns everything.

*FJS today:* a fixed 10-minute retention, and `onGap` tells a reader that fell
behind it to re-read every model (`packages/litestone/src/core/cross-process.js`).

*Why not:* both designs end in the same re-read for a reader that was away too
long. The gain is a shorter table, at the cost of a registration table and a
heartbeat per process, for a log one schema uses.

*Found on the way:* `FJS-4814`. The sweep runs only inside a watcher, and a
watcher starts with the first `$tapEvents` tap. *Measured:* 1,000 writes across
three hours of an injected clock left 1,000 rows, and one tap swept them.

## Already the same

- **A clock function in a query is refused** — `FJS-226` refuses
  `datetime('now')`.
- **The directory is watched, not the database file**, with `PRAGMA
  data_version` gating a slow poll.
- **sqlive's Bun warning did not reproduce here.** It reports that Bun's
  `fs.watch` misses WAL writes from another connection and that a commit is not
  yet visible when the watch fires. With a directory watch on Linux, 20 of 20
  commits from a second process were visible when their event fired. macOS,
  where sqlive measured it, was not tested.

Sources: [sqlive.kcrz.dev](https://sqlive.kcrz.dev/),
[docs](https://sqlive.kcrz.dev/docs),
[GitHub](https://github.com/kirill-dev-pro/sqlive),
[INTERNALS.md](https://raw.githubusercontent.com/kirill-dev-pro/sqlive/main/INTERNALS.md).
