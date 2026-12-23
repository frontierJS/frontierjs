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

**Item 1 is built; the rest is not planned.** One was spiked and is not
recommended, though the spike filed three defects. Three more are not
recommended, each with the reason and what would make it worth another look.

sqlive (MIT, a TypeScript prototype, tested on macOS only) turns a SQLite
`SELECT` into a subscription: the current rows, then `added`/`changed`/`removed`
events when any writer commits a change that affects them. Triggers stored in
the file record every change, a watch on the `-wal` file notices commits, and
three filters decide which queries rerun: the tables a commit wrote, the columns
an `UPDATE` changed, and a row test that runs the query over only the changed
rows.

| # | Idea | Reading |
| - | ---- | ------- |
| 1 | A random test of the live matcher against a full rerun | **Built 2026-12-22.** The first run found three defects. |
| 2 | Let SQLite grade a row that is in hand | **Spiked, not worth building.** It works and removes no code; the comparison found three defects. |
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
    both directions. 1,297 of 423,060 graded rows. Fixed.
  - `FJS-4812`: `NOT: { nick: 'x' }` drops a row whose `nick` is NULL, where
    the `not` operator keeps it. The matcher keeps it under both. Fixed: `NOT`
    keeps the row (`FJS-D2588`).
  - `FJS-4813`: an empty `notIn` is dropped from the where, so under `OR` it
    returns too few rows and under `NOT` every row. This one is Litestone's
    defect and the matcher is right. Fixed.
- **With those three kept out of the generator, 900,000 graded rows agreed.**
  `LIKE` wildcards in an operand, ASCII-only case folding, text at a number
  column, NULL under `not` and `notIn`, floats and array operators all hold.

*Not covered by the probe:* the `$`-prefixed wire spelling through junction's
`parseWhere`, `near`, `Date` operands, and writes over time. It graded a fixed
set of rows, so it tested the matcher and not the tether's handling of event
order.

*Built as* `packages/litestone/test/live-matcher.test.ts`, since a spec in
toolbelt cannot import Litestone (`FJS-D26`): a seeded generator, 3,000 filters
over 60 rows, and a failure that prints the filter and the row. It covers `@big`
and `@collate` columns, which the first run did not (`FJS-4885`, `FJS-4886`).

## 2. Let SQLite grade a row that is in hand

sqlive decides whether a changed row affects a query by running the query over
a stand-in for the table that holds only that row, so SQLite's own types,
affinity and collation give the answer.

**Spiked 2026-12-17: it works, and it is not recommended.** `policyVerdict`
(`packages/litestone/src/core/policy.js`) can answer from the SQL half over a
one-row source with no change to the compiler. It removes no code, and the
comparison that proved it is worth more than the replacement: it found three
defects, one of them in the SQL half.

**This does not replace `match.js`.** The matcher runs in the browser, which
has no SQLite, and the server holds no subscriber's query. The server-side
analogue is the JS half of a row policy, which answers wherever there is a row
and no query: the create check, the post-update check, `$readAs` grading a
broadcast per recipient, and the verdict a screen's buttons read.

*The form:* the row becomes a derived table aliased with the model's own table
name, each stored column `CAST(? AS <type>)` with its `COLLATE`, and each rule
one selected column (`(deny) IS NOT FALSE`, `(allow) IS TRUE`). A bare column
and a `"table"."column"` correlation both resolve to the alias, and a
subquery's own `FROM "table"` still reads the real table. `withAggregates` in
`policy.js` already builds this source for an `@from` a rule reads.

*Measured:* three answers per row — the `WHERE` a query runs, `policyVerdict`
today, and the SQL half over the row in hand.

- **The in-hand SQL agrees with the real `WHERE`.** Over the 56 schemas in this
  tree and `fjs-prototypes` that declare a row policy and build (726 models,
  6,293 factory rows, 16 principals drawn from the values the rules compare a
  claim with): 232,080 read, update and delete cells, 51,526 of them admitted,
  and no difference. Over the 44 forms of `test/policy-interpreters.test.ts`
  and 38 rules that cross a relation, a `@map`, a `@collate` or a
  self-relation: 2,150 cells, no difference.
- **The suite passes on it.** Swapped into `policyVerdict` in a private copy,
  the package's 8,166 tests gave one new failure that belongs to the idea: an
  encoded column, where the row in hand is plaintext and the compiled operand
  is encoded. The hidden-parent rule (`FJS-1704`, `FJS-1712`)
  took three branches in `compileSql`, so it has a SQL spelling.
- **The cost depends on a kept statement.** On five real schemas, compiled per
  call over every stored column, it took 1.2 to 3 times as long as the JS half
  (10–34 µs against 5–23 µs where the rules read the row's own columns). With
  the statement kept per principal and model and a source of only the columns
  the rules read, it took 2–4 µs there, and 6–64 µs against 7–130 µs where the
  rules cross a relation. The 0.8 µs first measured for this item was a
  two-column table.

*What it does not remove:* `evalJs` has callers that never reach
`policyVerdict` — a field's `@allow(read)` per row (`field-policy.js`), a
field's write predicate (`write-data.js`), `inCallerTenant` and the oracle in
`testing.js` — and the evaluator is `@frontierjs/toolbelt/predicate`, which the
browser runs for Sierra's field rules and for Orion. The rule *a row policy
compiles twice and both halves agree* stands either way.

*What the comparison found,* each reproduced through a real client and filed:

- `FJS-4816`: the JS half ignores `@collate(nocase)`. A row a caller reads is
  refused on create and graded out of its own broadcast. Fixed: the evaluator
  takes the pair's collation by SQLite's rule, and a path over a collated
  column writes an explicit `COLLATE`, since a subquery carries none.
- `FJS-4817`: `auth() != null` asks for an `id` in the SQL half and for a
  principal in the JS half, so a bearer with no `id` creates a row it cannot
  read. This is the only one a real schema met: 21 create cells in
  `fjs-prototypes/portal` and 190 read cells in `litestone/example`.
  Fixed: both halves ask for the `id` (`FJS-D2560`).
- `FJS-4818`: a one-hop path across a self-relation compares the related table
  with itself in the SQL half, so a read admits nothing. The JS half is right.
  Fixed: a one-hop path compiles as a chain of one, so its table is aliased.

*Reading:* `test/policy-interpreters.test.ts` already compares a read with a
create over one rule, which is this comparison. It found none of the three
because it held none of the shapes, and now holds all of them.

*Worth revisiting when:* `$readAs` shows up in a profile of a busy channel. The
build then needs the kept statement, the encoded columns of the source encoded,
and a ruling, because the create check and the broadcast would stop being a second opinion on the SQL half.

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

*Found on the way:* `FJS-4814`, fixed: the writer sweeps. The sweep ran only inside a watcher, and a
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
