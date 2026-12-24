# @frontierjs/conduit-openai

The OpenAI chat-completions PROTOCOL over `@frontierjs/conduit` (`FJS-D889`):
chat, embeddings, models, a tool loop, and SSE streaming. One target per
IMPLEMENTATION — OpenAI, Ollama, llama.cpp, Groq, vLLM — from one builder. New.

## What it covers

| Piece | Where |
| --- | --- |
| target builder | `openaiTarget({ name, ref?, address?, headers?, timeoutMs? })` — `provider:openai:<name>`, bearer, JSON, address WITHOUT `/v1` |
| calls | `chatCompletion` (unkeyed, unreplayable: billed per request), `embeddings` (`replayable`: deterministic, cheap), `listModels`, `runToolLoop(send, req, tools, { maxTurns })` |
| streaming | `streamChatCompletion(bindStream(conduit, id), req)` + `assemble(chunks)` — the protocol's chunks through `conduit.stream()` (`FJS-D934`) |
| door | `openaiDoor({ send, model, extra? })` — one question, one `Reply`, for `app.ai`; see below |
| error mapping | `translate(error, status)` reads BOTH dialects: OpenAI's `{ error: { message, type, code } }` and Ollama/llama.cpp's bare `{ error: "sentence" }` — the protocol-vs-vendor point |
| sink | `sink.ts` speaks both dialects (`{ ollamaErrors: true }` switches), streams real SSE |
| drive | `bun run drive` — 43 rows against the sink; `FIXTURE_URL` adds 5 against a real server |
| fixtures | `test/fixture/README.md` — Ollama green 2026-12-23 (`qwen3.5:2b`); llama.cpp **unproved** |

## The door

`openaiDoor` is any chat-completions server as `@frontierjs/toolbelt/ask`'s
one-answer door, the sibling of `claudeDoor` and `anthropicDoor`. It returns a
`Reply` and never throws, so an app moves a question between vendors where the
doors are registered and nowhere else.

```ts
import { openaiDoor, openaiTarget, bindSend } from '@frontierjs/conduit-openai'

const target = openaiTarget({ name: 'digitalocean', ref: 'DO_MODEL_KEY', address: 'https://inference.do-ai.run' })
await app.conduit.register(target)
const send = bindSend(app.conduit, target.id)

app.configure(ai({ doors: {
  brief: openaiDoor({ send, model: 'inference-router', extra: { routing_preference: 'budget' } }),
  judge: openaiDoor({ send, model: 'llama3.3-70b-instruct', extra: { max_completion_tokens: 4000 } }),
} }))
```

DigitalOcean's values above are from its docs; no call has been made to it.

- **`model` is required.** A question's own `model` wins, and `Reply.model` is
  the one that answered, so a router's pick is visible.
- **`extra` rides on every request**, and a token cap goes there because servers
  spell it two ways: `max_completion_tokens` (OpenAI, DigitalOcean) or
  `max_tokens` (Ollama, llama.cpp). A server's own default cap can be low; an
  answer it cuts is `cut_off`. A misspelled cap may be ignored without an error.
- **A schema goes out as `response_format: json_schema`, as written.** A server
  that ignores the field answers in prose, which is `no_answer`. It replaces a
  `response_format` in `extra`.
- **`costUsd` is always `null`.** One model id has a different price on every server.
- **A 429 is sent once more** after `retry-after` (a second when absent; over 30 s
  it gives up). A spent quota, a timeout, a dropped connection and a 5xx are not.

## Errors

| vendor | HTTP | conduit kind | `OpenAIFailure.kind` | retryable |
| --- | --- | --- | --- | --- |
| `invalid_request_error` | 400 | `client_error` | `refused` | no |
| `context_length_exceeded` | 400 | `client_error` | `too_long` | no |
| `invalid_api_key` | 401 | `auth_failed` | `auth_failed` | no |
| `model_not_found` / Ollama "not found" | 404 | `client_error` | `model_gone` | no |
| `insufficient_quota` | 429, no header | `rate_limited` | `quota` | no |
| `rate_limit_exceeded` | 429 | `rate_limited` | `rate_limited` + `retryAfterMs` | by the caller (chat); conduit (embeddings) |
| 500 / 503 | 5xx | `server_error` | `server_error` | chat: no, indeterminate |
| stream closes without `[DONE]` or dies | — | — | `stream_error` after what arrived | no |
| tool loop over `maxTurns` | — | — | `turn_limit`, resumable | — |

A vendor's extension (OpenAI `response_format`, Ollama `options`) rides
`extra` and is the app's (`FJS-D889`); an `extra` key that is a protocol field
(`stream`, `model`, `tools`) is refused before the send.
