# Rig shape — how notifications ships its parts, and Lackey's copy

Step 0.3 of `IDEAS/in-app-agent.md`. Read off `packages/notifications/` and
`packages/cli/commands/notifications/install.md` on 2026-11-29. Step 1.1 builds
from the right-hand column.

Notifications is the reference Rig (`FJS-D630`). Orion is the other Rig with
`src/` and `db/`, and Lackey takes `src/` from it. `VOCABULARY.md` and
`IDEAS/rigs.md` describe `model/` and `service/` directories that no built Rig
has. This file follows the built ones.

## The parts

| Part | notifications | Lackey (1.1 unless named) |
| --- | --- | --- |
| Language | TypeScript | TypeScript (`FJS-D2440`) |
| Layout | files at the package root, no `src/` | `src/`, `db/`, `resource/`, `test/`, `docs/` |
| Model part | `db/notification.lite`, real `.lite` that parses on its own against a host declaring `database main` | `db/lackey.lite` with all five models: `LackeyThread`, `LackeyMessage`, `LackeyApproval`, `LackeyUsage`, `LackeyTask` (`FJS-D2438`) |
| Exports | `.`, `./client`, `./schema.lite` → `./db/notification.lite`, `./resource/*.mesa` | `.`, `./schema.lite` → `./db/lackey.lite`, `./resource/*.mesa`; `./client` if the panel needs browser code outside Mesa (Phase 3) |
| `files:` | `*.ts`, `db`, `drivers`, `resource`, `README.md`, `LICENSE` | `src`, `db`, `resource`, `README.md`, `LICENSE` |
| Peers | junction; mesa and ui optional | junction, mcp, conduit-anthropic; claude for the dev door (1.7); mesa and ui optional |
| Install | `fli notifications:install` appends the file's text under a marker line | `fli lackey:install` the same way (`FJS-D2437`), in the new command shape (`.claude/rules/cli-commands.md`) |
| Drift | `package-model-drift` reads every `.lite` a dependency exports as a plain string | Nothing to add. It works once `./schema.lite` is exported and the app depends on Lackey |
| Plugin | `notifications(opts)` with `register` (sync: state, `app.own('notify')`), `boot` (async: loader, services, checks), `shutdown` | `lackey(opts)` with the same three hooks. Takes `app.<thing>` only through `app.own`, and none until a caller needs one |
| Order | `requires: ['mailer']`, only when email is configured | `requires: ['mcp']`. Junction refuses a missing or later-configured mcp before any `boot()` |
| State | under `Symbol.for('frontierjs.notifications.state')` | `Symbol.for('frontierjs.lackey.state')` |
| Service | `pushSubscriptions`, registered in `boot()`, renamed or turned off by `services: { pushSubscriptions: 'x' \| false }`, refused if the name is taken | The service from 1.6, the same option and the same refusal |
| Writes | the package writes its rows through `asSystem()`; create is SYSTEM in the gate, read and update are own rows | The loop writes every Lackey row through `asSystem()`. Read is own rows. No person writes a message row directly |
| Resource part | `resource/*.mesa` takes the APP's resource as a prop; the app's `web/src/resources/Notification.mesa` is a copy-in example | The panel takes its data the same way. Which app resources it needs is open (Phase 3) |
| Tests | `schema-fragment.test.ts`: exported, packed, parses on its own, has the columns the writer writes. `resource-components.test.ts`: export map, compile, parse the output | Both, with the column list read from what the loop writes |

## Where Lackey differs

- **A missing table throws at boot.** Notifications skips the push service when
  `PushSubscription` is not installed, because push is optional. Lackey cannot
  run without its tables, so `boot()` names the missing model and
  `fli lackey:install`.
- **"Already installed" checks all five models.** The notifications command looks
  for its marker line or `model Notification`. Lackey's looks for the marker or
  any of the five names, because a half-installed set fails the whole parse.
- **`userId` is `String`**, as in `notification.lite`, because auth issues uuids.
  An app with an `Int` user id changes it and baselines the drift.

## Open, and where it is answered

- What the panel reads: an app resource per table, or Lackey's own `thread` and
  `threads` methods over the per-person channel. Phase 3.
- Where the Approve card's text lives. Step 2.1.
