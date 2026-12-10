# conduit-hetzner — package map

`src/index.ts` is the whole connector. `sink.ts` · `test/hetzner.drive.ts`.

## What bites

- **`gross`, not `net`**: gross is what the account is billed. The sink's two numbers differ so a wrong read is visible.
- **A label key is a DNS label.** A colon is refused before the send; the mark's spelling is the app's problem, upstream of here.
- **`available` is always true on a location**; what is sold where is `Size.prices`'s keys.
- **A delete answers 200 with an action**, where DO answers 204 with nothing — both are `true`.
- **An unknown `architecture` is not offered.** Add the word to `ARCHES`; defaulting it to x86 sells a box the image cannot run.
- **A 423 is two things**: `locked` (another action running) is `refused`; stock or the account's limit is `capacity`.
- **The sentence is the only one.** Basecamp's adapter passes the vendor body through and never re-wraps (`FJS-D2429`); a new failure gets its words here.
- **`Arch` is stated here and again in conduit-digitalocean**: `packages/conduit` has no shared compute-type home.
- **`packages/workbench/api/src/domain/servers/servers.ts` imports this** (`list`, `verify`, `hetznerTarget`, `Machine`).

## Proving a change

`bun run drive`: 24 rows. Basecamp's `api/test/compute.test.ts` and `web/test/verify-provision.mjs` start this sink.
