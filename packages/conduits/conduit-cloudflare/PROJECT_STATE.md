# conduit-cloudflare — state

**Imported by basecamp, sink-only, drive green (24 rows).** 2026-12-10:
basecamp's own copy and sink are deleted; its `providers/edge/cloudflare.ts` and
`providers/platform/cloudflare.ts` are adapters over this (`FJS-D2429`,
`FJS-4719`).

- Source: basecamp `providers/edge/cloudflare.ts` + `cloudflare-sink.ts` at `6ad199f2`; the zone's
  account, `deleteRecords`, `strictOrigin`, the Workers reads and the sink's rulesets and Workers arms lifted 2026-12-10.
- Drive green against: the sink. Fixture: none exists. Purge cache not built, no caller.
- A 403 is conduit's `auth_failed`, with `scope` naming the grant where the call knows it; the
  `forbidden` kind is gone (`FJS-D2429` amendment).
- Findings for `CONTRACT.md`: a 200-that-fails needs `validate` on every call (clause);
  a target that ignores `Idempotency-Key` must never be sent one (clause, G6 in `PLAN.md`).
- FJS filed: none.
