# @frontierjs/conduit-anthropic

The Messages API over `@frontierjs/conduit`: a completion, a token count, a
bounded tool loop, and a stream read through `conduit.stream()`. Sink-only — no key exists
on this machine and the vendor is the only implementation.

**A completion is a bill.** Every `createMessage` is sent once: Anthropic has no
idempotency key, so a replay is a second charge. A 429, a 529 and a lost
response come back to the caller with `retryable` and `retryAfterMs`, and the
caller decides when to spend again. A count is free and is replayed by conduit.
The door and `streamMessage` send once more on a 429 or a 529 and nothing else
(`FJS-D2326`); see Streaming.

## What it covers

| Piece | Where |
| --- | --- |
| target builder | `anthropicTarget({ ref?, address?, id?, perCaller? })` — `api_key` under `x-api-key`; `perCaller` asks the resolver `getFor(ref, who)`, so each customer spends their own key; `anthropic-version: 2023-06-01` on the target, `resilience.timeout_ms: 120_000` |
| calls | `createMessage(send, req)` (unkeyed, unreplayable), `countTokens(send, req)` (`replayable: true`); `req.betas` goes out as the `anthropic-beta` header on all three calls |
| tool loop | `runToolLoop(bindStream(conduit), req, tools, { maxTurns, maxCostUsd, signal })` — see § The tool loop |
| streaming | `streamMessage(bindStream(conduit), req)` — the vendor's events through `conduit.stream()`; `assemble(events)` rebuilds the turn as the API built it, plus `invalidInput` for a tool input that is not JSON |
| payload types | `MessagesRequest`, `MessagesResponse`, `ContentBlock`, `Usage`, `StreamEvent`, `AnthropicErrorBody` |
| error mapping | `translate(ConduitError, status) → AnthropicFailure` — the table below |
| sink | `sink.ts`, `startAnthropicSink()` on `port: 0` |
| door | `anthropicDoor({ send, model?, maxTokens?, effort? })` — one question, one `Reply`, priced from the table below it |
| prices | `PRICES`, `priceOf(model)`, `costOf({ model, input, cacheWrite, cacheWrite1h?, cacheRead, output })`, `pricedUsage(model, usage)`, `PRICES_SOURCE_URL`, `PRICES_READ_ON` — list prices per million tokens; an unnamed model is `null` |
| drive | `bun run drive` — 77 rows, sink only |

`send` is `bindSend(conduit)`: the connector never holds an app.

## Errors

