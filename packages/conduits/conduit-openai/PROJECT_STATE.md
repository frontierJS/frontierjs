# conduit-openai — state

**Drive green: 43 rows on the sink, 5 more on Ollama. llama.cpp UNPROVED.** 2026-12-23.

- Built by a sub-agent that was cut off by a rate limit after the drive; the drive's two leftover defects (a `for` over an async iterable; the target's 120 s timeout overriding the drive's) were fixed by the orchestrator, and the docs written then.
- `openaiDoor` (`src/door.ts`) answers `app.ai` from any chat-completions server. Never called: OpenAI, DigitalOcean.
- Drive green against the sink and Ollama (`qwen3.5:2b`, 2026-12-23). `FJS-D889` needs two implementations; llama.cpp is wired and not run.
- Streaming runs through `conduit.stream()` (`FJS-2728` closed, `FJS-D934`). Conforms to `CONTRACT.md` otherwise; C1 (one target per implementation).
- FJS filed: none new (`FJS-2728` filed from anthropic covers it).
