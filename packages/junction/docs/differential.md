# The differential run through HTTP, live frames and held lists

`differential/` is Junction's door into litestone's differential run
(`packages/litestone/docs/differential.md`, which owns the cases, the model,
the cells, the shrinker and the report). The same random schemas, principals
and operation lists; every operation that has a route is sent through
`app.http.fetch` as its principal, and the status, the `kind`, the body and the
rows left in the tables are compared with the model's prediction, translated
(`FJS-D2633`, `FJS-D2634`). It is not shipped (`package.json` `files`).

- `translate.ts` is pure: an operation as the request Junction takes, and the
  model's answer as what Junction owes. One row of `ROWS` per sentence, each
  naming where the sentence is written.
- `run.ts` boots one app per case over a fresh database, a service per model,
  and is the door `harness.mjs` drives.
- `self-check.ts` plants defects in a copy of Junction and grades the run.
- `frames.ts` and `owed.ts` are the second layer, § The frames layer: `--through
  frames` also grades what every socket is sent.
- `held.ts` is the third, § The held-list layer: `--through resource` grades the
  list each principal's client holds.

## Rules a change must keep

- **`translate.ts` holds only what Junction adds.** A rule about rows (who reads one, what a write stores) belongs in litestone's `model.mjs`; one appearing here means the run is grading Data twice with two sources.
- **Every row of `ROWS` names its source and the run refuses to start on one that does not resolve**: a rule id under `spec/`, a ruling, or a file in the tree (`FJS-D2644`). A row graded `test` rests on an assertion alone and one graded `observed` on Junction's own answer; a defect planted behind those is graded against the behavior it changed from.
- **A disagreement has three ends.** The translation was wrong: fix it and its row. The documents do not say: the operation stays on the client, with the reason in `staysHome`, and joins § Not sent, not graded. Junction is wrong: `fli file` it and add a row to `EXCUSES` naming the id.
- **An excuse goes when its row closes.** A fix deletes the `EXCUSES` row and the branch that reads `known` for it, so the run grades the fixed behavior from then on. The report's header names every id still excused, and the run refuses to start on one whose row in `ISSUES.md` is closed or gone.
- **A write of many is predicted as the loop the documents describe**, through `Model.predictEach`: an array create is one commit with a savepoint a row, a filtered patch or remove commits each row. Litestone's `createMany`, `updateMany` and `removeMany` are one statement each and are a different prediction.
- **Never grade `detail`** (`FJS-D2635`). Two refusals the status and `kind` cannot tell apart are told apart by `errors[]` or `data`, or not at all.
- **A change to litestone's `harness.mjs`, `gen.mjs` or `model.mjs` made for this door leaves litestone's fixed run printing what it printed before**, line for line.
- **A clean fixed run is not a clean sweep.** Two mistakes in this translation showed only in a 10,000-case sweep, so a change here gets several `--shards 4 --seconds 60` runs from fresh seeds before it is called clean.
- **`owed.ts` never asks `$readAs`**, which is what Junction grades a frame with. Who is shown a row is `Model.shownTo` in litestone's `model.mjs`: the gate, the row policy, the field rules.
- **No frame is waited for by time.** A frame is graded per recipient in its own async work, so a later write's can leave first. `frames.ts` waits for every graded send the app started, then for a marker row written after them to reach every socket.
- **What a list is owed rests on the frames its principal is owed, never on what the client did with them.** `held.ts` reads `owedFrames` and the model, so a rule about who is told belongs in `owed.ts` and one about rows in `model.mjs`.
- **A `src/` line a planted defect names moves with its anchor**, and **the `--cells` number in the `test` script is what the fixed seeds decide**: both as in litestone's page.

## Running it

```bash
bun run differential                    # 40 seconds from a fresh seed; add --shards 4
bun differential/run.ts --seed 7 --cases 1           # replay one case exactly
bun differential/run.ts --through frames             # the frames layer; every flag above applies
bun differential/run.ts --through resource           # the held-list layer
bun differential/run.ts --src /path/to/a/copy        # grade another copy of Junction
bun run differential:self-check         # plant every defect in a copy; --layer resource grades one layer's
bun differential/self-check.ts --exam <file.json>    # grade a list written elsewhere, by number alone
```

`test` ends with the fixed run three times: four shards of 250 cases from seed 1
through HTTP, about nine seconds, the same cases through frames, about twenty,
and through held lists, about forty (`FJS-D2637`). A failure prints its replay line and the shrunk
case as the requests sent, with each call that ran on the client as the call
it was. `DIFFERENTIAL_KNOWN=off` grades the open disagreements again, litestone's
and this door's.

## What is sent