| vendor `error.type` | HTTP | conduit kind | `AnthropicFailure.kind` | retryable |
| --- | --- | --- | --- | --- |
| `invalid_request_error` | 400 | `client_error` | `refused` | no |
| `authentication_error` | 401 | `auth_failed` | `auth_failed` — forget the key | no |
| `permission_error` | 403 | `auth_failed` | `forbidden` — the policy's, keep the key | no |
| `not_found_error` | 404 | `client_error` | `model_gone` — the pinned model id retired (`FJS-D153`'s cadence cost) | no |
| `request_too_large` | 413 | `client_error` | `too_long` | no |
| `rate_limit_error` | 429 | `rate_limited` | `rate_limited`, `retryAfterMs` from `retry-after` | yes, after the wait |
| `overloaded_error` | 529 | `server_error` | `server_error` — refused at the door, nothing billed | yes |
| `api_error` | 500 | `server_error` | `server_error`, `indeterminate: true` — may have run | no |

The 403 and the 404 are read off the status, since conduit folds each into a
neighbor. The 529 is the one place the connector reopens a `retryable` conduit
closed: conduit answers an unkeyed POST's 5xx as indeterminate, and the vendor's
own word for a 529 is that the request was not run.

## The door

`anthropicDoor({ send })` is the Messages API as `@frontierjs/toolbelt/ask`'s
one-answer door: `door(question, { model, signal })` returns a `Reply` and never
throws. It is the deployed half of what `@frontierjs/claude`'s `claudeDoor` does
on a developer's machine, so an app moves between them without changing a line.

```ts
import { anthropicDoor, bindSend } from '@frontierjs/conduit-anthropic'

const ask = anthropicDoor({ send: bindSend(conduit), effort: 'low' })
const reply = await ask({ prompt: 'Who signed it?', schema: { type: 'object', properties: { name: { type: 'string' } } } })
```

The model is `opts.model`, else the door's, else `DEFAULT_MODEL`
(`claude-sonnet-5-5`); `maxTokens` defaults to 16 000 and `effort`, absent, is
left off the request. `question.schema` goes through `normalizeSchema` first:
every object closed with `additionalProperties: false`, the bounds the API
refuses dropped. A safeguard decline (`stop_reason: 'refusal'`) is `refused`,
`max_tokens` is `cut_off`, and a schema answer that is not a JSON object is
`no_answer`. `costUsd` is `null` only for a model the price table does not name.

The door sends again once on a 429 or a 529, which are refused before anything
ran, waiting `retry-after` (about a second when absent; over 30 s it gives up
as `rate_limited`). A timeout, a dropped connection or a 500 is never resent.

## Streaming

`streamMessage` posts through `conduit.stream()`, which reads the
`text/event-stream` and yields one chunk per event (`FJS-D934`). The breaker,
concurrency cap, observers and credential remint apply to a stream as they do
to a completion, and a refusal before the first event goes through the same
`translate()`. Every stream ends in exactly one of `message_stop`, the vendor's
`error` event, or the connector's `stream_error`. A socket that closes before
`message_stop` is `stream_error` even when the close is clean.

A 429 or a 529 before the first event is sent once more, after the `retry-after`
the vendor gave (about a second when absent; over 30 s it is returned as the
`stream_error`), so the caller sees one clean stream. `signal` wakes the wait,
which ends the stream as an `aborted` `stream_error` with no second request. A
500, a dropped socket, or a failure after any event has been yielded is never
resent: it may have run and been billed.

## The tool loop

`runToolLoop` streams a turn, runs the tools it named, sends the results and
asks again. Read `ending` before anything else; **only `finished` is an answer
to keep**.

| `ending` | What happened |
| --- | --- |
| `finished` | the model was done |
| `cut_off` | `max_tokens` or the context window ended the answer part way |
| `refused` | the safeguards declined; `message.stop_details` says why |
| `stopped` | your `signal` fired |
| `over_budget` | `maxCostUsd` was spent before the model was done |
| `turn_limit` | `maxTurns` (default 10) was spent before the model was done |
| `failed` | `error` says why |

`usage` and `costUsd` cover every turn, however it ended. An answer that broke
off counts what the vendor had reported by then, so both are a floor. `costUsd`
is `null` when a model that answered has no published price, and a loop with
`maxCostUsd` refuses such a model before sending. The cap is read between turns,
so the total can pass it by one answer. A loop ended by a limit is resumed by
sending its `messages` again.

Each request carries `cache_control: { type: 'ephemeral' }`, so a turn reads back
the prompt the one before it wrote. It takes one of the four cache marks a
request may hold; four of your own beside it is a 400. A tool that throws, a
name the table lacks and an input that is not JSON are told to the model as an
error result, and the loop goes on.

## Sending a turn back

A host that keeps a conversation sends each assistant turn back next request,
and the API checks it. `assemble(events).content` is that turn with its blocks
whole: a `thinking` block with its `signature` (an edited one is a 400), a
`server_tool_use` with its input, a `web_search_tool_result`, a text's
`citations`. Store it as it came and replay it; do not rebuild it from `text`.

A server tool's loop can stop at `pause_turn`. The turn is resumed by sending
the paused content back as the last message, with no user turn after it;
`runToolLoop` does this, and a host running its own loop does the same.

A beta is per request: `{ betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }`
lets the API re-run a declined request on another model, and the reply's
`model` names the one that answered. `fallbacks` without the beta is refused;
`FALLBACK_BETA` is the beta's name, exported so a host does not spell it twice.

A host's per-turn note (the page, the date) is a `SystemMessage`,
`{ role: 'system', content: string }`, in `messages` after a user-side message.
`checkRequest` refuses one that leads the conversation or whose content is not
a string, and the sink's 400 says the same, from the one `systemNoteProblem`.

## Chaos the sink owns

`/_sink/arm` with `{ lost }`, `{ rateLimit: { retryAfter, times } }`, `{ overloaded }`,
`{ failNext }`, `{ dieMidStream }`, `{ errorMidStream }` (the vendor's `error` event
after the answer began), `{ badInput }` (a streamed tool input that is not JSON),
`{ turns: [{ text?, toolUse?: [{ name, input }] }] }` (the next answers, in order), `{ chop }` (the next stream in two reads cut
mid-frame), `{ reply: 'pause' }` (a web search stopped at `pause_turn`). A model id starting `retired-` is the 404, a
body over 32 MiB (the real limit) the 413, a key the sink knows and refuses is the 403. A missing
`anthropic-version` is refused by name — the drive's negative control. A
`get_weather` tool with no `tool_result` yet is the `tool_use` turn; a
`cache_control` block is created on first sight and read after. A request with
`thinking` gets a signed thinking block before its tool call, and the sink
refuses one sent back altered, a paused turn resumed altered, `betas` in the
body, `fallbacks` without its beta header, and a `system` message that leads or
is not text. Its echo repeats the last message that is not a `system` one.

## Traps

- **Never put `stream: true` on `createMessage`** — refused locally; the events
  would arrive as one unparsed text body. Use `streamMessage`.
- **`maxTurns` is a bill cap, not a safety net**; the capped result carries
  `messages` so the loop can be resumed with a larger budget.
- **The target's 120 s timeout is per attempt**, with a 120 s deadline for the whole call; a drive or a probe overrides it
  on the descriptor, not by a per-call `timeout_ms`, which conduit grades as the
  caller's patience and does not count against the target.
