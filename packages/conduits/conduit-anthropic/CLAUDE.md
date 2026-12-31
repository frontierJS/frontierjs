# conduit-anthropic — package map

The Messages API's dialect: `x-api-key`, a required version header, a billed
POST that must not be replayed, SSE read through `conduit.stream()`.
`src/index.ts` (target, calls, the stream) · `src/loop.ts` (`runToolLoop`) · `src/resend.ts` (the one resend rule) · `src/door.ts`
(`anthropicDoor`, the Messages API as `@frontierjs/toolbelt/ask`'s one-answer
door) · `src/prices.ts` (the one price table: the door prices its replies, Workbench its
spend) · `src/errors.ts` (the one reader of `error.raw` and `meta.status`) ·
`src/types.ts` · `sink.ts` ·
`test/anthropic.drive.ts`.

## What bites

- **`createMessage` carries neither a key nor `replayable`.** A 429 therefore
  comes back after ONE attempt with `retryAfterMs` set; conduit never sleeps
  on it. Adding `replayable: true` makes the drive's rate-limit row wait seven
  seconds and bill twice.
- **The one resend is the exception to "`createMessage` never retries"**
  (`FJS-D2326`). `anthropicDoor` and `streamMessage` send a second time on a
  429 or a 529 and nothing else: those are refused before the request ran, and
  a timeout, a dropped connection or a 500 may have been billed. A stream is
  resent only while no event has gone out. A `retryAfterMs` over 30 s is not
  waited out, and the wait wakes on the caller's signal. The rule and the wait
  live in `src/resend.ts`; a new caller imports it. Every other reader of
  `createMessage` still gets the failure after one attempt.
- **The door sends `question.schema` through `normalizeSchema`** (`FJS-D2356`):
  the API 400s an open object or a bound it cannot enforce, and the 400 would
  read as `refused`. The sink refuses the same schemas, so a door that skipped
  it fails its row. A missing key is `auth_failed` with no status and reads
  `not_set_up`; a 401 reads `signed_out`.
- **`translate()` reopens `retryable` on a 529 and nowhere else.** Conduit's
  `declineReplay` marks every unkeyed 5xx indeterminate; the vendor says a 529
  was refused before running. A 500 keeps conduit's verdict.
- **There is no `fetch` in the package.** `streamMessage` takes `bindStream(conduit)`,
  and a refusal before the first event arrives as a `ConduitStreamError` whose
  `meta.status` goes to `translate()`, the same status `createMessage` hands it
  (`FJS-D934`). `stream.crossesTheSeam` counts conduit's own `streams.opened`.
- **A stream that ends without `message_stop` is `stream_error`.** The sink's
  `controller.error()` reaches conduit as a throw and comes back as
  `stream_error`, not `indeterminate`, because the 2xx says the request ran.
  The check after the loop is for a server that closes cleanly mid-answer,
  which conduit cannot tell from an answer that finished.
- **A `system` message in `messages` is typed (`SystemMessage`) and checked,
  not cast.** It is how kos and Lackey send the page note after the person's
  message. `systemNoteProblem` is the one rule (never first, text only) and both
  `checkRequest` and the sink call it. Kos's code shows only the accepted shape,
  so a further refusal (two notes in a row, a note last) is not guessed here.
- **`FALLBACK_BETA` lives in `src/index.ts`**; the sink and a host import it.
  `checkRequest` does not check `fallbacks` against `betas`: the sink's 400 does,
  and `host.fallbacksWithoutTheBetaIsRefused` proves it over the wire.
- **An unpriced model costs `null`, never 0.** A model `PRICES` does not name is
  unpriced, and a zero would read as free in a host's total. A new model owes a
  row in `src/prices.ts` and a new `PRICES_READ_ON`.
- **`runToolLoop` ends six ways that are not an answer**, and `ending` tells them
  apart; only `finished` is kept. `cut_off` and `refused` carry a `message` and no
  `error`, so a caller that tests `error` alone keeps half an answer.
  `assemble()` skips the vendor's `error` event, so `readTurn` looks at the last
  event itself (`toolLoop.theVendorsErrorEventIsFailed`).
- **`betas` never reaches the body.** `wire()` lifts it into `anthropic-beta`
  for `createMessage`, `streamMessage` and `countTokens` alike; the API 400s a
  `betas` field, and the sink refuses one so a call that skipped `wire()` fails
  `host.betasReachEveryCallAsAHeader`.
- **`assemble()` must keep every block the API sent.** A thinking block that
  lost its `signature_delta` goes back with an empty signature and is a 400 on
  the host's next turn; the `host.*` rows replay what `assemble()` built.
- **The sink prints `error: upstream died` on the death row.** That is Bun
  reporting the errored `ReadableStream`, not a drive failure; the row is green
  beneath it.
- **The sink's prompt cache survives `/_sink/reset`.** The cache row is two
  calls, and a reset between sections must not forget the first.
- **The drive overrides `resilience.timeout_ms` on the descriptor**, not per
  call: a shorter `req.timeout_ms` is the caller's patience and does not reach
  the lost-response row the same way.

## Proving a change

`bun run drive`. Green means 77 rows (47 for the connector, 9 `host.*`, 21 `door.*`); there is no fixture.
