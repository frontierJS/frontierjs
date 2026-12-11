# conduit-cloudflare — state

**Extracted, sink-only, drive green (23 rows).** 2026-12-10.

- Source: basecamp `providers/edge/cloudflare.ts` + `cloudflare-sink.ts` at `6ad199f2`.
- Drive green against: the sink. Fixture: none exists. Scope: DNS, plus a token checked against one account (`account`, `tokenStatus`, `checkToken`, 2026-12-10, for Mojo). Purge not built, no caller.
- Findings for `CONTRACT.md`: a 200-that-fails needs `validate` on every call (clause);
  a target that ignores `Idempotency-Key` must never be sent one (clause, G6 in `PLAN.md`).
- Not proved against Cloudflare (sink-only): what each token-verify endpoint answers
  for the other kind of token, and whether an expired token is a 200 `expired` or a 4xx.
- FJS filed: none.