| Operation | Request |
| --- | --- |
| `findMany`, `findManyAndCount` | `GET /<model>` with the filter, `$orderBy`, `$limit`, `$offset`, `$populate` and the lifecycle flags |
| `findFirst` | the same with `$first=true` |
| `count` | the same with `$limit=0` |
| `findUnique`, `update`, `remove` by a plain `{ id }` | `GET`, `PATCH`, `DELETE /<model>/<id>` |
| `create`, `createMany` | `POST /<model>` with a record, or an array of them |
| `updateMany`, `removeMany` | `PATCH`, `DELETE /<model>?<filter>` |
| `restore` | `POST /<model>/<id>` or `POST /<model>?<filter>`, `x-service-method: restore` |
| `aggregate`, `groupBy` | `POST /<model>?<filter>`, `x-service-method: aggregate` |

A caller's create names no key, so the row takes the next one the table ever
issued, which the model tracks.

**A case's services are registered from its schema** (`settingsOf`): one case in
six without `allowBulk`, one in five with `bulkMax: 2`, one in three paging at
two rows, so a refusal at each bound and the default page are graded.

**`op.wire` is what a request can say and the statement cannot** (`dress`):
`$total=false`, a negative or fractional count, `$limit` or `$offset` on a
filtered write, a `@version` in a filtered patch, `$populate` on a create or a
patch by id. The model is asked the operation without it; a relation a write
asked for is compared with the caller's own read of it after the write
(`gradeRelation`). Only a top-level operation that travels is dressed, so none
of it reaches the client or a transaction.

