---
id: differential-above-data
status: proposed
dated: 2026-12-30
---

# Idea — the differential run above the Data realm: HTTP, live frames and the held list

Litestone's differential run (`packages/litestone/docs/differential.md`) builds random
schemas, principals and operation lists and grades every answer against a model written
from the docs. It calls `db.*` directly, so nothing above the Data realm is graded by it.
This plan replays the same cases through Junction: over HTTP, through the live frames
each connected principal receives, and into the list a client resource holds. Each is
graded against the same model.

**Why.** The run is about 2,300 lines and found defects 9,200 tests had missed. The
Junction request-path hunt (`IDEAS/bug-hunt.md`) then proved 50 bugs by reading, 28 of
them high, and left about 733 leads unchecked. Several were Junction giving a different
answer from the Data realm for the same call: a write by id reaching outside the call's
filter, a live frame carrying a populated relation. A hunt is one read and nothing stops
those returning. A run in `bun run test` does.

**What it does not do.** It adds no performance measurement: the count ratchets already
exist (`packages/litestone/bench/statements.mjs`, the mesa and sierra baselines). Its
performance value is indirect, in § What this makes safe.

## Read off the tree 2026-12-30

Read from source by one agent pass and spot-checked. Phase 0 then ran it: the rows it
corrected are corrected here, and § What Phase 0 found has the measurements.

**What exists and is reused:**

- `packages/junction/test/request-path-kit.ts` boots an app from a schema string and an
  in-memory database (`mkApp`), and gives `http()` and `ws()`. A model service is
  `createService({ name, model, channel })`.
- `request(app)` in `packages/junction/src/testing/index.ts` answers a request with no
  socket. Frames need a real port.
- `createApp({ auth: { verifySession } })` is the seam for a principal. The kit's
  `sessionFor` merges defaults (`role: 'member'`, `verifiedAt`) onto it, so this run
  passes its own `verifySession` that returns the generated principal as it is.
- `gradeRecipients` in `packages/junction/src/transport/channels.ts` re-reads the stored
  row and shapes each frame per principal with `db.$readAs`.
- The held list lives in the Junction client: `resource()` in
  `packages/junction/src/client/index.ts`. Sierra's `createResource` wraps it.
- `verifyTransportParity` (`packages/testing/src/parity.ts`) compares HTTP with WS for
  one call per method. Nothing compares either with the Data answer, and nothing
  generates requests.

**Junction is not a thin pipe.** Each row below is a place the HTTP answer differs from
the direct call by design, so the run needs a sentence for it or leaves it out:

| Direct call | Over HTTP |
| --- | --- |
| a gate refuses an anonymous caller with `AccessDeniedError` | 401 from the `gateAuth` pre-check |
| a write by id matches no row | 403 when the caller can read the row under the same flags, 404 when not (`FJS-1750`) |
| an unknown key in a payload reaches litestone | Junction's derived validator answers 400 first |
| a create names its `id`, or a write names a stamp | dropped in silence, and the id is assigned |
| a write names a `@guarded` column: `AccessDeniedError` | 400, refused by name (`FJS-1970`) |
| a write nests a relation (`box: { connect }`) | 400 `boxId is required`: no HTTP form |
| `restore` answers a list | by id, the row, or 404 when nothing was restored |
| `createMany` | an array body is one `create` per row |
| `updateMany`, `removeMany` | a filter patch or remove is one write per row, and needs `allowBulk` |
| `upsert` | a patch when the body has an id, a create when it has none |
| `remove` with `withDeleted` | 400 on a soft-delete model |
| the error's class name | absent from the body: status, `kind`, `errors[]` and `data` are what is left |

**Verbs with a route:** `findMany`, `findManyAndCount`, `findUnique`, `aggregate`,
`groupBy`, `create`, `update`, `remove`, `restore`, and `findFirst` and `count` through
`find`. **A different operation over HTTP:** `createMany`, `updateMany`, `removeMany`
(one write per row). **Without one:** `exists`, `upsert`, `upsertMany`, `delete`,
`deleteMany`, `$transaction` and `asSystem()`.

