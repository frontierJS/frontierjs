# conduit-cloudflare — package map

`src/index.ts` target, DNS reads, `batch`, `setRecords`, `deleteRecords`,
`strictOrigin`, the Workers reads, the token check (`account`, `tokenStatus`,
`checkToken`) · `src/errors.ts` the envelope validator and `translate` ·
`sink.ts` · `test/cloudflare.drive.ts`. Callers: basecamp's
`providers/edge/cloudflare.ts` and `providers/platform/cloudflare.ts`; Mojo
(`fjs-prototypes`) calls `checkToken` and starts the sink.

## What bites

- **A 200 can be a failure.** Every call passes `envelope` as `validate` and
  reads the envelope again after; basecamp's account send drops `validate`, and
  without the second read `result` is an empty list — a plausible wrong answer.
- **`records` walks `total_pages` to a cap of 100**, then throws: a vendor
  answering the count wrong would spend the whole rate budget on one screen.
- **`setRecords` and `deleteRecords` refuse before sending** when any named set
  holds a record `owns` does not claim — a refusal after the first batch is the
  half-write it exists to prevent. A delete ref naming its `comment` leaves its
  set unguarded, since it can only match an owned record.
- **A 403 says *Authentication error* whatever grant is missing.** A call that
  knows the grant sets `scope` (`CONFIG_RULES_GRANT`); the sentence names it.
- **A 4xx marks a token bad; nothing else does.** `checkToken` and `tokenStatus`
  throw on a 5xx, a 429 or a dropped connection, because a working client token
  must not read as broken. Which verify endpoint a token needs is its owner
  (account or user); Cloudflare does not say what the wrong one answers, so the
  code treats any 4xx as no.
- **No idempotency key, ever.** Cloudflare ignores it; forwarding one would
  make a replayed batch look collapsed when it was not.

## Proving a change

`bun run drive`: 35 rows. A change to a call basecamp uses also runs basecamp's
`api/test/edge.test.ts` and `drafts.test.ts`, which start this sink.
