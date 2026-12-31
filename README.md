# FrontierJS

A full-stack JavaScript framework built on Sqlite & Bun. One schema. Three realms. Everything derived.

---

## The Problem

Software development doesn't have a writing problem. It has a coherence problem.

The same intent gets redeclared across schemas, validators, APIs, and interfaces until no single source of truth remains. A field is declared in the database, redeclared as a type, redeclared again as a validator, and once more as a form shape. Each declaration is a gap — a place where one system doesn't know what another already said.

FrontierJS closes the gaps so there is nothing left to cross.

---

## How It Works

Every FrontierJS application is built across three realms, each with one primary noun:

| Realm    | Noun     | Concern                                           |
| -------- | -------- | ------------------------------------------------- |
| **Data** | Model    | A data structure and the semantics that govern it |
| **API**  | Service  | What operations are exposed and how               |
| **UI**   | Resource | How the interface binds to and consumes a service |

The schema is the seed. Declare a model once — its fields, types, constraints, relations, and access rules — and the rest of the application grows from it. The API layer reads the schema to configure the service and generate validation. The UI layer reads it to produce blank instance factories. Add a field and it appears everywhere. Add a gate and it is enforced at the database boundary before any application code runs.

```
schema.lite
    │
    ├── Litestone  →  tables, migrations, gate enforcement
    ├── Junction   →  service shape, validation, OpenAPI spec
    └── Sierra     →  make() defaults, field rules (coerce, blank→null, validate), forms and columns
```

---

## The Stack

**The four that are the three realms**, plus the one command that drives them:

| Package                                         | Realm   | What it does                                                                                        |
| ----------------------------------------------- | ------- | --------------------------------------------------------------------------------------------------- |
| [`@frontierjs/litestone`](./packages/litestone) | Data    | Schema-first SQLite ORM with a gate system, plugin pipeline, and tenant registry                    |
| [`@frontierjs/junction`](./packages/junction)   | API     | Bun-native service framework with HTTP + WebSocket transport, hook pipeline, and real-time channels |
| [`@frontierjs/sierra`](./packages/sierra)       | UI      | Vite meta-framework with file-system routing, the resource factory, and the build                    |
| [`@frontierjs/mesa`](./packages/mesa)           | UI      | Reactive component language and compiler — the runtime Sierra is built on                           |
| [`@frontierjs/cli`](./packages/cli)             | Tooling | `fli` — the single interface to all of the above                                                    |

**The batteries.** Each is severable — one owner, one seam, removable without
surgery on the core:

| Package | Concern | |
| --- | --- | --- |
| [`@frontierjs/auth`](./packages/auth) | rig | Identity, sessions and API keys over Litestone's `asSystem()`. Ships its own schema fragments |
| [`@frontierjs/caravan`](./packages/caravan) | jobs | SQLite job queue + cron → `app.jobs`. A job runs as whoever asked for it |
| [`@frontierjs/conduit`](./packages/conduit) | integrations | The third parties an app integrates with, declared in one place, both ends of the relationship — `app.conduit.send()` out, `app.conduit.receive()` in |
| [`@frontierjs/notifications`](./packages/notifications) | rig | A notification file (`defineNotification`) → an in-app record, a WebSocket event and an email |
| [`@frontierjs/ui`](./packages/ui) | UI | Mesa components over the design system. A `<Form>` that reads the schema |
| [`@frontierjs/css`](./packages/css) | UI | The styling language — a tone and a treatment, never a color. Plain CSS, no build step |
| [`@frontierjs/email-kit`](./packages/email-kit) | UI | Table-based email components compiled by Mesa. An MJML replacement |
| [`@frontierjs/jetty`](./packages/jetty) | UI | A browser extension as a surface of the app — MV3, Mesa-rendered |
| [`@frontierjs/testing`](./packages/testing) | Testing | `createTestEnv`'s API tier — a real Junction app over the environment's own client |
| [`@frontierjs/toolbelt`](./packages/toolbelt) | substrate | Pure functions, zero dependencies, importable from anywhere. One kit per subpath |
| [`@frontierjs/config`](./packages/config) | tooling | The tooling opinion an app extends in one line — tsconfig, biome, editorconfig |
| [`create-frontier`](./packages/create-frontier) | tooling | `npm create frontier@latest` — `fli new`, for a machine without `fli` |

