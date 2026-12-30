# Basecamp

**Developer command central for the FJS World.** Provision servers, ship
releases, install the self-hosted infrastructure your applications depend on,
and see what is running where.

Basecamp is an **FJS application, not a library** — it is the largest thing
FrontierJS has been used to build, and it is built entirely in FrontierJS:
Litestone for data, Junction for services, Sierra + Mesa for the UI. That is
deliberate. If operating a fleet cannot be expressed cleanly in FrontierJS, that
is a finding about FrontierJS.

> **Alpha, and honest about it.** All three realms work and are verified by
> running them — `bun run verify` drives the UI in a real browser. What is
> missing is listed under [Known gaps](#known-gaps).

---

## Quick start

```bash
cd packages/basecamp
bun run dev          # API on :8120 and the UI on :8020
```

`bun run api` and `bun run web` start them separately. `dev` refuses to start if
either port is already taken, because a stale server keeps the OLD database open
— including one that has been deleted — and then answers every request from it.

The database is created and migrated on first boot. There are no users yet, so
bootstrap one — this is the only unauthenticated write in the app:

```bash
curl -X POST localhost:8120/setup \
  -H 'Content-Type: application/json' \
  -d '{"workspace_name":"Acme","name":"Sam","email":"sam@example.com","password":"hunter2hunter2"}'
```

That returns a `token`, the `user`, and a `workspace_id`. Then:

```bash
TOKEN=…   WS=…

# every scoped call needs the workspace header
curl localhost:8120/projects \
  -H "Authorization: Bearer $TOKEN" -H "X-Workspace-Id: $WS"
```

`GET /setup/probe` → `{ workspaces, users, needs_setup }` is what the first-run
wizard polls. To start over: `bun run db:reset` (it stops the servers first, for
the reason above).

Or do all of this in the browser at <http://localhost:8020> — the wizard, login
and sign-out are built.

**Or skip the empty app entirely:**

```bash
bun run db:seed      # 4 users, 2 workspaces, a fleet with history
```

Then sign in as `sam@example.com` (or kim@ / remy@ / jo@) with `hunter2hunter2`.
Seeding is idempotent — a second run does nothing; `--force` starts over.

### Scripts

| | |
|---|---|
| `fli dev` | both servers, after the port and database preflights |
| `bun run dev` | both servers, no preflight |
| `bun run api` | API with `--watch`, :8120 |
| `bun run web` | UI dev server, :8020 — proxies the API paths to :8120 |
| `bun run stop` | kill whatever the last run left behind |
| `bun run start` | API, no watch |
| `bun run build` | `db:check` then the UI production build into `web/dist/` |
| `bun run preview` | serve that build |
| `bun run test` | schema + data-layer suite |
| `bun run verify` | drive the UI in a real browser — add `--reset` for an empty database |
| `bun run typecheck` | package-local diagnostics |
| `bun run db:push` | apply `db/schema.lite` straight to the dev database, no file written |
| `bun run db:migrate <label>` | append a migration for the schema change — the folder is append-only |
| `bun run db:check` | fail if the history does not build the schema, or a locked migration was edited |
| `bun run db:tables` | dump the live schema out of SQLite |
| `bun run db:seed` | example fleet — 4 users, 2 workspaces, servers, deployments, jobs, audit trail. `--force` re-seeds |
| `bun run db:reset` | stop the servers and delete the database, jobs queue and audit trail |
| `bun run cli <args>` | the app CLI from source — `bun run cli servers status` |
| `bun run build:cli` | the app CLI compiled into `cli/dist/bcamp` (`fli cli:build`; `--target` for other platforms) |
| `bun run verify:cli` | that CLI and its binary as processes against a real `/mcp` |


### On a command line

With the API up and a key from the API keys screen:

```sh
bun run build:cli
./cli/dist/bcamp login --api-key -       # asks for the key; the dev API by default
./cli/dist/bcamp --help                  # what the key's scopes and role allow
./cli/dist/bcamp fleet health            # what needs attention
./cli/dist/bcamp apps list               # then show, logs, deploy, rollback <app>
./cli/dist/bcamp variables set web-3 --key LOG_LEVEL --value debug
./cli/dist/bcamp use <workspace-id>
```

Those are hand-written routes (`cli/src/routes/`). An app is named by slug, id
or name, and a name several apps share is refused with the list. `apps deploy`,
`apps rollback` and `variables set` say what they would do and change nothing
until given `--yes`. A secret's value is only read from a pipe.

**Several Basecamps** are several profiles, each with a key of its own:

```sh
./cli/dist/bcamp login --api-key - --url https://yuma.example/mcp --profile yuma
./cli/dist/bcamp fleet health --all-profiles     # every one; also apps list, deployments recent
./cli/dist/bcamp apps deploy web-3 --profile yuma
```

With two or more, a command that names none is refused. A repo that deploys to
one of them says so in its `.env`: `FRONTIER_BCAMP_PROFILE=yuma`. Every plan
names the Basecamp it is for.

For Claude or another agent, `./cli/dist/bcamp --help --agent` prints how to
connect it to `/mcp` with this workspace filled in, and which commands only the
CLI has.

`cli/config/cli.config.js` points a first login at the dev API. A binary for
anyone else needs the production URL there first. How it works is
`packages/mcp/README.md` § The app CLI.

### Configuration

Everything is environment variables, declared and validated in
`api/src/core/env.ts`. Two matter on day one:

| var | default | |
|---|---|---|
| `FRONTIER_PORT_BE` | `8120` | Read by junction, not `env.ts`; a bare `PORT` (a PaaS's) fills in only when it is absent, and `api/config/junction.config.js` states 8120 when neither is |
| `DATABASE_URL` | `./db/basecamp.db` | Resolved against the schema file's own location (`resolveFrom: 'schema'` in `core/db.ts`), not the process CWD — the same database whichever directory you start from. The path is declared in `db/schema.lite` as `database main { path env("DATABASE_URL", …) }`, so the schema is what decides it and this variable steers that declaration |
| `ENCRYPTION_KEY` | dev placeholder | 64 hex chars — `Secret.data` is encrypted at rest |

```bash
openssl rand -hex 32
```

**The dev default is public — it is in this repo.** `NODE_ENV=production`
refuses to boot on it: `core/db.ts` rejects the placeholder `ENCRYPTION_KEY`.
That matters because encrypting SSH private keys with a published key is *worse*
than not encrypting them — the column reads as protected while being trivially
readable.
A malformed key (not 64 hex chars) is rejected in any environment.

---

## Layout

An FJS app is three directories at the root, one per realm, orbiting a shared
schema:

```
basecamp/
  db/                        ← Data realm — Litestone
    schema.lite              ← the schema. everything derives from this
    migrations/              ← GENERATED. never hand-edited
    test/
  api/                       ← API realm — Junction
    src/
      core/                  ← app, db client, env, hooks, resource helpers
      services/              ← one directory per service
      jobs/                  ← one *.job.ts per job — autoloaded by Caravan
      providers/             ← who the app speaks to: the 8 self-hosted
                               appliances, plus executor and outpost
  web/                       ← UI realm — Sierra + Mesa
    config/                  ← sierra.config.js + vite.config.js
    src/
      routes/                ← file-tree routing (.mesa)
      resources/             ← one .mesa per service (invariant 18)
  tests/                     ← the app's cross-surface suites (audit gate parity)
```

**`db/schema.lite` is the single source of truth.** The SQL in `db/migrations/`
is generated from it and append-only from 2026-10-30: a change is a new file
from `bun run db:migrate <label>`, never an edit, because a database that applied
the old text refuses to boot on the new. `bun run db:check` catches both a
history that does not build the schema and an edited locked file.

---

## State

| Realm | | |
|---|---|---|
| **Data** | ✅ Done | `database main` declared. **Every model declares a `@@gate`**, and tenancy is one declared block — `tenancy { strategy row  column workspaceId  claim workspaceId }`, with every `@@tenant(none)` declared by name and every other model scoped through a parent by inference rather than by a second declaration. Migration generated and verified against a fresh database. |
| **API** | ✅ Done | Services and jobs on Litestone accessors, zero raw SQL. Auth via `@frontierjs/auth`. `/hub/` is the cross-workspace tier — a separate service behind one `requireSystemAdmin` hook. Verified over HTTP end to end. |
| **UI** | ✅ Built | Sierra SPA covering every service: setup, login, guard, workspace switcher, Projects → Environments → Apps, deployments with a live step timeline, the server fleet (drain/reboot/sync, event trail, outpost heartbeats), jobs with run history, and an admin zone (members, audit trail, adapters). `bun run verify` drives all of it in a real browser, including an accessibility pass on every screen. `docs/UI_PLAN.md` has what building it found. |

What works today, checked by running it: first-run setup, password login,
workspaces and membership, projects → environments → apps, environment
variables, servers (including outpost heartbeat and drain/undrain), jobs, and
deployments — where the job runs through Caravan and advances a release
step by step.

### Access control

**Declared in the schema, per Invariant 6** — every model carries a `@@gate`, and
the ladder is per WORKSPACE rather than per app. `api/src/core/gate.ts` maps
`WorkspaceMember.role` onto the gate ladder:

| Standing | Level | |
|---|---|---|
| authenticated, no membership | VISITOR (1) | reads `Workspace` only |
| `viewer` · `billing` | READER (2) | reads the workspace |
| `developer` | USER (4) | the day job |
| `admin` | ADMINISTRATOR (5) | servers, secrets, keys |
| `owner` | OWNER (6) | |
| `isSystemAdmin` | SYSADMIN (7) | the hub tier, above any membership |

`createApp({ principal: membershipClaim(…) })` resolves it once per request
**onto the principal**, not onto the client — Junction re-derives its scoped
client from `ctx.user`, so a standing set on the client alone is dropped.
An unknown role grades VISITOR rather than defaulting upward: an enum value
added to the schema and forgotten here must lose access, not gain it.

The same read answers *which tenant*, which is why it is one seam and not two.
The models with no `workspaceId` of their own are scoped through a
parent, and that is INFERRED rather than declared — litestone walks the
belongs-to relations and reports each by name in a standing warning.
`@@tenant(via: rel)` exists and is the wrong answer for a model with two
scoped parents: it gets one deny per parent and they are AND'd, so naming
one relation drops the other. `Workspace`, `WorkspaceMember` (standing is read
from it) and the auth models declare `@@tenant(none)` by name — `AuditEvent`
does NOT (a nullable workspace takes the ordinary desugar). `db/access.snapshot.md`
is the generated, checkable list of which model is which.

### Known gaps

- **Team sign-in is opt-in, and turning it on changes the session mode**
  (`FJS-D670`). Set `GITHUB_CLIENT_ID`/`_SECRET`, `GOOGLE_*` or `OIDC_*` (with
  its three endpoint URLs) on the API and the login screen draws a button per
  provider; set none and the app stays password plus TOTP over Bearer tokens.
  Any provider switches the whole app to cookie sessions, because the callback
  is a redirect, so the desktop shell on `tauri://localhost` can no longer
  password-sign-in. The web build reads the same variables (`vite.config.js`),
  so they are set for `bun run web` and the image build too, and the callback
  URL to register with the provider is `FRONTIER_API_URL` + `/auth/oauth/<name>/callback`
  (`FJS-D1935`). An install sets that to the address people open; in dev it
  defaults to the API's port, which has no screens, so trying a provider there
  takes `FRONTIER_API_URL=http://localhost:8020`.
- **Every provider is a stub.** Eight appliances until their env vars are set —
  Infisical, Unleash, Typesense, Zot, Forgejo, Grafana/Loki, NetBird, Nango — plus
  two hosted services reached with a token, `edge` and `cloudSpend`. Four screens
  are waiting on one each and say so; `docs/providers.md` is what wiring one costs.

---

## Where to read next

| | |
|---|---|
| `docs/screens.md` | The mock inventory — 41 of 41 built, and what each phase decided |
| `docs/providers.md` | **Picking the providers back up? Start here.** Every boundary is declared and nothing is behind any of them; what each one costs, and what wiring it will break |
| `db/README.md` | The Data realm: conventions, identity, encryption, the audit trail, intended gates |
| `PROJECT_STATE.md` | Current state in detail, and what each pass found |
| `docs/vision.md` | What Basecamp is *for*. Aspirational and says so at the top |

---

## Two things that will bite

**Custom methods dispatch on a header, not a sub-path.** `POST /servers/:id/drain`
is a 404. It is `POST /servers/:id` with `X-Service-Method: drain`.

**Nothing is under `/api`.** Services are `/{service}`, auth is `/auth/*`, setup
is `/setup`. Neither carries a prefix, and neither may: a prefix there makes them
the only prefixed paths in the app and breaks the browser client's
`needsSetup()`, which asks for `` `${apiPrefix}/setup/probe` ``.

**The wire contract is the schema's field names, in camelCase.** `ipAddress`,
not `ip_address`. A wrong key is now a 400 naming it and pointing at
`@transient` (`FJS-889`), rather than stripped in silence.

---

*Part of [FrontierJS](../../README.md). Alpha — nothing here is published.*
