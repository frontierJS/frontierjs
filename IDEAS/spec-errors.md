---
id: spec-errors
status: proposed
dated: 2026-12-11
---

# Idea — Spine entry 8, the error contract: the spec draft

The long form of `IDEAS/specifications.md` § 13. **Nothing here is built: § 1
is what a real app answered on 2026-12-11, § 2 is the body as ruled, and the
plan is § 3.** The envelope an error travels beside is `IDEAS/spec-envelope.md`.

## Ruled

- ~~**Q1 — Is the error body a profile of RFC 9457, or FrontierJS's own shape?**~~ **Answered 2026-12-11 (`FJS-D2536`): A — a profile of RFC 9457, with `kind`, `retryable` and `errors` as extension members.**
- ~~**Q2 — How is one field error spelled?**~~ **Answered 2026-12-11 (`FJS-D2534`): A — `{ pointer: '/title', detail }` for the body and `{ parameter: '$orderBy', detail }` for the query.**
- ~~**Q3 — What does a bulk write answer when every row was refused?**~~ **Answered 2026-12-11 (`FJS-D2535`): A — 422 carrying the rows; some rows written stays 2xx with `errors`.**
- ~~**Q4 — Does a directive refusal keep `directives`, or become `errors` entries with `parameter`?**~~ **Answered 2026-12-11 (`FJS-D2537`): A — one spelling, `errors` entries with `parameter`; `FJS-D2526` is amended.**

## 1. What an app answers today

Probed against a junction app over HTTP, the socket and an in-process call.

| Asked | Answer |
| --- | --- |
| a thrown `FrameworkError` | `{ name, message, code, data }`, `data: null` when none; `retryable` only where the class states one. `name` restates the status: a version race, a duplicate value and an illegal move are all `Conflict`. |
| a 401 | the same body, and `WWW-Authenticate: Bearer` |
| a 500 outside development | `message` is `Internal Server Error (correlation id: …)`; the id is in the sentence and in no member |
| a 405 from a service | no `Allow` header (`FJS-4800`) |
| an unknown service or path | `{ name, message, code }` with no `data`, written by hand |
| a raw route's refusal | `{ error: '…' }` at 30 sites and `{ message }` at 2, in junction, orion and mcp (`FJS-4799`) |
| the browser client | throws an `Error` whose `code` is the status and whose `data` is the whole body, so the field list is `err.data.data` and `retryable` is `err.data.retryable` |
| a refused row of a bulk write | `{ data, error: { name, message, code? } }`: no field list, and litestone's row keeps its class name and no status (`FJS-4798`) |

A wrong request answers its detail in three shapes (`FJS-4801`):

| Wrong | `data` |
| --- | --- |
| a body field, by junction's validator | `[{ field: 'title', message }]` |
| a body field, by litestone | `[{ path: ['slug'], message }]` |
| an unknown filter or `$orderBy` key | `[{ field: 'nope', message }]` |
| an unknown `$select` key, a cursor not minted here | `[{ path: ['select', 'nope'], message }]`, `[{ path: ['$after'], message }]` |
| a directive refused by name or value | `{ directives: ['$limit'], value, max }` (`FJS-D2526`) |

### 1.1 What RFC 9457 buys, piece by piece

| Piece | Without it | What it buys | What it costs |
| --- | --- | --- | --- |
| `status`, `title`, `detail` | `code`, `name`, `message` | the body two large frameworks already write and generic clients already read, so the entry is a profile and not a format to govern | the rename: 26 reads in junction's source, about 20 in apps and site-kit, roughly 175 test assertions across eight packages |
| `application/problem+json` | `application/json` | an error is recognized without reading the status | one header and the client's check of it |
| `type` | nothing | a URI a host can hang a page on; `about:blank` until one does | nothing until used |
| `instance` | the id inside a 500's sentence | the correlation id as a member | one line; B could add a member of its own |
| `kind`, `retryable`, `errors`, one serializer | the same | nothing: both options build these | the same |

**The RFC fixes no defect that today's members would leave standing.** Every
row of § 1 is closed by Phase 2 under either. The owner asked what it gains and
took it for the goal in `specifications.md`: a framework adopting this entry is
asked for a body it likely already answers (`FJS-D2536`).

