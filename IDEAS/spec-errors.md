---
id: spec-errors
status: partial
dated: 2026-12-11
---

# Idea — Spine entry 8, the error contract: the spec draft

The long form of `IDEAS/specifications.md` § 13. **The cases are data:
`packages/junction/test/fixtures/error-vectors.json` is the origin, and § 2
states the rules those cases pin.** The envelope an error travels beside is
`IDEAS/spec-envelope.md`.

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
| Host-neutral semantics | Stated in § 2. The fault kinds are a list any host can hold; which kind a failure is stays with the host that saw it. |
| A JSON form | RFC 9457's, with the extension members § 2 names. Junction's OpenAPI document carries a schema of it; no standalone JSON Schema exists. |
| Conformance vectors | 80 cases: pointers, what a status says, what a thrown value becomes, what may be said outside development, and 19 requests asked of a real app over HTTP and as a socket frame. A write of many is four cases of `envelope-vectors.json`. |
| A second implementation | None. The `pointers`, `kinds` and `requests` groups need no junction type; `thrown` describes a failure by its properties. |

Readers: `packages/junction`: `bun test test/error-vectors.test.ts`. Sierra's
`toFieldErrors` reads the `errors` list in a form, and is graded by its own
suite and by `example`'s `verify:values`, not by this file.

## 2. The body

The cases are `packages/junction/test/fixtures/error-vectors.json`, and a
write of many is in `envelope-vectors.json` beside it.

```json
{
  "type": "about:blank",
  "title": "Conflict",
  "status": 409,
  "detail": "Post: slug \"p1\" is already taken.",
  "kind": "duplicate",
  "retryable": false,
  "instance": "fa1cf2de1d4c46edbba15150149fbba6",
  "errors": [{ "pointer": "/slug", "detail": "is already taken" }]
}
```

- **The body is RFC 9457's, as `application/problem+json`** (`FJS-D2536`).
  Six members are always present: `type`, `title`, `status`, `detail`, `kind`
  and `retryable`. `title` is RFC 9110's phrase for the status, `detail` the
  sentence for this occurrence, and `type` is `about:blank` until a host
  defines a type of its own.
- **`instance` is the request's correlation id**, present wherever the request
  was given one. A refusal before a request has an id carries none.
- **One place turns a thrown value into this body** (Invariant 4). A raw
  route, a refused row of a write of many and a socket frame all answer it.
- **`kind` is one of twenty-three fault kinds** (`FJS-D2540`), listed with
  their three columns in `@frontierjs/toolbelt/fault`. The thrower names it,
  as each litestone error class does; where it names none the status answers,
  and a 409 answers `contended` when retryable and `refused` otherwise.
  A fault of a call to another system keeps conduit's word, so an outage
  elsewhere reads apart from a defect here.

  | Kind | Says | Status | Retryable | Who acts |
  | --- | --- | --- | --- | --- |
  | `invalid_request` | the request is wrong as written | 400, 422 | no | the caller fixes it |
  | `unauthenticated` | no credential that works | 401 | no | the user signs in |
  | `forbidden` | this caller may not | 403 | no | the user asks for access |
  | `not_found` | nothing here for this caller | 404, 410 | no | the caller |
  | `contended` | another writer got there first | 409 | yes | the caller reads again and re-applies |
  | `duplicate` | a value that must be unique is taken | 409 | no | the user picks another |
  | `refused` | well formed, and a rule or the row's state forbids it | 402, 409 | no | the user changes the state first |
  | `rate_limited` | asked too fast | 429 | after the wait | the caller waits |
  | `timeout` | ran out of time | 408, 504 | yes | the caller, then the operator |
  | `unavailable` | cannot serve now | 503 | yes | the caller waits |
  | `not_implemented` | no such function here | 405, 501 | no | the caller |
  | `internal` | a defect of this app | 500 | no | the operator, by `instance` |

- **`retryable` says whether the same request could succeed.** It is the
  kind's own answer unless the thrower said otherwise of this request, and a
  request whose outcome is unknown is never retryable.
- **`errors` is one list for everything wrong with the request**
  (`FJS-D2534`, `FJS-D2537`): `{ pointer, detail }` for the body, a pointer
  being RFC 6901 and the empty pointer the whole payload, and `{ parameter,
  detail }` for the query, a refused directive included. A count refused adds
  `value` and `max` beside the list, and an unknown `$` name adds `available`.
  In process an entry is `{ path, message }` or `{ parameter, message }`, the
  shape litestone throws.
- **`data` is the payload the thrown class declared, whole** (`FJS-D2538`),
  and absent when it declared none.
- **A refused row of a write of many is `{ data, error }`**, `error` being
  this body without `instance`. None written is a 422 whose `data.errors`
  holds the rows (`FJS-D2535`).
- **A 401 carries `WWW-Authenticate`, a 405 `Allow`, a limiter's refusal
  `Retry-After`.**
- **A 500 outside development says nothing of its cause.**
- **A numeric `code` on a thrown value is not a status.** `status` and
  `statusCode` are.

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

Goal: `packages/junction/test/fixtures/error-vectors.json` states the body.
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
