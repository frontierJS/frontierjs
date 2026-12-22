# @frontierjs/conduit-digitalocean

DigitalOcean compute over `@frontierjs/conduit`: catalog, droplets, backups,
SSH keys, tags, reserved IPs, money as minor units. Extracted from basecamp's
`providers/compute/digitalocean.ts`; basecamp now imports it, and keeps only
its policy (the `ComputeConnector` interface, `MachineMark`'s tag spelling,
its defaults) in a thin adapter (`FJS-D2429`). Here a create takes
`tags: string[]` and a list takes `{ tag }`.

## What it covers

| Piece | Where |
| --- | --- |
| target builder | `digitaloceanTarget({ accountId, ref, address? })` — one per account, bearer, JSON |
| calls | `verify`, `catalog`, `machine` (404 → null), `create` (never keyed; `sshKeys`, `backups`), `destroy` (404 → true), `list({ tag })`, `powerOff` (404 → false), `addTags` (makes each tag first) |
| SSH keys | `sshKey({ name, publicKey })` — the fingerprint of the account key with that body, added where none has it; an `ssh-dss` key is refused unsent |
| backups | `backups` (policy, taken, `pending`; 404 → null), `setBackups` (enable, change or disable from one stated policy), `unheldBackups`, `BACKUP_HOURS`, `WEEKDAYS` |
| reserved IPs | `reservedIps`, `reservedIp` (404 → null), `reserveIp`, `assignIp`, `releaseIp` (404 → done) |
| egress | `RESERVED_EGRESS` — cloud-init that routes outbound traffic out an assigned reserved IP, read from the metadata service at 169.254.169.254; whether to send it is the caller's |
| types | `Catalog`, `Size` (`prices` region → minor units; `arch`, always `'x86'` — DO sells no Arm droplet), `Machine`, `MachineSpec`, `BackupPolicy`, `Backups`, `ReservedIp` |
| error mapping | `translate(error, status, headers, scope?)` — table below; `RateLimit-Reset` surfaced; a 403 names the scope the call needed. `DigitalOceanError`'s message is the one sentence a caller shows: `DigitalOcean: auth_failed (forbidden) — …; the token needs the droplet:update scope` |
| sink | `sink.ts` (`@frontierjs/conduit-digitalocean/sink`); options `port` (0 by default), `token`, `bootMs`; the handle's `created`, `boot`, `reset`, `refuseScope`, `holdBackups`, `settleBackups` for a test in the same process. Run as a process it reads `DO_SINK_PORT`, `DO_SINK_TOKEN`, `DO_SINK_BOOT_MS`. Its seed droplet `901` carries the tag `fleet` |
| drive | `bun run drive` — 26 rows, sink only |

## Errors

| vendor `id` | HTTP | conduit kind | `DoFailure.kind` | retryable |
| --- | --- | --- | --- | --- |
| `unauthorized` | 401 | `auth_failed` | `auth_failed` | no |
| `not_found` | 404 | `client_error` | `gone` (machine → null, destroy → true) | no |
| `forbidden` | 403 | `auth_failed` | `auth_failed` + `scope` where the call names one | no |
| `unprocessable_entity` | 422 | `client_error` | `refused` | no |
| `too_many_requests` | 429 | `rate_limited` | `rate_limited` + `rateLimitReset` | GET yes; create by the caller |
| 5xx | 5xx | `server_error` | `server_error` | GET yes; create no |
| — | 202, no droplet id | — | `indeterminate` + `indeterminate: true` | no; reconcile by tag |

**DO ignores `Idempotency-Key`**, so `create` sends none; a lost response is a
`timeout` carrying `indeterminate: true`, and `list({ tag })` is the way back to the machine.