**One case in two with a `@guarded` column has a read rule that names it**, and
some name a column a field rule hides (`shape.hiddenInPolicy`, read by
litestone's `genSpec`). A broadcast is graded on the stored row, and only a
rule over a column the writer's answer lacks tells the stored row from the
writer's copy of it.

## Not sent, not graded

Each of these runs on the client, so the tables still move, and decides no cell.

- A transaction, an `asSystem()` call, and the verbs with no route: `upsert`, `upsertMany`, `delete`, `deleteMany`, `exists`.
- A read or write by id whose `where` is more than `{ id }`, and a nested write.
- A filtered patch or remove carrying `$withDeleted`, `$withTemplates` or `$onlyTemplates`: the bulk documents name `$onlyDeleted` and "the like", and do not say what these do.
- Whatever `EXCUSES` marks *run on the client*.

Graded in part:

- A list's `endCursor` is compared only on a page reached by an offset, where it is null. A group list's window is not compared (`FJS-5147`).
- The order of refused rows in `errors`, and of a relation's rows under `$populate`, is not said; both sides are matched whatever the order.
- A refusal with more than one cause (an unfiltered write by a caller the gate also refuses) may answer with any of them.
- `transactional:`, `$select`, `$search`, cursors and `$wrap` are not generated.
- A group list longer than the page is graded on how many groups came and that each is one of them: which come is not said.

## The frames layer

`--through frames` starts the app on a port with the `channels()` plugin and
opens ten sockets: one per principal of `PEOPLE` (the anonymous one included), a
second tab of one principal, and one socket that joined the `box` channel alone.
Every operation runs as before, sent or on the client, and each socket's frames
are then compared with what `owedFrames` says it is owed. The answer and the
tables are still graded first.

**A case's services announce in one of three ways** (`settingsOf`): `channel:
'<name>'`, `channel: () => app.channel('<name>')`, or the `announce()` hook with
no `channel:`.

| A write | Each socket in the channel is owed |
| --- | --- |
| through its service | `<service> created`, `patched`, `removed` or `restored`, once |
| through no service, holding its row | `<service> created`, `updated` or `removed` |
| through no service, holding a count | `<service> changed` with `{ model, operation, count }`, where the read gate admits the socket |
| a row the socket may read after it | the row as `Model.shownTo` shapes it, relations left out |
| a single-row update that takes the row from a socket that could read it | `<service> removed` with the key alone |
| a remove | `<service> removed` with the key alone, where the socket could read the row before |
| other than a remove, to a row that is soft-deleted or a template after it | `<service> changed` with `{ model, operation: 'update', count: 1 }` in place of the row, where the read gate admits the socket |
| to a model another model's read policy reads | `<that service> changed` with `operation: 'regrade'`, where its read gate admits the socket |
| refused, rolled back, or a read | nothing |

Through the `announce()` hook a write on the client announces nothing, and
through a function `channel:` a count reaches no socket: a count names no row
for the function to read its channel off.

**The layer has its own cells** (`frameCells` in `run.ts`): a write, against a
rule that grades a recipient (the gate, the read policy, the field rule,
`@guarded`). A rule has decided when some socket is owed something else with
it switched off; `--cells 64` in `test` is all of them.

Not graded through frames:

- A frame of a model other than the one the operation was called on: a cascade's child writes and a nested write's are announced in an order and a number nothing describes. A regrade is the exception, and it is graded on who is told, never how many times: regrades are coalesced.
- A regrade after a single-row update, which is owed only when the update moved a column the other model's verdict reads.
- A hard delete inside a transaction, on a model whose read rule reads a column the writer is not handed: the count is graded for the statement's writer, and the translation knows only the transaction's.
- A transaction that writes a `Box`, writes one row twice, or writes a row and a bulk statement on one model: whether a frame holds the row as its own step left it or as the commit did is not said.
- The order of one write's frames on a socket.
- Rooms, presence, `channels({ claims })`, tenancy, a custom method, `ctx.dispatch`, a transition, a write of the client that asks for a relation back, an `Idempotency-Key` replay, a reconnect.

## The held-list layer

`--through resource` starts the app as the frames layer does and gives each
principal a Junction client (`createJunctionClient`) where that layer opens a
raw socket. `opening` gives two principals five lists before the first
operation: one ordered by a column a patch can move a row in, one under a filter
and a limit, a second list over a service its principal already holds one of,
one at a limit with no order, and one at an offset. From then on a principal
also holds whatever `findMany` of the case it sent last (`heldBy`), one in four
with its order left off. The matcher is toolbelt's `matchesQuery`, which is what
Sierra hands `resource()`; in half the cases one opening list's matcher judges
no row, so every row it is told of is a reload.

After each operation the layer waits for the marker to reach every client and
for every reload a client started to be answered, then compares each list with
`owedLists`:

| The list's principal is owed | The list |
| --- | --- |
| `changed` for the list's model, a count or a regrade | holds the find's answer, having asked again |
| a frame for every row that moved for it | holds the find's answer: on an ordered first page its first `limit` rows; with no order, rows of the query, all of them where they fit the page |
| no frame for a row that moved for it | is not compared, and is asked again before the next operation |
| frames the frames layer does not grade | is compared only where the find's answer did not move and the operation made no row it then set aside |

The third row is what the documents concede: a write through no service on an
`announce()` service, a count on a function `channel:`, a write that carries no
before-image. The find's answer is the model's own `findMany` for that
principal, so the gate, the row policy and the field rules shape a held row as
they shape a read one.

**`stale` above zero is accepted only where the documents say a browser cannot
know**: past the first page, at the page size with no order, where a row left a
full page, where a patch moved a held row's sort key, and where a created row's
frame crossed an answer in flight. The rows are not compared then and the list
is loaded again, as its screen would. Above zero anywhere else is a disagreement, and so is a
load answered where the find is refused.

**A list's `total` is graded in one direction.** A load answers it exactly. Kept
in step by pushes it is never below what the query matches, and it may run
above: a list cannot tell a removed row it never held from one of its query's.
Where a push crossed an answer in flight the client cannot tell whether the
answer counted a row past the window, so it takes the row as counted and says
it is behind (`FJS-5204`). A list that says so is loaded again before its count
is graded; one that says nothing is held to its count, crossed or not.

**Three things put frames and answers in flight together.** A list owed a reload
asks on alternate operations as the next one starts, so that write's frames
reach the client while the answer is out. One operation in five is not waited
for at all, and the lists are read after the next: a list the first left behind
is not compared (`carried`), and the rest are owed what both operations owe.
And every find a client makes between those two operations is held in an
`after` hook until the second one's frames are in, so its answer was read
before a write the client has already heard of. In one process nothing else
produces that order, and it is the one a slow read gives a browser.

`HELD_REPORT=1` prints how many lists were compared and why each of the rest
was not. The layer shares the frames layer's cells.

Not graded through held lists: `hasMore()`, `more()`, `record()`, `mutate`,
`until`, a reconnect, a list loaded with a lifecycle flag or a relation, a
`total` above what the query matches, and everything § The frames layer leaves
out.

## Open disagreements

`EXCUSES` in `translate.ts`, `FRAME_EXCUSES` in `owed.ts` and `HELD_EXCUSES` in
`held.ts` are the list, one line each with the id; `fli find <id> --show` is the
row. Litestone's own are in its page.

## The hidden exam

A list of planted defects written by a session that has not read this
directory, kept outside the repo and graded by number, so the builder never
learns what it holds. **An exam is spent once its misses have been read**: the
entries then join `self-check.ts`, the ones still unsent marked `weak` with the
reason, and the next grade needs a fresh list. The grades are in
`IDEAS/differential-above-data.md` § Phase 1, § Phase 2 and § Phase 3. The builder's own
list scored 19 of 19 on the day the first exam scored 11 of 24, which is what
the exam is for.

The frames layer's first exam scored 21 of 24 with clean code silent. Two of
its three misses were fair: both sat where a frame is graded on the stored row,
and no case had a read rule over a hidden column until `hiddenInPolicy`. The
third is `weak`: its line runs only in an app with no Data boundary.

The held-list layer's exam scored 14 of 24 with clean code silent, and 14 again
after three widenings made without reading it. Its ten misses were of four
kinds. A list's `total` was not graded at all. No list sat past its first page
under an order a patch can move. A reload never met a write: one was never
restarted mid-operation, and no answer was ever read before a frame the client
had heard. And a regrade the documents leave unsaid was read as none owed.
Each is graded now, and the last interleaving found `FJS-5204` the day it was
built. Five entries stay `weak`, each with its reason.