## Research (2026-12-30)

- **A model beside the implementation, fed the same random input, is how Cedar is
  shipped.** AWS runs its Rust authorization engine against an executable model by the
  million cases, and a release requires the model and the differential tests to be
  current. It found bugs in a third-party parser and in the language design.
  ([Amazon Science](https://www.amazon.science/blog/how-we-built-cedar-with-automated-reasoning-and-differential-testing),
  [paper](https://www.amazon.science/publications/how-we-built-cedar-a-verification-guided-approach),
  [Lean port](https://aws.amazon.com/blogs/opensource/lean-into-verified-software-development/))
  This is the nearest precedent: access rules, a model, random cases.
- **An HTTP fuzzer finds little without state.** RESTler's result is that a request is
  only interesting after the requests that created what it names
  ([ICSE 2019](https://patricegodefroid.github.io/public_psfiles/icse2019.pdf)).
  Schemathesis derives cases from the schema and reported 1.4 to 4.5 times the defects
  of the next tool on each target, grading on status rules and response shape because it
  has no model of the right answer
  ([ICSE 2022](https://arxiv.org/pdf/2112.10328)). The generator here already makes
  stateful sequences and the model already knows the right answer, which is the part
  those tools lack.
- **A client that syncs can be graded without seeing inside it.** *Mysteries of Dropbox*
  modeled what each client should hold after a run of operations and found data loss
  the vendor then reproduced
  ([ICST 2016](https://www.cis.upenn.edu/~bcpierce/papers/mysteriesofdropbox.pdf)).
  Phase 3 is the same question asked of a held list.

## How it works

One case is one schema, some principals and an operation list, as now. The run boots a
Junction app over that schema with one service per model, and for each operation:

1. **Asks the model**, as now: the answer, the events and the tables.
2. **Translates.** A pure function turns the operation into a service call, and the
   model's answer into the status, `kind` and body Junction owes. It holds only
   Junction's own sentences (the table above), each with its source. Data rules stay in
   `model.mjs` and nowhere else.
3. **Sends the call** as that principal. An operation with no route (the second verb
   list above) runs on `db` directly, so the tables stay as varied as the generator
   makes them and those writes still announce.
4. **Compares** the answer, then the tables, then per layer: the frames each socket
   received, and the list each resource holds.

**A disagreement has four ends.** Three are litestone's: the model was wrong, the docs
do not say, or the code is wrong. The fourth is new: the translation was wrong. A
Junction behavior with no sentence in `packages/junction/docs/` or the `api-hazards`
skill joins an *Observed only* list, and the generator stops producing a case the docs
leave open (`FJS-597`).

**Each layer is proved to see.** A layer joins `test` with a planted defect in
`self-check` and a `--cells` floor of its own. The first clean zero the litestone run
printed came from a generator that produced nothing the defect could touch.

## What each piece buys

| Piece | One level simpler | What the extra buys | Verdict |
| --- | --- | --- | --- |
| HTTP graded against the model | compare HTTP with a second, direct litestone client | nothing is saved: the translation is needed either way, and the model already says which rule decided | keep, Q2 |
| Frames, per principal | grade only the writer's own answer | who else is told is where a row leaks; no test generates it | keep |
| The held list | stop at frames | a frame can be right and the list still stale; the oracle is free (a held list equals a fresh `find`) | keep, after Phase 2 |
| Sierra's `createResource` | the Junction client's `resource()` | Sierra's schema-built matcher | cut, § Added later |
| A hidden exam per layer | the planted defects alone | the builder wrote those; stage 1's "no holes" line stood beside two misses | keep |
| WS method calls | HTTP only | `verifyTransportParity` already holds HTTP and WS together | cut |

## Open questions

Graded by `decision-rules` on 2026-12-30. Q1 was graded before the seam map showed all
three layers are Junction's, and its recommendation here differs from that pass.
Q6 came out of Phase 0 and was graded the same day.

- ~~**Q1 — Where does the run live?**~~ **Answered 2026-12-30 (`FJS-D2633`): A — `packages/junction/differential/`, unshipped, importing litestone's `differential/gen.mjs` and `model.mjs` by relative path.**
  - **A** — `packages/junction/differential/`, unshipped, importing litestone's
    `differential/gen.mjs` and `model.mjs` by relative path.
  - **B** — `packages/testing/differential/`, unshipped, the same imports.
  - **Recommend A** — the code under test in all three phases is Junction's, the
    litestone run lives in the package it grades, and a Junction change then runs it in
    Junction's own `test`. Inside litestone is refused by Invariant 1. The
    `decision-rules` pass returned B at confidence 2 without that fact. Reopen B when a
    layer outside Junction joins (Sierra's `createResource`). Confidence 2.

- ~~**Q2 — What is the HTTP answer compared with?**~~ **Answered 2026-12-30 (`FJS-D2634`): A — the model's prediction, translated.**
  - **A** — the model's prediction, translated.
  - **B** — a second litestone client running the same case directly.
  - **Recommend A** — B inherits whatever litestone gets wrong and needs the same
    translation. A also keeps the decided-cell count, which is what says a run saw
    anything. Confidence 3.

- ~~**Q3 — What is compared when the body cannot tell two errors apart?**~~ **Answered 2026-12-30 (`FJS-D2635`): A — status, `kind`, and `errors[]` or `data` where present. Never the `detail` text.**
  `VersionRequiredError` and a validation refusal are both 400 `invalid_request`, and
  `SoftDeletedUniqueError` and a unique conflict are both 409 `duplicate`.
  - **A** — status, `kind`, and `errors[]` or `data` where present. Never the `detail`
    text.
  - **B** — also match `detail`.
  - **Recommend A** — `detail` is prose for a person. Whether a client should be able
    to tell those pairs apart is a separate question for the error contract
    (`FJS-D2534` to `FJS-D2540`); 0.3 records it as a lead. Confidence 2.

- ~~**Q4 — Which client holds the list in Phase 3?**~~ **Answered 2026-12-30 (`FJS-D2636`): A — the Junction client's `resource()`, in bun.**
  - **A** — the Junction client's `resource()`, in bun.
  - **B** — Sierra's `createResource`, which needs `initJunction` and a generated
    schema module.
  - **Recommend A** — the apply logic is in the Junction client and already runs
    against a real server in `packages/junction/test/window.test.ts`. Confidence 3.

- ~~**Q5 — Does the fixed run join Junction's `bun run test`?**~~ **Answered 2026-12-30 (`FJS-D2637`): A — yes when 0.1 measures it under 30 seconds; sweeps stay by hand.**
  - **A** — yes when 0.1 measures it under 30 seconds; sweeps stay by hand.
  - **B** — its own script and a CI phase.
  - **Recommend A** — the litestone run sits in `test` and that is what caught its
    regressions. Over 30 seconds, B. Confidence 2.
  - Measured in 0.1: the fixed run's 1,000 cases take 22 seconds in four shards,
    unoptimized. A holds, with less room than expected.

- ~~**Q6 — May the translation cite a draft spec in `IDEAS/`?**~~ **Answered 2026-12-30 (`FJS-D2644`): The three entries left IDEAS/ for spec/, so the translation cites an entry by its path and section, or a package document, and never a paper. What option A needed still holds: each row carries a path or a ruling id, the run fails on one that does not resolve, and a row cites the entry's vectors case where one covers it.** The envelope, the error
  Asked because the envelope, the error kinds and the directives were stated most
  fully in three papers under `IDEAS/`. The owner moved them: an entry is
  `spec/<entry>/README.md` with its `vectors.json` beside it, and a paper sentence
  with no ruling or entry behind it stays *observed only*.

## Phase 0 — Measure what travels

Goal: know the cost of a case and how much of the generated space survives the trip,
before anything is kept.
Done when: the tables from 0.1 to 0.3 and the list from 0.4 are in this file under
*What Phase 0 found*.

- [x] 0.1 Boot one generated schema as a Junction app (a service per model, a
      `verifySession` that returns the principal untouched) and time it: boot per
      case, a request through `app.http.fetch`, a request over a port.
- [x] 0.2 Translate the fixed run's operations (seed 1, 250 cases, 4 shards) and
      count the share with a route, and how many of the 307 decided cells are decided
      by an operation that has one.
- [x] 0.3 Find the sentence for each row of § Junction is not a thin pipe, and for
      the envelope, `$populate` against `include`, and whether a filter patch is one
      transaction.
- [x] 0.4 Replay cases over HTTP with a throwaway translation and list every
      disagreement by which of the four ends it is. Run on 1,000 cases, not 20: a
      case costs milliseconds.

**Done 2026-12-30.** A case is cheap, 97% of requests agree with the model once the
translation has eight rows, and what is left is three families that are Junction's to
answer. The scripts are in `.cache/differential-above-data/` (`replay.ts` is the
throwaway translation, `leads.ts` reproduces each lead alone).

### What Phase 0 found (2026-12-30)

**Cost (0.1).** Boot is 3.4 ms a case in-process and 4.4 ms on a port; a request is
0.23 ms and 0.63 ms. The fixed run's 1,000 cases, with the model and a read of every
table after each operation, take 44 seconds in one process and 22 in four.

**What travels (0.2).** Of the fixed run's 29,064 operations, 44% are `asSystem()`
seeding, 28% have a direct route, 13% a looser one, 10% none, and 5% are transactions.

| Of the 307 decided cells | Cells |
| --- | --- |
| decided by an operation with a direct route | 145 |
| adding `count` and `findFirst` through `find` | 166 |
| adding the three bulk verbs, once predicted per row | 218 |
| no route: `upsert` 32, `upsertMany` 28, `delete` 10, `exists` 9, `deleteMany` 8, a transaction 1, a nested create 1 | 89 |

**Sentences (0.3).** Of 20 behaviors asked about, 15 have a sentence in a document and
5 rest on a test alone (a gate's 403, a get of a hidden row, `upsert`, `restore` and
`aggregate` over HTTP). With no sentence anywhere: what a 403 body carries, whether
`$populate` applies the included model's gate, what `$onlyDeleted`, `$withTemplates`
and `$onlyTemplates` do, and the status of a bulk patch that carries a `@version`. Four
places disagree with each other:

- `packages/junction/AGENTS.md` says a `@guarded` key in a body is removed and the
  write proceeds. The `api-hazards` skill and `test/unknown-keys.test.ts` say refused
  by name, and the replay got 400.
- `packages/junction/errors.snapshot.md` maps `AccessDeniedError` to 403, and
  `packages/litestone/docs/access-control.md` has one carrying 401.
- The error draft stated 422 for a bulk write whose every row is refused, and the
  envelope draft said the tree does not answer that way yet (`FJS-4798`, closed).
  Settled when the entries moved to `spec/`: the stale sentence is gone and the
  `many-none-written` case passes.
- `README.md` and `docs/guide/services/validation.md` say unknown fields are stripped.
  That is the hand-written validator; a model service answers 400.

**The replay (0.4).** Seeds 1 to 1,000, direct routes only: 7,620 requests, 7,404 agree
(97.2%). `count` and `findFirst` through `find` agreed in all 302 of a 400-case run. The
bulk verbs agreed in 284 of 676 against the statement's prediction, which is the
measure of how different an operation they are. The 216 disagreements, all of them:

| Family | Requests | Which end |
| --- | --- | --- |
| `aggregate` and `groupBy` refuse `$withDeleted`, `$onlyDeleted`, `$withTemplates` and `$onlyTemplates` by name | 134 | the documents: `api-hazards` says every read carries `$withDeleted`, and litestone's `aggregate` honors all four |
| a patch by id carrying `$onlyDeleted` | 54, and it ended 31 cases | the code |
| a stranger is answered 403 where a gate refused | 28 | not said |

**Leads, reproduced alone** (`leads.ts`, `lead3.ts`) **and filed 2026-12-30.**

1. **A patch by id neither applies `$onlyDeleted` nor refuses it.** `PATCH
   /box/1?$onlyDeleted=true` on a live row answers 200 and writes it, where
   `db.box.update({ …, onlyDeleted: true })` answers `null`. On a deleted row it
   answers 404, where the direct call writes it. `update` in
   `packages/junction/src/core/litestone.ts` reads `withDeleted` and `withExpired`
   and nothing else. Filed `FJS-5135`.
2. **`aggregate` refuses the four flags**, loudly, so nothing is wrong on the wire.
   The sentence and the code disagree, and which one moves is the owner's: `FJS-D2631`.
3. **A stranger gets 403, not 401, in two places.** On `restore` when the model's read
   level is open and its update level is not (`@@gate(0.1.5.8)`; with every level at 3
   it is 401): `restore` is missing from `OP_FOR_METHOD`, a defect, `FJS-5136`. From
   the gate of a model named in `$populate`: an owner question, `FJS-D2632`.

Until each closes, 1.2 leaves its cases out by the row's id, as the litestone run's
`KNOWN` does.

**What the translation needed**, each a row for 1.2: the last six rows of § Junction is
not a thin pipe as they now stand, plus two the table does not hold. A model with no
gate and no rule answers 403 to a stranger too. A stranger refused by anything other
than the called model's gate gets 403.

## Phase 1 — HTTP

Goal: every generated operation with a route is graded over HTTP against the model.
Done when: several `--shards 4 --seconds 60` sweeps from fresh seeds are clean, the
self-check catches its planted defects, and the hidden exam's grade is recorded here.

- [ ] 1.1 Move the case loop, the comparisons and the shrinker out of
      `packages/litestone/differential/run.mjs` into a module that takes its executor
      as an argument. Litestone's fixed run still decides 307 cells.
- [ ] 1.2 The translation: operation to service call, prediction to status, `kind`
      and body. Pure, one table row per sentence from 0.3, a closed set that throws
      on a verb it does not know. A row cites a rule of `spec/` by its id
      (`errors.kind.named`, `FJS-D2646`), a package document or a ruling id, and the run fails on one that does
      not resolve (`FJS-D2644`).
- [ ] 1.2a An assigned id in the model. Litestone's tables are `AUTOINCREMENT`, so
      a create over HTTP lands on the highest id the table ever held plus one. Find
      the sentence, give `model.mjs` the high-water mark, and have the generator aim
      later operations at the id the row got.
- [ ] 1.2b A bulk call predicted as what the docs say it is: one write per readable
      row, a savepoint each, the rows written in `data` and a pair per refused row
      in `errors`. Covers an array create and a filter patch and remove.
- [ ] 1.2c Service-shaped operations in the generator for what 1.2b needs and the
      statement verbs do not produce: a filter that is never empty, `allowBulk` on
      and off.
- [ ] 1.3 The runner: boot per case, send as the principal, run routeless operations
      on `db`, compare the answer and the tables. `--through http`. A failure prints
      a replay line and the shrunk case as requests.
- [ ] 1.4 Cells: an operation counts for a rule only when the rule decided it and the
      call went over HTTP. A `--cells` floor for the fixed seeds.
- [ ] 1.5 `self-check` with planted defects in a copy of Junction's `src/`, each with
      an anchor: a swapped status, a write by id that ignores the filter, a `$`-key
      that reaches the query, a wrong `total`, a dropped field that lands.
- [ ] 1.6 A separate session writes a hidden exam of planted defects, kept outside
      the repo and never shown to the builder. Grade against it on clean and planted
      code.
- [ ] 1.7 File what it finds through `fli file`; an excuse names its row and goes
      when the row closes.
- [ ] 1.8 A new `docs/differential.md` in junction (rules a change must keep, what
      the translation rests on, observed only, not generated), a paragraph in
      Junction's `CLAUDE.md` § proving a change, and the fixed run in `test` per Q5.

## Phase 2 — Live frames

Goal: for every write, each connected principal receives the frame the model's read
and field rules say it should, and no other.
Done when: the same three proofs as Phase 1, for `--through frames`.

- [ ] 2.1 One socket per principal, joined to each model's channel. After each
      operation, write a marker row and wait for its frame on every socket before
      reading what arrived (the pattern in
      `packages/junction/test/frame-is-graded-on-the-stored-row.test.ts`). No sleeps.
- [ ] 2.2 Expected frames, derived from the model and never from `$readAs`, which is
      what Junction itself grades with: readable after the write is `created` or
      `patched` with the row as that reader's field rules shape it; readable before
      and not after is `removed` with the key alone; neither is nothing.
- [ ] 2.3 Run what a bulk statement announces (`changed`) and find its sentence, or
      leave bulk writes out of this layer by name.
- [ ] 2.4 Planted defects (a frame graded on the payload, a relation in the frame, a
      frame to a reader the row's policy hides it from), a cells floor and a fresh
      hidden exam.

## Phase 3 — The held list

Goal: after any run of writes, the list a principal's resource holds equals what a
fresh `find` with the same filter returns for that principal.
Done when: the same three proofs, for `--through resource`.

- [ ] 3.1 One `resource()` per principal over a generated filter and window. After
      each operation and its marker, compare the held rows with the model's
      prediction for that `find`.
- [ ] 3.2 Planted defects (a patched row that left the filter stays, a removed row
      stays, a created row lands outside the window), a cells floor and a hidden exam.
- [ ] 3.3 `IDEAS/bug-hunt.md` § Hunted so far says the request path, frames and the
      held list are graded by this run, as it says of litestone.

## What this makes safe

Named so the plan is priced with it in view; none of it is in scope.

- **One policy evaluator.** `IDEAS/kernel-and-projections.md` step 2 replaces the two
  policy compilers (`compileSql` and `evalJs`) with one. It was deferred, and the
  shipped paper kept both. A change that deep to how every row is graded needs every
  layer watching.
- **Junction's bulk path.** A filter patch is one write per row. Collapsing it to a
  statement is a performance change this run could grade.
- **The 733 unchecked leads** (`FJS-5086`). A lead the run reproduces is proved without
  a reader.

## Added later

- **Sierra's `createResource`** when a defect turns up in its matcher that the Junction
  client's list does not show.
- **Mesa: an update equals a fresh render, and server HTML equals client DOM.** The same
  idea with a different generator and no hand-written model. Its own paper once Phase 1
  shows what a second layer costs.
- **Real tokens and cookies** through `@frontierjs/auth`, when `FJS-5085` (shared
  cookies) is taken up.
- **What litestone's run has not built** (two-hop paths, many-to-many `connect`,
  `@from`, `@encrypted`) arrives here when it arrives there.

## Risks

- **The translation grows into a second model.** It may hold only what Junction adds,
  one row per sentence. A Data rule appearing in it is the signal to stop and move the
  rule to `model.mjs`.
- **Junction's docs say little.** If 0.3 sorts most rows into *not said*, Phase 1's
  first output is a list of sentences for the owner to rule, and the run grades less
  until they are written. 0.4 shows which before the build starts.
- **A case costs a boot.** A slow boot makes 1,000 cases too long for `test`. 0.1
  measures it and Q5 has the fallback.
- **Frame timing.** A wait that guesses makes a flaky run that gets switched off. The
  marker row is the only wait.
- **Shared tree.** 1.1 edits a file litestone's `test` runs. It lands alone, with the
  307-cell fixed run as its proof.
