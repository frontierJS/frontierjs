# conduit-openai — package map

`src/index.ts` target, calls, tool loop, `streamChatCompletion` (through `conduit.stream()`), `assemble` · `src/door.ts` `openaiDoor` · `src/errors.ts` the one reader of `raw`, two dialects · `src/types.ts` · `sink.ts` · `test/openai.drive.ts` · `test/fixture/README.md`.

## What bites

- **The target carries its own 120 s timeout and a deadline to match**, both overriding the conduit-wide ones; a drive passes `timeoutMs`. Without the deadline, conduit's 45 s default cuts a slow answer that is billed anyway.
- **There is no `fetch` in the package.** `streamChatCompletion` takes `bindStream(conduit, id)`; a refusal before the first chunk is a `ConduitStreamError` whose `meta.status` goes to `translate()` (`FJS-D934`), and `stream.crossesTheSeam` counts conduit's `streams.opened`.
- **`translate` reads two error dialects.** A refusal that fits neither is `refused` with the vendor's sentence.
- **`embeddings` is replayable; `chatCompletion` never is.** The mutation check: making chat replayable fails the 429 and 5xx rows.

## Proving a change

`bun run drive` (sink). Ollama: `test/fixture/README.md`; a reasoning model needs `FIXTURE_EXTRA`, or it spends the cap thinking and answers nothing. llama.cpp is unproved.
