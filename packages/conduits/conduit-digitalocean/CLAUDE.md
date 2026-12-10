# conduit-digitalocean — package map

`src/index.ts` is the whole connector: target, calls, backups, SSH keys, tags, reserved IPs, `RESERVED_EGRESS`, `translate`, `toSize`. Basecamp's `providers/compute/digitalocean.ts` is the adapter that imports it.
`sink.ts` · `test/digitalocean.drive.ts`.

## What bites

- **The 404 test is the STATUS, not the kind** — every 4xx is `client_error`.
- **`price_monthly` is a float of dollars**; `toSize` is the one place it becomes minor units, via toolbelt's `toMinor`. A missing or unparseable price sells the size in no region, never free.
- **`Size.arch` is stated, never defaulted.** DO sells no Arm droplet, so it is `'x86'`; a connector that reads it off the vendor refuses a word it does not know.
- **The error sentence is the only one.** `DigitalOceanError`'s message is what basecamp shows and its tests match; a caller does not re-wrap it (`FJS-D2429`).
- **A create answers `new` with no address.** `starting` here; the caller waits for a `running` read.
- **A 2xx with no droplet id is `indeterminate`, never `refused`**: the vendor accepted it, the machine may exist, and only the tag finds it.

## Proving a change

`bun run drive`: 25 rows. A change basecamp reaches also runs basecamp's `api/test/compute.test.ts` and workbench's suite, which import this.
