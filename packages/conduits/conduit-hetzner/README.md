# @frontierjs/conduit-hetzner

Hetzner Cloud compute over `@frontierjs/conduit`: catalog, servers,
per-location prices as minor units, SSH keys, backups, Primary IPs. Basecamp's
`providers/compute/hetzner.ts` is an adapter over this and keeps only its
policy (defaults, backup share, the mark's spelling as labels, a held
address's name); here a create takes `labels` and a list takes
`{ labelSelector }`. Every failure's sentence is this package's
(`Hetzner: <kind> (<code>) — <message>`), and a caller does not re-wrap it
(`FJS-D2429`).

## What it covers

| Piece | Where |
| --- | --- |
| target builder | `hetznerTarget({ accountId, ref, address? })` — bearer, JSON, `per_page` max 50 |
| calls | `verify`, `catalog`, `machine`, `create` (label keys checked before sending; `sshKeys` by name, `primaryIp` by id), `destroy` (200 + action; 404 → true), `powerOff` (404 → false), `list({ labelSelector })`, `addLabels` (read, merge, PUT — an update replaces the set) |
| sizes | `Size.arch` from the type's `architecture` (`Arch` is `'x86' \| 'arm'`); a word not in `ARCHES` is not offered, never read as x86; a type priced nowhere is not offered |
| SSH keys | `sshKey(send, { name, publicKey })` — the NAME of the key with that body, added where none has it; an `ssh-dss` key is refused unsent |
| backups | `backups` (the server's `backup_window`, images bound to it, running enable/disable actions as `pending`; seven kept, `BACKUPS_KEPT`), `setBackups` (one plan, daily; nothing sent where the server already keeps it), `unheldBackups` (a weekly plan, an hour or a day is refused before sending) |
| Primary IPs | `primaryIps`, `primaryIp(ip)`, `reservePrimaryIp({ location, name, labels })` (`auto_delete: false`), `releasePrimaryIp(id)` (404 → done; an assigned one is refused by the vendor). No assign: Hetzner assigns only to a server that is off, so a create names it |
| error mapping | `translate` — table below |
| sink | `sink.ts`, port from `HZ_SINK_PORT` (default 0); options `token`, `bootMs`; the handle's `created`, `boot`, `reset`, `holdBackups`, `settleBackups` for a test in the same process |
| drive | `bun run drive` — 25 rows, sink only |

No vendor script is exported: a Primary IP is the server's own address, so
nothing like DigitalOcean's `RESERVED_EGRESS` is needed.

## Errors

| `error.code` | HTTP | conduit kind | `HzFailure.kind` | retryable |
| --- | --- | --- | --- | --- |
| `unauthorized` | 401 | `auth_failed` | `auth_failed` | no |
| `forbidden` on a write | 403 | `auth_failed` | `auth_failed` + `scope: 'Read & Write'` (the sentence ends `; the token needs Read & Write`) | no |
| `locked` | 423 | `client_error` | `refused` — another action is running on the server | no |
| `not_found` | 404 | `client_error` | `gone` | no |
| `invalid_input` | 400 | `client_error` | `refused` | no |
| `resource_unavailable`, `resource_limit_exceeded` | 423 | `client_error` | `capacity` — not now, not never | no (later) |
| `rate_limit_exceeded` | 429 | `rate_limited` | `rate_limited` + `rateLimitReset` | GET yes; create by the caller |
| 5xx | 5xx | `server_error` | `server_error` | GET yes; create no |
| — | 201, no server id | — | `indeterminate` + `indeterminate: true` | no; reconcile by label |

Money: `price_monthly.gross` per location, a decimal string, becomes minor
units in EUR; a type priced nowhere is sold nowhere and dropped from the catalog.
