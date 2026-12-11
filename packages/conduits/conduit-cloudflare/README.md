# @frontierjs/conduit-cloudflare

Cloudflare over `@frontierjs/conduit`: DNS zones and records with one
all-or-nothing batch, a zone's Configuration Rules, the Workers an account
runs, and a pasted token checked against one account. Basecamp's
`providers/edge/cloudflare.ts` and `platform/cloudflare.ts` are adapters over
it (`FJS-D2429`). What an app keeps is its MARK in a record's `comment`
(basecamp's is `basecamp:domain:<id>`); here the ownership test is an
`owns(record)` predicate the app passes. Purge cache is not here.

## What it covers

| Piece | Where |
| --- | --- |
| target builder | `cloudflareTarget({ accountId, ref, address? })` — one target per account, bearer |
| DNS | `verify`, `zones`, `zone` (with its `account`), `records` (paged by `total_pages`, capped), `batch`, `setRecords(send, zoneId, wanted, owns)`, `deleteRecords(send, zoneId, refs, owns)` |
| Configuration Rules | `strictOrigin(send, zoneId, host, description)` — origin SSL strict for one host, kept last in `http_config_settings` |
| Workers | `verifyWorkers`, `accounts`, `workers`, `workerVersions`, `workerDeployments` |
| token check | `account`, `tokenStatus`, `checkToken` — below |
| error mapping | `envelope` validator + `translate`; the envelope is read again after the call, so a send that drops `validate` still refuses a 200 with `success: false` |
| sink | `sink.ts` — `CF_SINK_PORT=8127 bun sink.ts`; zones, records, batch, rulesets, accounts, Workers, token verify, chaos |
| drive | `bun run drive` — 35 rows, sink only |

## Checking a token against an account

`checkToken(send, accountId)` answers `{ ok: true, accountName, owner }` or
`{ ok: false, reason, message }`; `message` is plain words for the person who
pasted the token.

| `reason` | Meaning | Found by |
| --- | --- | --- |
| `refused` | Cloudflare does not accept the token | a 4xx from both verify endpoints |
| `inactive` | known, but `expired` or `disabled` | verify answered 200 with a `status` other than `active` |
| `noAccess` | the token works but cannot read this account | verify is active, `GET /accounts/{id}` is a 4xx |

A token is account-owned (verified at `/accounts/{id}/tokens/verify`) or
user-owned (`/user/tokens/verify`, documented as user tokens only), and the
caller does not know which. `checkToken` tries the account's endpoint, then the
user's. Only a 4xx marks a token bad: a 5xx, a 429 or a dropped connection
throws a `CloudflareError`, so a working token is never reported broken. The
sink's `down` switch keeps a 5xx coming; one `failNext` is replayed away.

**Not documented, so not proved against Cloudflare:** what each verify endpoint
answers for the other kind (the sink says 401, the code reads any 4xx), and
whether an expired token reaches verify as a 200 `expired` or as a 4xx (a 4xx
reads `refused`). An account-owned token given the WRONG account id is refused
by both endpoints and reads `refused`, not `noAccess`; the message tells the
person to check the account id too. A user-owned token with the wrong id reads
`noAccess`.

`account(send, accountId)` is the plain read (`{ id, name }`, any failure throws)
and `tokenStatus(send, accountId?)` the plain verify (no `accountId` asks the
user endpoint; `null` is a 4xx).

### Sink tokens, for an app's tests

Register a target whose credential is the token, with `address` at the sink's
`url`; `sink.ts` exports the tokens and `ACCOUNT_ID` / `ACCOUNT_NAME`, the one
account every sink zone and Worker is in.

| Case | Bearer | Account id |
| --- | --- | --- |
| good, account-owned | `startCfSink({ token })`, default `cfat_devtoken` | `ACCOUNT_ID` |
| good, user-owned | `USER_TOKEN` | `ACCOUNT_ID` |
| refused | any other bearer | any |
| not active | `EXPIRED_TOKEN` | `ACCOUNT_ID` |
| works, cannot read the account | `NO_READ_TOKEN`, or `USER_TOKEN` | `NO_READ_TOKEN` with `ACCOUNT_ID`; `USER_TOKEN` with any other id |

## Errors

One sentence, `Cloudflare: <kind> (<code>) — <message>`, with `; the token
needs <grant>` where the call knows which grant a 403 lacks. An app does not
re-wrap it.

| vendor | HTTP | conduit kind | `CfFailure.kind` | retryable |
| --- | --- | --- | --- | --- |
| `success: false` | **200** | `invalid_response` (via `validate`) | `refused`, code + message | no |
| `81053` CNAME beside A | 400 | `client_error` | `conflict` | no |
| `81044`, `7003`, `10007` | 400/404 | `client_error` | `missing` | no |
| `10000` auth, `9109` account read | 403 | `auth_failed` | `auth_failed`, `scope` on a Configuration Rule call | no |
| 429 (1,200 / 5 min) | 429 | `rate_limited` | `rate_limited` | GET yes; batch by the caller |
| 5xx | 5xx | `server_error` | `server_error` | GET yes; batch no |

## The rule this connector is about

**A write is one batch and Cloudflare honors no idempotency key on it.** The
connector forwards none; the drive sends the same batch twice and gets two
records. A lost response is `indeterminate` and the zone re-read is how the
caller learns the write landed.
