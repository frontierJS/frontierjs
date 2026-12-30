---
id: spec-errors
status: partial
dated: 2026-12-30
---

# Idea — Spine entry 8, the error contract: where FrontierJS stands

**The entry is `spec/errors/README.md` and its cases are
`spec/errors/vectors.json`** (`FJS-D2644`). This file is the assessment beside
them: the questions ruled, how the entry stands against the four criteria of
`IDEAS/specifications.md`, and the plan that built it. The envelope an error
travels beside is `IDEAS/spec-envelope.md`.

## Ruled

- ~~**Q1 — Is the error body a profile of RFC 9457, or FrontierJS's own shape?**~~ **Answered 2026-12-11 (`FJS-D2536`): A — a profile of RFC 9457, with `kind`, `retryable` and `errors` as extension members.**
- ~~**Q2 — How is one field error spelled?**~~ **Answered 2026-12-11 (`FJS-D2534`): A — `{ pointer: '/title', detail }` for the body and `{ parameter: '$orderBy', detail }` for the query.**
- ~~**Q3 — What does a bulk write answer when every row was refused?**~~ **Answered 2026-12-11 (`FJS-D2535`): A — 422 carrying the rows; some rows written stays 2xx with `errors`.**
- ~~**Q4 — Does a directive refusal keep `directives`, or become `errors` entries with `parameter`?**~~ **Answered 2026-12-11 (`FJS-D2537`): A — one spelling, `errors` entries with `parameter`; `FJS-D2526` is amended.**
- ~~**Q5 — Where does a class's payload sit in the body?**~~ **Answered 2026-12-12 (`FJS-D2538`): A — one `data` member holding it whole, present only when a class declared one.** Flat members, RFC 9457 § 3.2's own example, would refuse an app's `{ status: 'archived' }`.
- ~~**Q6 — Does this plan build the fault kit, or carry `kind` through?**~~ **Answered 2026-12-12 (`FJS-D2539`): B — build the kit here.** `FJS-D201` and `FJS-D655` ruled `@frontierjs/toolbelt/fault` and named no kind.
- ~~**Q7 — Which words are the fault kinds?**~~ **Answered 2026-12-12 (`FJS-D2540`): A — eight new words beside conduit's fifteen, twenty-three in all, every refusal carrying one.** gRPC's codes as they are would rename conduit's: its `aborted` is a race and conduit's is a caller who left.

## 1. Against the four criteria

| Criterion | Standing |
| --- | --- |
| Host-neutral semantics | Stated in the entry's § 1. The fault kinds are a list any host can hold; which kind a failure is stays with the host that saw it. |
| A JSON form | RFC 9457's, with the extension members the entry's § 1 names. Junction's OpenAPI document carries a schema of it; no standalone JSON Schema exists. |
| Conformance vectors | The vectors file: pointers, what a status says, the fault kinds, what a thrown value becomes, what may be said outside development, and 19 requests asked of a real app over HTTP and as a socket frame. A write of many is four cases of `spec/envelope/vectors.json`. |
| A second implementation | None. The `pointers`, `kinds`, `faults` and `requests` groups need no junction type; `thrown` describes a failure by its properties. |

Readers: `packages/junction`: `bun test test/error-vectors.test.ts`, and for
the `faults` cases `packages/toolbelt`: `bun test/run.js fault`. Sierra's
`toFieldErrors` reads the `errors` list in a form, and is graded by its own
suite and by `example`'s `verify:values`, not by this file.

## 2. The body

Stated in `spec/errors/README.md` § 1.

## 3. The plan

### Phase 0 — Probe and rule

Goal: the forks answered before a line moves.
Done when: Q1–Q4 are struck.

- [x] 0.1 Probe a real app on every wire and file what is wrong
  - `FJS-4798`–`FJS-4803`. Precedent read: RFC 9457, JSON:API, Standard
    Schema, AIP-193, Elasticsearch's bulk.
- [x] 0.2 Q2 and Q3 ruled (`FJS-D2534`, `FJS-D2535`)
- [x] 0.3 Q1 ruled (`FJS-D2536`)
- [x] 0.4 Q4 ruled (`FJS-D2537`)

**Done 2026-12-11.** The probe found the envelope sound and the error side
split across three detail shapes and about 33 hand-written bodies. The owner
asked what RFC 9457 gains before taking it, and § 1.1 is the answer given.

### Phase 1 — The cases, as data

Goal: the vectors file, now `spec/errors/vectors.json`, states the body.
Done when: junction's reader runs it at the owner and against a real app.

- [x] 1.1 The precedence rows of `errors.snapshot.md` as cases: what was
  thrown, the status, `retryable`, the payload's keys
- [x] 1.2 Field and query entries: each row of § 1's second table, in the
  ruled spelling
- [x] 1.3 A write of many, added to `envelope-vectors.json`

**Done 2026-12-12.** 80 cases, asked at the owner and of a real app over HTTP
and as a socket frame, and four cases of a write of many in the envelope's
file. The serializer was built beside them, so no row waited as a
`test.failing`.

### Phase 2 — One serializer

Goal: every refusal an app can answer leaves through `errorResponse`.
Done when: Phase 1's failing rows pass and `junction errors` regenerates clean.

- [x] 2.1 `@frontierjs/toolbelt/fault`, and `kind` through `toFrameworkError`
- [x] 2.2 Field entries written in one constructor; a path becomes a pointer
  at the boundary (`FJS-4801`)
- [x] 2.3 Filter, `$orderBy`, `$select`, cursor and directive refusals answer
  `parameter`; `directive-vectors.json` and its three readers move with it
  (`FJS-D2537`)
- [x] 2.4 A refused row through the boundary, the envelope kept, 422 when none
  written (`FJS-4798`)
- [x] 2.5 Raw routes and the hand-written 404s through `errorResponse`
  (`FJS-4799`); `Allow` on a 405 (`FJS-4800`)
- [x] 2.6 The RFC 9457 members and media type, `FrameworkError.code` renamed
  `status` at every reader in the same change

**Done 2026-12-13.** `@frontierjs/toolbelt/fault` holds the kinds and each
litestone class names one. Every refusal junction, orion, mcp, haven and
conduit's receiver route answer leaves through `errorResponse`, and a 405
carries `Allow`. Two refusals junction makes itself are named by conduit's
words: an open breaker is `circuit_open` and a full server `overloaded`.
Devtools' own console answers keep their shape, being no API's.

### Phase 3 — The readers

Goal: one reader of the body on the client side.
Done when: `example` `verify` and `basecamp` `verify` pass on a form that
shows a field error from each boundary.

- [x] 3.1 The browser client throws the body's members, not the body nested
- [x] 3.2 sierra's `toFieldErrors` and `toConflict` read one shape
- [x] 3.3 Apps, site-kit, mcp and conduit's peer

**Done 2026-12-13, with basecamp's and workbench's drives owed.** The
browser client throws the body's members flat, and sierra, ui, the example,
the website's samples, basecamp, workbench and the smaller packages read
them. `example`: 23 drives pass, the main `verify` and every one `fli done`
names among them, and `website`: `verify` passes.
`verify:ui` stops at the product filter's second opening, a step that makes no
request (`FJS-4805`). No basecamp or workbench drive was run: `basecamp verify`
resets a development database.

### Phase 4 — The entry, written

Goal: this file states the rules its vectors pin, as `spec-envelope.md` does.
Done when: `specifications.md` § 13 points here and its criteria table is filled.

- [x] 4.1 Rewrite § 2 against the vectors and drop § 1
  - § 1 is the criteria table now. What an app answered before is `FJS-4798`
    to `FJS-4801`, closed.
