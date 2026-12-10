# @frontierjs/conduit-cloudflare

Cloudflare over `@frontierjs/conduit`: DNS zones and records with one
all-or-nothing batch, a zone's Configuration Rules, and the Workers an account
runs. Basecamp's `providers/edge/cloudflare.ts` and `platform/cloudflare.ts`
are adapters over it (`FJS-D2429`). What an app keeps is its MARK in a record's
`comment` (basecamp's is `basecamp:domain:<id>`); here the ownership test is an
`owns(record)` predicate the app passes. Purge cache is not here.

## What it covers

| Piece | Where |
| --- | --- |
| target builder | `cloudflareTarget({ accountId, ref, address? })` — one target per account, bearer |
| DNS | `verify`, `zones`, `zone` (with its `account`), `records` (paged by `total_pages`, capped), `batch`, `setRecords(send, zoneId, wanted, owns)`, `deleteRecords(send, zoneId, refs, owns)` |
| Configuration Rules | `strictOrigin(send, zoneId, host, description)` — origin SSL strict for one host, kept last in `http_config_settings` |
| Workers | `verifyWorkers`, `accounts`, `workers`, `workerVersions`, `workerDeployments` |
| error mapping | `envelope` validator + `translate`; the envelope is read again after the call, so a send that drops `validate` still refuses a 200 with `success: false` |
| sink | `sink.ts` — `CF_SINK_PORT=8127 bun sink.ts`; zones, records, batch, rulesets, accounts, Workers, chaos |
| drive | `bun run drive` — 24 rows, sink only |

## Errors

One sentence, `Cloudflare: <kind> (<code>) — <message>`, with `; the token
needs <grant>` where the call knows which grant a 403 lacks. An app does not
re-wrap it.

| vendor | HTTP | conduit kind | `CfFailure.kind` | retryable |
| --- | --- | --- | --- | --- |
| `success: false` | **200** | `invalid_response` (via `validate`) | `refused`, code + message | no |
| `81053` CNAME beside A | 400 | `client_error` | `conflict` | no |
| `81044`, `7003`, `10007` | 400/404 | `client_error` | `missing` | no |
| `10000` auth | 403 | `auth_failed` | `auth_failed`, `scope` on a Configuration Rule call | no |
| 429 (1,200 / 5 min) | 429 | `rate_limited` | `rate_limited` | GET yes; batch by the caller |
| 5xx | 5xx | `server_error` | `server_error` | GET yes; batch no |

## The rule this connector is about

**A write is one batch and Cloudflare honors no idempotency key on it.** The
connector forwards none; the drive sends the same batch twice and gets two
records. A lost response is `indeterminate` and the zone re-read is how the
caller learns the write landed.