---

## The FJS World

The packages are the application layer. The FJS World is the operational environment every application runs within — CLI, database, config and secrets, integrations, automation, auth and command central — and its domain map is [`ARCHITECT.md` §4](./ARCHITECT.md#4-the-domain-map).

--------------------- | ---------------------------------------------------- | -------------------- |
| 01 · CLI              | Developer interface                                  | `fli`                |
| 02 · Database         | Schema, migrations, ORM                              | Litestone            |
| 03 · Config & Secrets | Environment config, secrets                          | per-surface `config/` |
| 04 · Integrations     | Third-party connections, both ways, messaging        | Conduit              |
| 05 · Automation       | Background jobs, queues, workflows                   | Caravan · Orion      |
| 06 · Auth             | Identity, sessions, access                           | FJS Auth             |
| 07 · Command Central  | Deploy, monitor, operate                             | Basecamp             |
| 08 · Application      | The application itself — realms, testing, deployment | —                    |

---

## Getting Started

```bash
curl -fsSL https://frontierjs.com/install.sh | sh
fli new my-app
cd my-app
fli dev
```

`fli` is the front door, installed from the newest release; it needs
[Bun](https://bun.sh). `npm create frontier@latest my-app` runs the same scaffold
from npm, which can be a release or more behind. API runs on `:8100`, web on `:8000` —
the FJS port scheme, `packages/cli/core/ports.js`.

> **Alpha.** Every publishable package is on npm — see [Publishing status](#publishing-status) — but the surface still
> moves between releases, so pin a version rather than taking `latest` or `*`.

**`fli tutor` is the whole path, and it runs.** Every step runs the real
command and then asks the running world whether it worked, and `bun run ci`
grades every lesson, so a command renamed out from under a step is a red build
rather than a stale paragraph. The [Quickstart](./docs/QUICKSTART.md) is its
index.

For the API realm on its own, the [Junction example ladder](./packages/junction/example/README.md)
and its UI counterpart in [Sierra's example app](./packages/sierra/example/README.md).

---

## A Minimal Application

The schema is the starting point. Everything else is derived.

```litestone
// db/schema.lite

enum LeadStatus { new active closed }

model Lead {              // PascalCase, singular — always. Accessor: db.lead
  id        Int        @id
  name      String     @length(1, 200) @trim
  email     String     @email
  status    LeadStatus @default(new)
  value     Float      @gte(0)
  createdAt DateTime   @default(now())
  updatedAt DateTime   @default(now()) @updatedAt

  @@gate(0.4.4.5)   // Read=STRANGER  Create/Update=USER  Delete=ADMINISTRATOR
}
```

```typescript
// api/src/services/leads.service.ts — Data → API connection
//
// The name comes from the file ('leads' → /api/leads → db.lead), CRUD from the
// model, 401s from @@gate, 400s from the field rules. Autoloaded at boot.

import { createService } from '@frontierjs/junction'

export default createService({
  channel: 'leads',   // announce every write; each frame graded per recipient
})
```

```mesa
// web/src/resources/Lead.mesa — API → UI connection

<script module>
  import { createResource } from '@frontierjs/sierra/resource'

  export const leads = createResource('leads', {
    model: 'Lead',
  })
</script>
```

One schema. One service file. One resource binding. Any component that imports `leads` from `Lead.mesa` gets a live, reactive window into the data — over the WebSocket when one is connected, HTTP when it is not, with pushes for real-time sync.

---

## Design Principles

**The schema is the source of truth.** Declarative constraints are always preferred over imperative logic. If something can be declared in the schema, it should be.

**Boundaries are checkpoints, not walls.** Realms are separated intentionally. Communication flows through defined boundaries, carried by context, governed by hooks. One realm does not reach into another's internals.

**Access is declared, not programed.** The gate system defines minimum trust levels per model, per operation, enforced at the database boundary. It cannot be bypassed from a route someone forgot to protect.

**Real-time is core.** A service that declares a `channel:` announces every write. Every resource subscribes to them. A FrontierJS UI is live by default — open two tabs, make a change in one, the other updates without a refresh.

**Solve for the 80, leave an escape for the 20.** FrontierJS makes the common decisions for you. Every feature has a documented path for cases it does not cover.

---

## Requirements

- [Bun](https://bun.sh) >= 1.5 — the app runtime, required, not optional
- Node.js >= 24, for `npm create frontier` alone; `fli` runs on Bun

---

## Documentation

| Document                                                                              | Description                                                                     |
| ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| [Quickstart](./docs/QUICKSTART.md)                                                    | `fli tutor` — the thirteen lessons, and where to write what                         |
| [Philosophy](./PHILOSOPHY.md)                                                         | Why FrontierJS exists — the axioms and decision tests above the architecture     |
| [Architecture & Vocabulary](./ARCHITECT.md)                                           | The mental model (§1), the mandatory vocabulary (§2), the eight domains (§4)     |
| [Decisions](./DECISIONS.md)                                                           | Dated rulings — read before relitigating any semantics                           |
| [Verifying](./VERIFYING.md)                                                           | How to know something here is true: run it, probe failure paths, don't trust docs |
| [Realm Bridge Reference](./CLAUDE.md#bridge-index--the-named-cross-package-handoffs)  | The named cross-package handoffs — entries in `.claude/skills/bridge-index/`     |
| [Issues](./ISSUES.md)                                                                 | The open register — every defect, gap and unruled question, one id each          |
| [Handoff](./HANDOFF.md)                                                               | The two most recent sessions, narrative. Read cold, never cited as behavior      |

### Runnable examples

Every example below is verified end-to-end, not sketched. A broken one is a bug.

| Example                                                            | What it shows                                                          |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| [Junction ladder](./packages/junction/example/README.md)           | `minimal/` → `elegant.ts` → `fullstack/` → `single-file.ts` — the API realm |
| [Sierra example app](./packages/sierra/example/README.md)          | The UI half — a real Junction API over SQLite, driven in headless Chrome |
| [Litestone guides](./packages/litestone/docs/README.md)             | Getting started, schema, querying, migrations, multi-tenancy            |

---

## Package Documentation

**Every package has its own `README.md`** — what it is and how to use it — beside
a `CLAUDE.md` (the inside view: what it owns, its traps, which drive proves a
change) and a `PROJECT_STATE.md`. History is git.

| Package                                            | README                                                               |
| ---------------------------------------------------- | ---------------------------------------------------------------------- |
| Litestone — Data realm ORM                         | [packages/litestone](./packages/litestone/README.md)                 |
| Junction — API realm framework                     | [packages/junction](./packages/junction/README.md)                   |
| Sierra — UI meta-framework                         | [packages/sierra](./packages/sierra/README.md)                       |
| Mesa — Reactive component language                 | [packages/mesa](./packages/mesa/README.md)                           |
| CLI — `fli`                                        | [packages/cli](./packages/cli/README.md)                             |
| create-frontier — the front door                   | [packages/create-frontier](./packages/create-frontier/README.md)     |
| Auth — identity, sessions, API keys                | [packages/auth](./packages/auth/README.md)                           |
| Caravan — SQLite job queue + cron                  | [packages/caravan](./packages/caravan/README.md)                     |
| Conduit — two-way integrations (`app.conduit`)     | [packages/conduit](./packages/conduit/README.md)                     |
| Notifications — in-app + email fan-out             | [packages/notifications](./packages/notifications/README.md)         |
| UI — Mesa components                               | [packages/ui](./packages/ui/README.md)                               |
| CSS — semantics-first design system                | [packages/css](./packages/css/README.md)                             |
| Email-kit — table-based email components           | [packages/email-kit](./packages/email-kit/README.md)                 |
| Jetty — browser-extension app container            | [packages/jetty](./packages/jetty/README.md)                         |
| Testing — `createTestEnv`'s API tier               | [packages/testing](./packages/testing/README.md)                     |
| Toolbelt — pure-function kits, zero deps           | [packages/toolbelt](./packages/toolbelt/README.md)                   |
| Config — the tooling opinion                       | [packages/config](./packages/config/README.md)                       |
| VS Code — Litestone + Mesa language support        | [packages/frontierjs-vscode](./packages/frontierjs-vscode/README.md) |
| Orion — flow automations (porting, not on npm)     | [packages/orion](./packages/orion/README.md)                         |

**Two applications and a claimed folder**, all built *on* the framework rather
than part of it:

| | |
| --- | --- |
| [Basecamp](./packages/basecamp/README.md) | Fleet operations — the largest dogfooding surface, all three realms real |
| [`example/`](./example/README.md) | The kitchen sink — a fleet of shops across six surfaces, a drive per feature area, every package exercised |
| [Oracle](./packages/oracle/README.md) | Reopened (`FJS-D600`), not built yet |

---

## Project Structure

**This is the layout. It is not a suggestion** — `fli new` scaffolds it, every package
README assumes it, and Sierra's schema auto-detection (`../db/schema.lite`) only finds the
schema because the UI sits one level down in `web/`.

Three directories at the app root, one per realm, all orbiting the shared schema —
and beside them a surface for each of the other shapes a UI takes: `site/` for a
public prerendered site, `widgets/` for embeddable scripts, `extension/` for a
browser extension, `desktop/` for a native app with its screens bundled in,
`mobile/` for the same on a phone, and `cli/` for the app on a command line.

Surfaces never import each other. Code two of them run lives in one of two places, split
by origin: `db/` keeps what the schema points at (an `@computed` body), and `shared/` holds
the rest. Each is imported by alias, through `"imports"` in the app's `package.json`
(`#db/*` and `#shared/*`, both written by `fli new`). Neither one imports a surface or the server, `db/` may import `shared/` but
not the reverse, and a `shared/` file has to be pure and imported by two surfaces
(`FJS-D1320`):

```
my-app/
  frontier.config.js         ← deploy config (fli make:deploy)

  db/                        ← Data realm — Litestone, imported as #db/<file>
    schema.lite              ← single source of truth
    migrations/
    backups/

  shared/                    ← pure code two surfaces run, imported as #shared/<file>
                               (optional; not a surface — FJS-D1320)

  api/                       ← API realm — Junction
    index.ts                 ← bun --watch entry
    config/
      junction.config.js
    src/
      app.ts
      core/                  ← setup of what the framework ships: env, db, auth, gate,
                               channels, mailer, conduit targets, the claim resolver
      services/              ← *.service.ts, autoloaded at boot
      jobs/                  ← *.job.ts, autoloaded by caravan
      notifications/         ← *.notification.ts
      routes/                ← a file's path is the URL it answers; its GET/POST/… exports are the handlers
      plugins/               ← plugins the app wrote; app.ts installs each, in order
      providers/<name>/      ← the app's adapter to one third party, routes and all
      domain/<area>/         ← logic spanning models; a service calls it with the caller's db,
                               and a .mesa it renders to an email or a PDF
      components/<area>/     ← a .mesa another .mesa imports; at the root when two areas share it
    test/

  web/                       ← UI realm — Sierra + Mesa (the Vite root)
    index.html
    config/
      vite.config.js         ← configuration lives in config/, not at the root
      sierra.config.js
      routes.js              ← generated, do not edit
    public/                  ← static assets, copied verbatim
    src/
      main.js
      App.mesa
      routes/                ← file-system routes (.mesa / .md)
      resources/             ← createResource() bindings to Junction services
      components/<area>/     ← every other .mesa file
      lib/<area>/            ← every JS module that is not a route, resource or component
      stores/                ← state only the browser has: a watchProxy a component watches
    test/
    dist/                    ← build output

  site/                      ← UI realm — the public, prerendered site (optional)
    index.html               ← the DEV shell; a built page never uses it
    config/
      vite.config.js         ← the Vite root is site/, port 8600
      sierra.config.js       ← target: 'static' — plus `db` (what may be
                               published) and `document` (the page wrapper)
    public/
    src/
      main.js                ← optional side-effect imports; virtual:sierra mounts the routes
      routes/                ← file-tree routes, the same convention as web/
      islands/               ← the only JavaScript a prerendered page runs
      components/
    test/                    ← what proves the BUILD: files, not a running app
    deploy/                  ← serve.js + Dockerfile — the site origin
    dist/                    ← one index.html per route, plus island chunks

  widgets/                   ← UI realm — embeddable scripts (optional)
    index.html               ← the dev harness
    config/
      vite.config.js         ← the Vite root is widgets/, port 8200
      sierra.config.js       ← target: 'widget'
    src/
      embeds/                ← one component per embeddable script
      styles/
    test/                    ← a host page per widget, hostile CSS on purpose
    deploy/                  ← serve.js + Dockerfile — the widget origin
    dist/embeds/             ← the built scripts, one <script src> each

  extension/                 ← UI realm — a browser extension, MV3 (optional)
    config/
      jetty.config.js        ← name, permissions, islands, both browsers' blocks
    src/
      harbor/index.js        ← the service worker — required, and the only thing
                               here holding a Junction connection
      dock/App.mesa          ← the popup
      options/  piers/       ← the options page · full-page surfaces
      islands/*.js           ← content scripts, FLAT — a subfolder throws
    public/icons/            ← a 128px PNG; a store upload needs one
    test/                    ← what to load unpacked, and what to check by hand
    deploy/                  ← packaging for the two web stores
    dist/chrome/ dist/firefox/

  desktop/                   ← UI realm — a native app, screens bundled in (optional)
    config/
      desktop.config.js      ← wraps: 'web' borrows web/src; omit it to own src/
                               here · api: the API origin, required when wrapping
    src/                     ← only when it does not wrap another surface
    shell/                   ← the Tauri crate — the native window
    test/                    ← a probe inside the webview; there is no CDP
    deploy/build.mjs         ← builds the screens, then the shell
    dist/                    ← the bundled screens, compiled into the binary

  cli/                       ← the app on a command line (optional) — FJS-D397
    config/
      cli.config.js          ← the program's name, its tenant header, the default endpoint
    src/
      main.js                ← main(config) from @frontierjs/mcp/client
      routes/                ← hand-written commands, <service>/<method>.js; every
                               other command is /mcp's tool list at the key's standing
    test/                    ← the program as a process, against a running API

  deploy/                    ← everything about shipping — Dockerfile, deploy steps
```

**The database lives at the root** — shared by all sub-projects, owned by none of them.
`api/`, `web/`, `site/`, `widgets/`, `extension/`, `desktop/` and `cli/` are peers; none contains another,
and none contains `db/`.

**Inside `src/`, a file goes in the folder named for its kind, and an area is a
subfolder of that** (`FJS-D625`): `domain/scheduling/`, `components/reports/`,
`lib/search/`, never a `reports/` folder holding a route, a job and a component.
A loader finds a file by its kind, so a file in a feature folder is invisible to
it. In a folder a loader reads (`services/`, `jobs/`, `notifications/`), a file
without the loaded suffix is a private helper of the files beside it; in
`routes/` a `_`-prefixed file is. `routes/hooks/calendar.ts` answers
`/hooks/calendar`, `[id]` is the `{id}` capture, and two files answering one URL
are refused at boot (`FJS-D626`). Once
another folder imports it, it is domain logic and moves to `domain/`. A file that
two surfaces run belongs to the one that runs it, and the other gets its output
through a service (`FJS-D627`). A cache of server reads is not a store: it
belongs to the Resource.

**Which surfaces an app has is the app's business.** `fli new --template api-only`
leaves out `web/`; `--template site-only`, `--template widgets-only` and `--template
extension-only` leave out `api/`, `web/` and `db/` (a schema is what an API derives from), because a project whose whole product
is a public site — or embeddable widgets, or a browser extension — is a normal
FrontierJS project. `fli check`'s `app-layout` rule asks only that the schema is at the
root and that no surface is hiding inside another: folded into `web/`, a surface
inherits the SPA's build, its port and its release, and the first symptom is it
shipping when the app does.

A surface is its own sub-project when its **config**, its **tests** and its **release**
are a different set of answers from the SPA's. The five optional ones are:

| | `site/` | `widgets/` | `extension/` | `desktop/` | `cli/` |
| --- | --- | --- | --- | --- | --- |
| Config | `target: 'static'` — the bundle, then one prerendered file per route | `target: 'widget'` — N self-contained IIFEs, not one app | `jetty.config.js` — emits a *manifest*; one source, two browsers | `desktop.config.js` — which screens, and the API origin the bundle inlines | `cli.config.js` — the program's name and the header its tenant travels in; the commands are derived |
| Tests | the BUILD's files, and the islands that come alive in them | a host page it does not own, with hostile CSS | loaded unpacked into a browser profile; no URL to point at | a probe inside the shell's webview, which speaks no CDP | the program as a process, each command paired with the tool call it stands for |
| Release | a bucket and a CDN, with no application server behind it | static files on an origin a stranger's page links to | signed upload to two web stores, review in days | a native binary; installers and signing are not built yet | a compiled binary (`bun build --compile`) the app's own users install; not built yet |
| Ports | 8600 dev · 8700 served | 8200 dev · 8300 served | 8400 dev (the reload channel; nothing is served) | 8800 dev when it owns its screens; the shell's page is `tauri://localhost` | none — it is a client of `api/`'s `/mcp` |
| Create it | `fli make:site` | `fli make:widget <Name>` | `fli make:extension` | `fli make:desktop` · `--wraps web` | by hand for now — no generator writes one yet |

**`desktop/` is the one surface that may borrow another's screens** (`FJS-D263`).
`wraps: 'web'` builds `web/src` with `web/`'s own Vite config into `desktop/dist`, so a
desktop app that IS the console needs no second copy of it; the build still writes its
own `dist/`, because it inlines a different API origin and `vite build` empties
`outDir`. Omit `wraps` and `desktop/src/` is the screens, which is a desktop-only app.

**`mobile/` is named and not built yet** (`FJS-D691`). It wraps `web/` the way `desktop/`
does and has its own release: store signing and review. No generator writes it.

Each generator creates the surface the first time and tops it up after, so the app a
scaffold wrote is the app the next command extends.

**`site/` has a fourth answer, and it is what makes folding it into `web/` a defect
rather than a preference: output.** Sharing a Vite root shares a `dist/`, so the site's
build output lands inside the SPA's — and Vite empties `outDir` by default, so building
the SPA deletes the site with nothing said. `fli check` reports a `target: 'static'`
config found inside another surface for exactly this reason.

**Dev is an SPA and the build is files.** `target: 'static'` uses the SPA's Vite config
and prerenders afterwards, so `fli dev:site` serves the routes as a client-routed app —
that is the writing loop. The publish check, the island chunks and the one-file-per-route
output exist only in the build, so anything touching a `load()` or a page's frontmatter
is proved with `fli site:build`.

**Most sub-projects draw on the same six folders**, so knowing one means knowing
all of them:

| Folder | Holds |
| --- | --- |
| `config/` | configure your settings — `vite.config.js`, `sierra.config.js`, `junction.config.js` |
| `src/` | develop your project |
| `public/` | static assets, served or copied as-is |
| `test/` | test your code |
| `dist/` | build output, ready for distribution |
| `deploy/` | everything related to shipping the app |

**`test/` belongs to a surface and `tests/` belongs to the app, and the `s` is the whole
of the distinction.** `api/test/` grades the API, `web/test/` drives the browser, and a
test that belongs to no single surface goes in one `tests/` beside them. An app has at
most one, so a directory named `tests` inside a surface is a second answer to a question
the surface already answered.

**All Sierra code lives under `web/`** — `config/` and `src/` belong to the UI realm, not
to the app root. `web/` is the Vite root: `index.html` and the dev server's working
directory are there, and the dev server runs as `cd web && vite -c config/vite.config.js --configLoader native`.
Sierra locates `sierra.config.js` by looking beside `vite.config.js` first, so the
`config/` pair needs no extra wiring.

---

## Publishing status

**Every publishable package is on npm.** The badges below are the answer — a version written here
as text is a second origin that goes stale the next release. `fli ws:npm` compares this tree against the
registry and names any package that has drifted; the `registry` CI phase fails a
package `fli new` writes into an app that the registry has never heard of.

| Package | Realm | On npm |
| --- | --- | --- |
| `@frontierjs/litestone`     | Data | [![npm](https://img.shields.io/npm/v/@frontierjs/litestone)](https://www.npmjs.com/package/@frontierjs/litestone) |
| `@frontierjs/junction`      | API | [![npm](https://img.shields.io/npm/v/@frontierjs/junction)](https://www.npmjs.com/package/@frontierjs/junction) |
| `@frontierjs/sierra`        | UI | [![npm](https://img.shields.io/npm/v/@frontierjs/sierra)](https://www.npmjs.com/package/@frontierjs/sierra) |
| `@frontierjs/mesa`          | UI | [![npm](https://img.shields.io/npm/v/@frontierjs/mesa)](https://www.npmjs.com/package/@frontierjs/mesa) |
| `@frontierjs/ui`            | UI | [![npm](https://img.shields.io/npm/v/@frontierjs/ui)](https://www.npmjs.com/package/@frontierjs/ui) |
| `@frontierjs/css`           | UI | [![npm](https://img.shields.io/npm/v/@frontierjs/css)](https://www.npmjs.com/package/@frontierjs/css) |
| `@frontierjs/email-kit`     | UI | [![npm](https://img.shields.io/npm/v/@frontierjs/email-kit)](https://www.npmjs.com/package/@frontierjs/email-kit) |
| `@frontierjs/jetty`         | UI | [![npm](https://img.shields.io/npm/v/@frontierjs/jetty)](https://www.npmjs.com/package/@frontierjs/jetty) |
| `@frontierjs/auth`          | rig   | [![npm](https://img.shields.io/npm/v/@frontierjs/auth)](https://www.npmjs.com/package/@frontierjs/auth) |
| `@frontierjs/notifications` | rig   | [![npm](https://img.shields.io/npm/v/@frontierjs/notifications)](https://www.npmjs.com/package/@frontierjs/notifications) |
| `@frontierjs/caravan`       | jobs | [![npm](https://img.shields.io/npm/v/@frontierjs/caravan)](https://www.npmjs.com/package/@frontierjs/caravan) |
| `@frontierjs/conduit`       | integrations | [![npm](https://img.shields.io/npm/v/@frontierjs/conduit)](https://www.npmjs.com/package/@frontierjs/conduit) |
| `@frontierjs/mcp`           | API · agent | [![npm](https://img.shields.io/npm/v/@frontierjs/mcp)](https://www.npmjs.com/package/@frontierjs/mcp) |
| `@frontierjs/outpost`       | fleet | [![npm](https://img.shields.io/npm/v/@frontierjs/outpost)](https://www.npmjs.com/package/@frontierjs/outpost) |
| `@frontierjs/testing`       | Testing | [![npm](https://img.shields.io/npm/v/@frontierjs/testing)](https://www.npmjs.com/package/@frontierjs/testing) |
| `@frontierjs/cli`           | tooling | [![npm](https://img.shields.io/npm/v/@frontierjs/cli)](https://www.npmjs.com/package/@frontierjs/cli) |
| `create-frontier`           | tooling | [![npm](https://img.shields.io/npm/v/create-frontier)](https://www.npmjs.com/package/create-frontier) |
| `@frontierjs/config`        | tooling | [![npm](https://img.shields.io/npm/v/@frontierjs/config)](https://www.npmjs.com/package/@frontierjs/config) |
| `@frontierjs/toolbelt`      | substrate | [![npm](https://img.shields.io/npm/v/@frontierjs/toolbelt)](https://www.npmjs.com/package/@frontierjs/toolbelt) |

Two packages are `private` and never publish: `@frontierjs/basecamp` (an
application, not a library) and `vscode-frontierjs` (a marketplace extension,
which needs a publisher account rather than an npm one).

**Pin a version — never `latest` or `*`.** Below 1.0 a caret pins the *minor*
(`^0.1.0` is `>=0.1.0 <0.2.0`), which is the behavior a pre-alpha peer wants and
the trap in the other direction: a caret left behind by a minor bump excludes
every published copy, and nothing inside this workspace catches it, because a
`workspace:*` devDependency answers first and the range is never consulted.

To work against code newer than the registry, clone this repo and `bun install` —
in-repo apps resolve every package to `packages/`, not to `node_modules`.

---

## License

MIT