## 2. The body, as ruled

```json
{
  "type": "about:blank",
  "title": "Conflict",
  "status": 409,
  "detail": "Post: slug \"p1\" is already taken.",
  "kind": "conflict",
  "retryable": false,
  "errors": [{ "pointer": "/slug", "detail": "is already taken" }]
}
```

- **The body is RFC 9457's, as `application/problem+json`** (`FJS-D2536`).
  `status` is the response's status, `title` its phrase, `detail` the sentence
  for this occurrence, and `instance` the correlation id where there is one.
  `type` is `about:blank` until a host defines a type of its own.
- **One place turns a thrown value into this body** (Invariant 4): the
  precedence of `errors.snapshot.md`, then the serializer. A raw route, a
  refused bulk row and a socket frame all answer it.
- **`kind` is the fault's category** (`FJS-D201`, `FJS-D655`). Ruled and
  unbuilt: `@frontierjs/toolbelt/fault` is not in the tree, and
  `IDEAS/failure-handling.md` is its plan. The value in the example is a
  placeholder until that kit names the kinds.
- **`retryable` says whether the same request could succeed**: true for a race
  to re-read, false for a refusal.
- **`errors` is one list for everything wrong with the request**
  (`FJS-D2534`, `FJS-D2537`): `{ pointer, detail }` for the body, a pointer
  being RFC 6901 and the empty pointer the whole payload, and `{ parameter,
  detail }` for the query, a refused directive included. A count refused adds
  `value` and `max` beside the list, and an unknown `$` name adds `available`.
  Litestone keeps `path` in process.
- **A refused row of a write of many is `{ data, error }`**, `error` being this
  body, and none written is a 422 (`FJS-D2535`).
- **A 401 carries `WWW-Authenticate`, a 405 `Allow`, a limiter's refusal
  `Retry-After`.**
- **A 500 outside development says nothing of its cause.**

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

Goal: `packages/junction/test/fixtures/error-vectors.json` states the body, and
fails today where § 1 says the tree is wrong.
Done when: junction's reader runs it, with each unbuilt row a `test.failing`.

- [ ] 1.1 The precedence rows of `errors.snapshot.md` as cases: what was
  thrown, the status, `retryable`, the payload's keys
- [ ] 1.2 Field and query entries: each row of § 1's second table, in the
  ruled spelling
- [ ] 1.3 A write of many, added to `envelope-vectors.json`

### Phase 2 — One serializer

Goal: every refusal an app can answer leaves through `errorResponse`.
Done when: Phase 1's failing rows pass and `junction errors` regenerates clean.

- [ ] 2.1 `@frontierjs/toolbelt/fault`, and `kind` through `toFrameworkError`
- [ ] 2.2 Field entries written in one constructor; a path becomes a pointer
  at the boundary (`FJS-4801`)
- [ ] 2.3 Filter, `$orderBy`, `$select`, cursor and directive refusals answer
  `parameter`; `directive-vectors.json` and its three readers move with it
  (`FJS-D2537`)
- [ ] 2.4 A refused row through the boundary, the envelope kept, 422 when none
  written (`FJS-4798`)
- [ ] 2.5 Raw routes and the hand-written 404s through `errorResponse`
  (`FJS-4799`); `Allow` on a 405 (`FJS-4800`)
- [ ] 2.6 The RFC 9457 members and media type, `FrameworkError.code` renamed
  `status` at every reader in the same change

### Phase 3 — The readers

Goal: one reader of the body on the client side.
Done when: `example` `verify` and `basecamp` `verify` pass on a form that
shows a field error from each boundary.

- [ ] 3.1 The browser client throws the body's members, not the body nested
- [ ] 3.2 sierra's `toFieldErrors` and `toConflict` read one shape
- [ ] 3.3 Apps, site-kit, mcp and conduit's peer

### Phase 4 — The entry, written

Goal: this file states the rules its vectors pin, as `spec-envelope.md` does.
Done when: `specifications.md` § 13 points here and its criteria table is filled.

- [ ] 4.1 Rewrite § 2 against the vectors and drop § 1
