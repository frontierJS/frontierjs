# conduit-anthropic — state

**Sink-only, drive green (77 rows).**

- Drive green against: the sink. Fixture: none exists (a vendor).
- Real vendor: `runToolLoop` over `streamMessage` ran against it 2026-12-31, in the
  bench of `IDEAS/ask-on-the-api.md`; the rest is sink-only. Error wording is the
  vendor's documented `error.type` set; the sink's messages are its own.
- Conforms to `CONTRACT.md` with two amendments recorded: C5 (a billed POST,
  and the vendor's word reopening `retryable` on a 529). C13's SSE amendment
  is retired: G1 closed as `FJS-2728` (`FJS-D934`), and `streamMessage` runs
  through `conduit.stream()`.
