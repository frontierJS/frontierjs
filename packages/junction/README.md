# Junction

A pragmatic, batteries-included backend framework for Bun. Built on three ideas: Total.js's transport performance, Feathers's service model, and Bun's native SQLite. The goal is a framework you can understand completely in one sitting, ship real products with immediately, and extend without fighting the internals.

---

## Install

```bash
bun add @frontierjs/junction
```

**Bun only, and permanently so.** The transport is `Bun.serve`, static files and
logs go through `Bun.file`, and the cache battery imports
`bun:sqlite`. Under Node the import itself fails — Node refuses to strip types
inside `node_modules` — and a build step would only move that failure later, so
there is no Node path to have. `engines` says the same thing.

`@frontierjs/litestone` is an optional peer: install it and `createService`
generates all five CRUD methods, validation and `File` column wiring from the schema.
Without it, services are hand-written and everything else works unchanged.

## Quick start

Working on Junction itself, from a clone of the monorepo:

```bash
cd packages/junction
bun run dev        # starts example/app.ts with --watch

# In another terminal — fire up the interactive REPL:
bun run repl
```

Or test manually with curl:

```bash
curl http://localhost:3000/api/health
curl http://localhost:3000/api/users
curl -X POST http://localhost:3000/api/users \
  -H "Content-Type: application/json" \
  -d '{"name":"Alice","email":"alice@example.com"}'
```

Run the test suite:

```bash
bun run test
```

The example app keeps its data in a local SQLite file (`demo.db`) and needs no external services.

In your own app, `fli new my-app` (or `npm create frontier@latest my-app`) scaffolds the whole layout below; junction has no scaffolder of its own.

---

## Where Junction lives in an app

A FrontierJS app puts one directory at the root per realm, and Junction owns `api/`:

```
my-app/
├── db/                      ← Data realm — schema.lite, migrations
│   └── schema.lite
├── api/                     ← Junction. Everything below is yours
│   ├── index.ts             ← bun --watch entry
│   ├── config/              ← junction.config.js — plugins, middleware
│   ├── src/
│   │   ├── app.ts
│   │   ├── core/            ← env, Litestone client, auth, hooks
│   │   ├── services/        ← *.service.ts — autoloaded at boot, found without being declared
│   │   └── routes/          ← a file's path is its URL: routes/hooks/calendar.ts → /hooks/calendar
│   └── test/
└── web/                     ← UI realm — Sierra + Mesa
```

Every sub-project uses the same folders — `config/` `src/` `public/` `test/` `dist/`
`deploy/` — so `api/config/junction.config.js` sits exactly where
`web/config/sierra.config.js` does.

`api/` and `web/` are peers, and `db/` belongs to neither — the schema is shared, so it
sits above both. The API points Litestone's `createClient` at that one file, and the UI
build reads the same one; nothing is copied down into either. The full layout is in the
[root README](../../README.md#project-structure); `fli new` scaffolds it.

---

## Structure

The package itself:

```
packages/junction/
├── index.ts              ← the main entry: the four axes of a call and the host
│
├── src/core/
│   ├── app.ts            ← createApp() — lifecycle, plugins, service routing
│   ├── service.ts        ← createService(), callService()
│   ├── context.ts        ← ServiceContext, CallOptions, RequestMeta (ALS)
│   ├── envelope.ts       ← THE result envelope — wrap/unwrap, one owner
│   ├── hooks.ts          ← around/before/after/error pipeline
│   ├── hooks-builtin.ts  ← authenticate, requireRole, paginate, protect, …
│   ├── hooks-resilience.ts ← circuitBreaker, rateLimit
│   ├── litestone.ts      ← Litestone adapter, gateAuth, autoValidate
│   ├── schema.ts         ← createSchema(), v.* — zero-dep validation
│   ├── loader.ts         ← auto-discovery of *.service.ts files, and where they are
│   ├── logger.ts         ← ILogger — pretty dev / JSON prod
│   ├── env.ts            ← defineEnv() — typed, validated at startup; childEnv() for a spawn
│   └── errors.ts         ← named HTTP error classes
│
├── src/transport/
│   ├── http.ts           ← Bun.serve wrapper + public fetch() for tests
│   ├── router.ts         ← two-tier route cache (O(1) fixed + linear dynamic)
│   ├── bridge.ts         ← THE hard boundary between transport and services
│   ├── channels.ts       ← WebSocket channels, announce() hook, channels() plugin
│   ├── presence.ts       ← presence tracking + heartbeat
│   ├── health.ts         ← /health + /metrics endpoints (health)
│   ├── body.ts           ← JSON / multipart / urlencoded parser
│   ├── static.ts         ← range requests, etag, gzip, cache headers
│   ├── types.ts          ← TransportContext, WsContext, WsHandlerSet, SSE types
│   └── middleware.ts     ← cors, helmet, rateLimit, requestLogger, correlationId
│
├── src/plugins/
│   ├── manifest/         ← manifest — schema + migration state at /manifest
│   ├── openapi/          ← openapi() plugin, generateOpenAPI() — 3.1 from the registry
│   ├── webhooks/         ← at-least-once delivery, IWebhookStore, SQLite adapter
│   ├── devtools/         ← devtools plugin — what `fli gui`'s `:live` reads, `:call` calls through and `:data` reads rows through
│   └── outbox/, backfill/, commitments/, export/, metrics/  ← each holds its engine.ts
│
├── src/auth/
│   └── types.ts          ← IAuth, SessionContext
│
├── src/config/index.ts   ← loadConfig(), layered config files, deepMerge
├── src/events/index.ts   ← IEventBus (in-process, Redis-swappable interface)
├── src/cache/index.ts    ← ICache — in-memory
├── src/scheduler/index.ts ← cron + interval + once, aligned ticks
├── src/terminal/index.ts ← terminalSocket() — a shell over a raw socket (FJS-D2125)
├── src/mail/index.ts     ← IMail + SMTP/Resend adapters + capture/log mailers
├── src/ai/index.ts       ← ai({ doors }) — named toolbelt Doors on app.ai
├── src/client/index.ts   ← browser/Sierra client — service(), resource()
├── src/testing/index.ts  ← createTestApp(), request(), withTestMeta()
│
├── tools/                ← repl.ts and the snapshot/inspection scripts
├── example/              ← runnable apps (elegant.ts is the modern demo)
└── test/
```

The main entry is the four axes of a call — admission, call, carriage, announcement —
and the host: `createApp`, plugins, config (`FJS-D639`). Everything else is a battery
reached by its subpath: `/mail`, `/ai`, `/cache`, `/scheduler`, `/webhooks`,
`/openapi`, `/outbox`, `/backfill`, `/commitments`, `/manifest`, `/devtools`, `/export`,
`/metrics`, `/terminal`. A battery types its `app.<slot>` by augmenting an empty `App*` interface
(`AppMail`, `AppAI`, `AppCache`, `AppScheduler`, `AppOutbox`,
`AppCommitments`, `AppWebhooks`), so importing the subpath is what brings the type
(`FJS-D640`). Junction opens no database: `createApp({ db })` is the one way in.

---

## The REPL

The fastest way to explore a running API. Start your app, then in a second terminal:

```bash
bun run repl                              # connects to localhost:3000
bun run tools/repl.ts --port 4000
bun run tools/repl.ts --host staging.myapp.com --https
```

```
──────────────────────────────────────────────────────
  Junction REPL  → http://localhost:3000
──────────────────────────────────────────────────────
  tab  completes commands, paths & $vars
  type help for all commands  ·  ctrl+c to exit

○ › health
○ › get /users
○ › post /users {"name":"Alice","email":"a@b.com"}
● › auth my-token
● › set id = $_.id
● › get /users/$id
● › watch /health 2000
```

**Tab autocomplete** — commands, live API paths (fetched from `/metrics` on connect), and `$variable` names.

**Variables** — `$_` is auto-set to every response body. Named variables with `set`:

```
set payload {"name":"Alice","role":"admin"}
post /users $payload

set id = $_.id               ← capture a field from the last response
get /users/$id            ← expand in a path

last .data[0].email           ← dot-path extraction without a variable
inspect $_                    ← pretty-print last response
```

**Watch** — poll an endpoint on an interval. `ctrl+c` stops the watch without exiting.

**History replay** — `!3` replays history entry 3.

**Shortcuts** — `health`, `metrics`, `services` hit the built-in endpoints directly.

**Tutorial** — embedded interactive guide for onboarding new developers:

```
tutorial                    ← start from the beginning
tutorial auth               ← jump to the auth chapter
tutorial list               ← list all chapters (basics, auth, variables, power)
skip                        ← skip the current step
quit tutorial               ← pause (progress saved)
```

Four chapters, 18 hands-on steps. The REPL stays live throughout — you run real commands against your actual app and the tutorial validates what happened.

---

## The secret sauce

### 1. The transport bridge — `transport/bridge.ts`

**This is the most important file in the codebase.**

```
HTTP request
    ↓
bridge.toContext()   ← THE hard boundary
    ↓
hook pipeline
    ↓
service method
    ↓
bridge.toResponse()
    ↓
HTTP response
```

Nothing above the bridge ever touches `req`/`res`. Nothing below it knows what HTTP is. Services are completely transport-agnostic — the same service handles HTTP, WebSocket, and internal calls identically.

```typescript fragment
bridge.toContext(httpCtx, 'users', 'users', 'http', app)  // HTTP
bridge.toContext(wsCtx,   'users', 'users', 'websocket', app) // WebSocket
bridge.internal('users',  'create', { name: 'Alice' })        // internal — zero HTTP
```

**The call context.** What every hook and service method sees, on every
transport. There is no `ctx.params` — it was an open bag whose contents
propagated into sub-calls, which is the FeathersJS shared-mutation footgun. It
is four typed fields instead, each with one propagation rule:

```typescript fragment
ctx.user       // WHO is calling. Frozen. Propagates to internal calls.
ctx.caller.headers  // caller environment — ip, userAgent, headers. Read-only,
ctx.caller.ip       //   propagates. `{}` on internal calls.
ctx.route.roomId    // path captures ({id}, {room}). Router-only; {} internal.
ctx.locals          // per-call scratch. FRESH {} every call, does NOT propagate
                    //   — a sub-service cannot reach its caller's locals.
```

Alongside them, the two halves of what used to be one query object:

```typescript fragment
ctx.query       // FILTERS ONLY — becomes the WHERE clause. Never holds a
                //   `$`-prefixed key.
ctx.directives  // { limit, offset, orderBy, select, … } — how to SHAPE the
                //   result. The bridge translates `$limit` on the wire into
                //   this; no `$`-prefixed key survives it.
```

A filter VALUE may name the caller: `{ $auth: 'employeeId' }` stands for that
claim on the principal, so a screen asks for "not mine" without holding its own
id (`FJS-D1730`). On the wire it is `?submittedById[not][$auth]=employeeId`. It
is replaced from the caller's claims once the call is scoped to them, before a
`before` hook or the method reads `ctx.query`. A claim the caller does not hold,
one with no value, or a guest with no claims is a 400 naming it. Server code
reads `ctx.user.<claim>` instead.

```typescript
import { createApp, createService } from '@frontierjs/junction'
import { createClient }             from '@frontierjs/litestone'

const db = await createClient({ db: ':memory:', schema: `
  claim employeeId from Employee(userId)
  model User     { id String @id  @@auth }
  model Employee { id Int @id  userId String @unique  user User @relation(fields: [userId], references: [id]) }
  model Expense  {
    id            Int    @id @default(autoincrement())
    status        String
    submittedById Int
    @@allow(read, auth() != null)
  }
` })
const sys = db.asSystem()
await sys.user.create({ data: { id: 'u1' } })
await sys.employee.create({ data: { id: 1, userId: 'u1' } })
await sys.expense.create({ data: { status: 'submitted', submittedById: 1 } })
await sys.expense.create({ data: { status: 'submitted', submittedById: 2 } })

const app = createApp({ db })
app.services.register(createService({ name: 'expenses', model: 'Expense' }))

const inbox = await app.service('expenses').find(
  { status: 'submitted', submittedById: { not: { $auth: 'employeeId' } } },
  { user: { id: 'u1' } },
)
if (inbox.data.length !== 1 || inbox.data[0].submittedById !== 2) throw new Error('expected only the other employee\'s expense')
```

Internal callers pass directives under their own key — a flat `{ limit: 10 }`
is not a directive and is ignored:

```typescript
import { createService, $ } from '@frontierjs/junction'

app.services.register(createService({
  name: 'posts',
  async find() { return [{ limit: $.directives.limit }] },
}))

await app.service('posts').find({ status: 'open' }, { directives: { limit: 10 } })
```

Request-wide values — correlation id, idempotency key, locale — belong to the
whole request rather than any one call, so they ride an `AsyncLocalStorage`
store instead of being threaded through arguments:

```typescript
import { requestMeta } from '@frontierjs/junction'
const { correlationId } = requestMeta() ?? {}   // readable at any call depth
```

A `TransportContext` — what a raw route or a WS handler receives — says
**`ctx.route`** for the same thing: `app.get('/x/{id}', ctx => ctx.route.id)`.
One word per realm, so an idiom carried from one context to the other reads
`undefined` at worst rather than silently meaning something else. Route patterns
use `{id}`, not `:id` — a `:id` segment is matched literally and the route
silently never fires.

**Work that outlives the request** has no store to read, so it opens its own:

```typescript
import { createService } from '@frontierjs/junction'
import { createTestApp } from '@frontierjs/junction/testing'

const app = await createTestApp({
  users:    [{ id: 'u1' }],
  services: [createService({ name: 'orders', async patch() { return {} } })],
})
const userId = 'u1', id = 'o1'

await app.runAs(userId, async () => {
  await app.service('orders').patch(id, { status: 'shipped' })   // runs as them
})
```

`app.principal()` is the other half — who is in scope, asked from somewhere
holding no `ctx`, which is how a job records who enqueued it. See **Running as
somebody** below.

### 2. The hook pipeline — `core/hooks.ts`

```
around:enter → before → [method] → after → around:exit
                              ↓
                         error (if thrown)
```

Cross-cutting concerns — auth, validation, rate limiting, caching, real-time push — all live in hooks and compose without touching service method bodies.

```typescript
import { createService, announce, Forbidden } from '@frontierjs/junction'
import { authenticate, requireRole, logTiming } from '@frontierjs/junction/hooks'

// The app's own hooks: a hook is a function of the call's ctx
const requireWorkspace = () => (ctx) => { if (!ctx.user?.workspaceId) throw new Forbidden('No workspace') }
const validate = (ctx) => { if (!ctx.data?.ref) throw new Error('ref is required') }
const logError = (ctx) => app.logger.error(String(ctx.error))

app.services.register(createService({
  name: 'deployments',
  async create(ctx) { return { id: 1, ...ctx.data } },
  hooks: {
    around: { all: [logTiming(app.logger)] },
    before: {
      all:    [authenticate, requireWorkspace()],
      create: [requireRole('developer'), validate],
    },
    after: {
      all: [announce((_, ctx) => app.channel(`workspace:${ctx.user?.workspaceId}`))],
    },
    error: { all: [logError] },
  },
}))
```

**Short-circuit**: set `ctx.result` in a `before` hook to skip the method. This is how caching hooks work.

**`after` means after the METHOD, not after the call succeeded.** Hooks run in
sequence, so an `after` hook that sends an email runs, and a *later* `after`
hook throwing then makes the whole call report failure — the client sees a
rejected create whose email has already gone.

For the **write**, declare `transactional:` on the service:

```typescript
createService({ name: 'orders', model: 'Order', transactional: true })
createService({ name: 'orders', model: 'Order', transactional: ['create', 'pay'] })
```

One transaction spans the whole pipeline — before hooks, the method, and the
after hooks — so a later `after` hook throwing rolls the write back instead of
leaving a committed row behind a rejected response. `find`/`get` are never
wrapped. Declaring it without a Litestone client on `$.db` throws,
naming the service.

It also makes a bulk write all or nothing. A bulk create or filtered
patch/remove that fails on any row writes none of them and answers 422, with
the `{ data, error }` pairs in the error's `data.errors`. A partial-success
envelope never leaves a transactional call.

Two things it does not do, and both matter:

- **It does not make side effects atomic.** A transaction rolls back rows, not
  SMTP. An email an earlier `after` hook already sent stays sent. Put an
  irreversible effect **last** in the `after` chain, or dispatch it to
  `@frontierjs/caravan` and let the queue own delivery — noting that Caravan's
  queue is its own SQLite file, so dispatching buys retries, not atomicity.
- **It holds SQLite's single write lock for the whole pipeline**, `after` hooks
  included, so an `after` hook doing network I/O serializes every write in the
  app behind it. That is why it is off by default, and why irreversible work
  belongs in a job rather than in an `after` hook.

**Built-in hooks**, from `@frontierjs/junction/hooks`: `authenticate`, `requireRole`, `paginate`, `protect`, `allow`, `timestamps`, `logTiming`, `circuitBreaker`, `rateLimitHook`.

`protect()` supports dot-path notation for nested fields:

```typescript
import { createService } from '@frontierjs/junction'
import { protect } from '@frontierjs/junction/hooks'

// Top-level field
const accounts = createService({
  name: 'accounts',
  hooks: { after: { all: [protect('passwordHash')] } },
  async get() { return { id: 1, passwordHash: 'x' } },
})

// Nested field — strips meta.internal and auth.refreshToken from every result
const profiles = createService({
  name: 'profiles',
  hooks: { after: { all: [protect('meta.internal', 'auth.refreshToken')] } },
  async get() { return { id: 1, meta: { internal: 1, ok: 2 }, auth: { refreshToken: 'r' } } },
})

app.services.register(accounts)
app.services.register(profiles)
```

**`rateLimitHook`** — per-service, per-method rate limiting. Keys on `userId` for authenticated requests, falls back to IP for anonymous. Different from the `rateLimit` middleware, `app.configure(rateLimit(...))`, which applies globally to all HTTP routes.

```typescript
import { createService } from '@frontierjs/junction'
import { authenticate, rateLimitHook } from '@frontierjs/junction/hooks'

// Per-service: limit create to 10/minute per user
app.services.register(createService({
  name: 'posts',
  hooks: {
    before: {
      create: [rateLimitHook({ max: 10, window: '1 minute' })],
      all:    [authenticate],
    }
  }
}))

// Custom key — rate limit by organization
app.services.register(createService({
  name: 'invoices',
  hooks: {
    before: {
      create: [rateLimitHook({
        max:     100,
        window:  '1 hour',
        key:     (ctx) => ctx.user?.accountId ?? ctx.caller.ip,
        message: 'Organization limit reached',
      })]
    }
  }
}))
```

`rateLimitHook` counts in the process, so a restart resets it ([Middleware](#middleware)).

**`IEventBus.onAny()`** — subscribe to all events with the event name included:

```typescript
// Named subscription — no event name
app.events.on('orders:created', (data) => { /* data only */ })

// onAny — event name + data, unsubscribe function returned
const off = app.events.onAny((event, data) => {
  logger.info('event', { event, data })
})

// Useful for audit trails, metrics, and webhook fan-out
```

**`IEventBus.stats()`** — how many are listening, and to what. `hasListeners()`
answers a yes/no, which is the wrong question when an announcement goes missing:

```typescript
app.events.stats()
// { events: { 'orders:created': 2, '__any__': 1 }, total: 3 }
```

`'*'` and `'__any__'` keep their own keys — a subscriber to everything is a
different fact from a subscriber to one thing — and an event whose last handler
unsubscribed is omitted rather than reported as zero.

### 3. Custom methods as first-class citizens

Custom methods are defined directly on the service alongside CRUD — no separate wrapper needed.

```typescript
import { createService } from '@frontierjs/junction'
import { requireRole } from '@frontierjs/junction/hooks'

app.services.register(createService({
  name: 'servers',

  async reboot(ctx)    { return { id: ctx.id, status: 'rebooting' } },
  async heartbeat(ctx) { return { id: ctx.id, at: Date.now() } },
  async events(ctx)    { return [] },

  hooks: {
    before: { reboot: [requireRole('developer')] },
  },
}))
```

**Dispatch is by header, not by path** — *over HTTP*. A custom method follows the
same transport rule as CRUD: the browser client sends it over the WebSocket when
one is connected (a `service_call` frame naming the method, no URL involved), and
falls back to HTTP otherwise. The HTTP form calls the service's own URL with
`X-Service-Method`, which keeps the URL space flat and stops a method name from
colliding with a record id. The id is the path's, never the body's: the body is
`ctx.data`, and an `id` key in it leaves `ctx.id` null.

```bash
curl -X POST http://localhost:3000/servers/1 \
  -H 'x-service-method: reboot' -H 'content-type: application/json' -d '{}'
```

There is no `POST /servers/1/reboot` route — that 404s. CRUD names are blocked
from header override, and the case you write is the case that dispatches
(`getStats` stays `getStats`).

Custom methods run through the full hook pipeline — identical to CRUD methods. Hook targets use the method name as the key.

Works the same when the service is model-backed — the generated CRUD and your custom methods sit side by side:

```typescript
import { createService, $ } from '@frontierjs/junction'
import { authenticate, requireRole } from '@frontierjs/junction/hooks'

// The shape litestone's generateJsonSchema() answers: one entry per model
const jsonSchema = { $defs: { Server: { type: 'object', properties: { id: { type: 'integer' }, status: { type: 'string' } } } } }

app.services.register(createService({
  name:   'servers',
  model:  'Server',
  schema: jsonSchema,

  async reboot(ctx) {
    const db = $.db
    return db.server.update({ where: { id: ctx.id }, data: { status: 'rebooting' } })
  },

  hooks: {
    before: { reboot: [authenticate, requireRole('developer')] },
  },
}))
```

**A model-backed method's answer loses every key named like a protected column
of its model** (`@secret`, `@guarded`, `@encrypted`), at any depth, on every wire
(`FJS-D473`). A method that returns an `asSystem()` row can't leak that column
to the caller. A value meant to be shown once, such as a minted API key, goes
under a name that isn't a column. The server warns once per method when it
drops a key:

```typescript
import { createService, $ } from '@frontierjs/junction'

app.services.register(createService({
  name:  'accessTokens',
  model: 'AccessToken',     // its `token` column is @secret

  async mint(ctx) {
    const secret = crypto.randomUUID()
    const row    = await $.db.asSystem().accessToken.create({ data: { name: ctx.data.name, token: secret } })
    return { secret, accessToken: row }   // as `token`, the value would not arrive
  },
}))
```

### 4. WebSocket routing — `app.ws()`

Same `{param}` path syntax as HTTP routes. Handlers receive `WsContext` — params, query, headers, user all pre-resolved, no raw Bun types:

```typescript
app.ws('/chat/{roomId}', {
  open(ctx) {
    // ctx.route.roomId — extracted from the path
    // ctx.user          — auth resolved before open() is called
    ctx.send({ type: 'welcome', room: ctx.route.roomId })
  },
  message(ctx, msg) { ctx.send({ echo: msg }) },
  close(ctx, code, reason) { },
})
```

`app.ws` is the raw door (`FJS-D688`): the path takes `apiPrefix` as `app.post` does, and junction sends the peer no `connected` and no `{type:'error'}` frame, since a vendor's socket speaks its own protocol. Per-socket state is `ctx.locals`, and a handler's throw goes to `onError`. A third argument sets the route's own bounds:

```typescript
const tickets  = new Set(['t-1'])
const known    = (req: Request) => tickets.has(new URL(req.url).pathname.split('/').pop()!)
const handlers = { message(ctx, msg) { ctx.send(msg) } }

app.ws('/media/{ticket}', handlers, {
  limits:  { maxFramesPerSecond: 0, maxInFlight: 0, maxConnectionsPerIp: 0 },   // over config.http.ws, field by field
  upgrade: req => { if (!known(req)) return new Response('no such ticket', { status: 404 }) },
})
```

A frame past a route's bound closes the socket `1008` with the code (`rate_limited`, `too_many_in_flight`) as the reason. `maxPayloadLength` is Bun's, one for the whole server, so it is not a route option.

A frame sent the instant the socket opens waits until `open()` has settled, an async one included, and so does `close()`. Frames are not ordered among themselves: each `message()` starts when its frame arrives, so a handler that awaits I/O can see the next frame before the current one has finished.

### 5. Channels — real-time without polling

```typescript
import { createService, channels, announce } from '@frontierjs/junction'

app.configure(channels(app => {
  app.channels.on('connection', (session, conn) => {
    if (session?.workspaceId)
      app.channel(`workspace:${session.workspaceId}`).join(conn)
  })
}))

// In a service hook
app.services.register(createService({
  name: 'deployments',
  async create(ctx) { return { id: 1, ...ctx.data } },
  hooks: {
    after: {
      create: [announce((_, ctx) => app.channel(`workspace:${ctx.user?.workspaceId}`))],
    },
  },
}))
```

The hook runs only for a service call. A write a job makes as the system is
announced by a `channel:` function on the service instead (`channel: (row, ctx) =>
app.channel(...)`, with `ctx` null for a background write), never by both.

Client: `{ type: 'event', event: 'deployments created', data: { ... } }`

**A room is a channel bound to one row** (`FJS-D596`). Presence and
`channel(name).send` are not graded per recipient, so the room's membership is
kept true instead:

```typescript
const setup = () => {}   // the channel setup above
app.configure(channels(setup, { rooms: { 'page:{id}': 'Page' }, presence: ['page:*'] }))

// in the connection hook: graded at the Data boundary, answers whether it admitted
app.channels.on('connection', async (session, conn) => {
  const id = conn.data.query.page        // the upgrade's search: /ws?page=7
  if (id) await app.channel(`page:${id}`).join(conn)
})
```

A service call cannot reach the socket it arrived on, so a room is chosen at the
upgrade, or asked for later. The client says which at the upgrade with
`socketQuery`, kept across a reconnect; `client.setSocketQuery({ page: '8' })`
cycles the socket into another room, the way `setToken` cycles it for another
principal. A room whose row was created after the socket opened is asked for
with `client.presence.set('page:9')`: its `subscribe` frame on a BOUND name
takes the same graded join, and joins only the tab that asked (`FJS-D974`). On
any other name it never joins.

A room admitted by a credential that is not a session reads it from
`conn.data.bearer`: the token the client was given with `setToken` rides the
subprotocol list, never the URL, and reaches the hook with or without an auth
plugin (`FJS-D2238`). With one configured, that token is also verified as a
session, and a token it refuses closes the socket `4001`.

The join reads the row as the system and asks the joiner's read verdict on it.
After every committed write to a model the row's read policy reaches
(`db.$readReach`), each member is asked again; one who lost the row leaves the
room and is sent `presence:sync` with no members. With a `claims` resolver
installed the policy's reach cannot be read, so every committed write asks again.
Needs `createApp({ db })`, or
`createApp({ tenants })` with the tenant in the pattern
(`'{tenant}:page:{id}': 'Page'`): the room reads its row through that tenant's
client, and a write in one tenant asks no room of another.

### 6. Compiled hook pipelines

Hook pipelines are merged and compiled once per service during `app.start()`, after all plugins have registered. Per-request cost is a plain array lookup — no allocation, no merging.

---

## Response helpers

```typescript fragment
ctx.json(data, status?)
ctx.text(data, status?)
ctx.html(data, status?)
ctx.empty(status?)
ctx.redirect(url, status?)
ctx.file(path, { download?, etag?, type?, cacheControl? })
// A stored object states its own identity -- the row's hash as `etag`, the declared
// mime as `type`, `private, max-age=…` as `cacheControl` -- and 304, Range (206/416),
// nosniff and `download` (an attachment name, or `true` for the file's own) still apply.
ctx.stream(readable, type, status?)

// Pagination envelope with next/prev links built from the request URL
ctx.paginate(rows, total, { limit, offset })
// → { data, total, limit, offset, next: '/posts?$limit=20&$offset=20', prev: null }

// Server-Sent Events
const { response, send, close, onDisconnect } = ctx.sse()
send({ event: 'update', data: { ts: Date.now() } })

// onDisconnect — fires when the client closes the connection.
// Use it to clean up timers and subscriptions — no more hard timeouts needed.
const off = app.events.on('orders:created', (order) => send({ event: 'order', data: order }))
const heartbeat = setInterval(() => send({ event: 'ping', data: {} }), 30_000)
onDisconnect(() => { off(); clearInterval(heartbeat) })

return response
```

The frame is `@frontierjs/toolbelt/sse`'s `formatEvent`, and a page reads it back
with `readEvents` from `@frontierjs/sierra/fetch` — over `fetch`, because
`EventSource` cannot send a bearer token. `send` refuses an `event` or `id`
holding a line break.

**Build a stream with `ctx.stream()` or `ctx.sse()`.** To a caller that accepts
gzip the transport reads a compressible body to its end before it sends it, and
a `new Response(readable)` of your own looks like any other body, so a
`text/csv` or `application/x-ndjson` stream written that way arrives in one
piece when it closes. The helpers mark their response as streamed. A route that
must build its own sets `content-encoding` on it, which exempts the body.
Outside production the transport warns, once per route, when a body is held
over a second for compression.

---

## Methods the transport answers for you

Three answers no app registers:

| Request | Answer |
| --- | --- |
| `HEAD /things` where `GET /things` is registered | the GET route runs, headers intact, body dropped by the runtime |
| `DELETE /things` where only `GET`/`POST` are | `405` with `Allow: GET, HEAD, OPTIONS, POST` |
| `OPTIONS /things` where nothing claimed it | `204` with the same `Allow` |
| any method on a path nothing answers | `404` — the URL is wrong, not the verb |

A route registered with `router.head(...)` or `router.options(...)` wins over
either fallback, which is how `cors()`'s `OPTIONS /*` keeps every preflight.
`Allow` lists the methods the router holds for THAT path. A service's
`/{service}` and `/{service}/{id}` are registered for every verb, so `OPTIONS`
on one lists them all, read-only or not; a verb the service does not offer is
the service's own `405`, naming the methods it does (`Service 'audit' does not
offer 'remove' (allowed: find)`).

---

## Health and metrics

```typescript
import { health } from '@frontierjs/junction'

app.configure(health())

// With auth, custom path, and custom readiness checks:
app.configure(health({
  path:  '/_internal',
  token: process.env.METRICS_TOKEN,
  checks: {
    redis:      async () => { await redis.ping(); return true },
    thirdParty: async () => (await fetch('https://api.x.com/ping')).ok,
  },
}))
```

There is no built-in database check — junction opens no database, so the app names its client's check in `checks`.

**`GET /health`** — readiness: `200` when healthy, `503` when any check fails or the app is draining. **`GET /health/live`** — liveness: consults no check, so a draining process is still alive. Point a `readinessProbe` at the first and a `livenessProbe` at the second.

**`GET /metrics`** — process memory, request counts, response types, WebSocket connections, cache hit rate, service registry. Outside development — `NODE_ENV` anything but unset, `development` or `test` — it is not mounted unless `token` or `authFn` is set, since it names the pid and every service. Either option gates `/health` too.

A plugin contributes its own block through `app.registerMetricsSource(name, fn)`
rather than mounting a second endpoint: Caravan adds `jobs`, the outbox adds
`outbox`. The function must be **synchronous** — its return value is assigned
straight into the body, so a promise would serialize as `{}`; anything that
needs a query caches it rather than running one per scrape.

A plugin's own readiness check goes through `app.registerReadiness(name, fn)` —
Caravan registers `jobs`, the outbox `outbox` — and is answered in `/health`'s
`checks` beside the app's.

### Exporting to a collector — `otlp()`

```typescript
import { otlp } from '@frontierjs/junction/otlp'

app.configure(otlp({
  endpoint: process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? 'http://collector:4318',   // required: it throws without one
  headers:  { authorization: `Bearer ${process.env.OTEL_TOKEN}` },
}))
```

The one door from the process to an OpenTelemetry collector or vendor, as
OTLP/JSON over `fetch`. It sends:

- **spans** — one per service call, a child per hook and per query. A call made
  from inside another call is that call's child. A request carrying a
  `traceparent` continues its trace; otherwise the trace id is the request's
  `correlationId`.
- **the log**, each line carrying the trace and span it was written inside, with
  the logger's secret-key redaction applied.
- **every metric source** (`/metrics`'s numbers) as a gauge, once a minute.

It never sends the audit trail, and a query span names the table, operation and
row count but never the SQL, its params or its args. Sampling follows the
caller: a `traceparent` with the sampled flag off exports no spans; anything
else is exported, and a collector drops what it does not want. A collector that
is down costs telemetry, not requests — the queue is bounded, a failed POST is
not retried, and `exported`/`dropped`/`failed` appear in `/metrics` under
`otlp`. The timers run in `work()`, so a one-shot process exports nothing.

### Announcing a second listener

An app that starts its own sidecar — a dev mail catcher, a stand-in payment
provider — has a process nothing here can see: the boot banner is derived from
mounted routes and a sidecar has none.

```typescript
// The sink is your process, started by you — Bun.spawn(['mailpit']) or the like —
// and you hold its handle
app.registerDevService('mail', {
  url:  'http://localhost:8111',
  note: 'inbox: http://localhost:8111/',
})
```

It gets a line on the boot banner and a `devServices` entry in `/manifest`.
Announcing is all it does: junction never starts, stops or health-checks the
process — you already hold the handle that can.

---

## Middleware

```typescript
import { cors, helmet, rateLimit, requestLogger, correlationId, csrf } from '@frontierjs/junction'

app.configure(cors({ origins: ['https://myapp.com'] }))
app.configure(helmet())
app.configure(rateLimit({ max: 100, window: 60_000 }))
app.configure(requestLogger())

// Stamps ctx.requestId and echoes it as X-Request-ID on every response
app.configure(correlationId())

// CSRF protection for cookie-session APIs — see section below
app.configure(csrf({ origins: ['https://myapp.com'] }))
```

> **A cross-origin page reads only the response headers `cors()` exposes.** Fetch hides the rest, so a version a raw route stamps reads as absent: name it in `cors({ origins, exposeHeaders: ['X-Lathe-Version'] })`, or `middleware: { cors: { exposeHeaders } }` in `junction.config.js`. Junction's own `x-frontier-build` and `x-frontier-credential`, which the browser client reads, are always exposed (`FJS-4227`).

> **A method a client streams opts out of the line with `log: false`** — `methods: [{ method: 'nudge', gate: 0, read: true, log: false }]` (`FJS-D2129`). `requestLogger` writes no line for that method over HTTP or the socket while it answers below 400; a refused call still logs, so a streaming method's abuse leaves a trace. A custom method only.

> **A method states what an in-app agent may do with it as `ai:`** — `methods: [{ method: 'send', gate: 4, ai: 'approve' }]`, a CRUD verb too (`{ method: 'create', ai: 'draft' }`) (`FJS-D2433`). One of `TOOL_CLASSES` (`read`, `draft`, `approve`, `never`), reported as `describe().methodClasses`; a word outside them is refused at build by name. Junction enforces nothing about it: `@frontierjs/mcp` reads it into each tool's class, with a default per verb where nothing is declared.

> **One id per request.** A request's correlation id is the trace id of the `traceparent` it states, else its `X-Request-ID`, else 32 hex junction mints, and the log line, the audit row, a job's row and conduit's outbound call all carry it. An inbound id that is malformed (a `traceparent` that does not parse, an `X-Request-ID` outside 1–128 characters of `[A-Za-z0-9_.:@-]`) is replaced, not refused (`FJS-D660`).

> **Helmet sends a strict CSP by default** — `default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'`, in development too (`FJS-D1192`). An inline `<script>`, a `style=` attribute and a CDN asset are refused. An app widens it with `http: { helmet: { csp: '…' } }` — `middleware: { helmet: { csp } }` in `junction.config.js` — or drops it with `csp: false`. Widen by appending to the exported default rather than restating it: `` `${defaultCsp()}; font-src 'self' https://fonts.gstatic.com` `` (`defaultCsp('sameorigin')` when `frame` is). One page loosens only itself by setting its own `Content-Security-Policy` on the Response it returns, which helmet leaves alone, as `openapi({ ui: true })`'s docs page does.
>
> **Under `fli dev` the web pages carry no policy.** The Vite dev server serves them and sends no CSP; helmet's reaches only what junction answers. A page that breaks under the policy — an inline `onsubmit=`, a CDN font — breaks only once the API serves the built web (`web/dist/client`, through `http.static`), as in production.

> **Every throttle counts in the process** (`FJS-D1193`): the `rateLimit` middleware, `rateLimitHook`, the `ddos` gate, the WebSocket per-address cap and auth's `/auth/*` buckets. A restart resets every counter, and N processes or machines allow N times the budget. Behind more than one process, also set the limit at the proxy (nginx `limit_req`, Cloudflare).

---

## CSRF protection

The bearer token pattern (`Authorization: Bearer ...`) is **inherently CSRF-safe** — a cross-origin page cannot set arbitrary request headers, so it can never forge a bearer-token request on behalf of a victim. `csrf()` is needed with **cookie-based sessions**, and **cookie mode installs it for you** (`FJS-D610`): `auth(auth, { cookieAuth: true })` or `config.auth.cookie` turns it on at start, with `middleware.csrf` (or else `middleware.cors.origins`) as the list of other origins allowed. `SameSite=Lax` alone is not enough — a cross-site form POST to `/auth/login` carries no cookie and *sets* one.

```typescript
// Run cors() first so preflight is handled before csrf() checks the origin
app.configure(cors({ origins: ['https://myapp.com'] }))
app.configure(csrf())                                       // the app's own origin only
app.configure(csrf({ origins: ['https://admin.myapp.com'] })) // and these
```

For every `POST/PUT/PATCH/DELETE` request: `Sec-Fetch-Site: same-origin` or `none` passes; an `Origin` (else the origin of `Referer`) on the list passes; `Sec-Fetch-Site: cross-site` or `same-site` is refused, the latter because a sibling subdomain is the same *site* and `SameSite` sends it the cookie; a browser with no `Sec-Fetch-Site` passes when its `Origin` names the request's `Host`; and a request with no origin information at all passes, since only a browser can be made to send a forged request. Behind a proxy the `Host` comparison needs the host header to survive the hop.

**`FRONTIER_CORS_ORIGINS` — the list a deploy derives.** A comma-separated environment variable that `fli deploy` sets on the container (the web domain's `https://` origin when the API has a domain of its own, plus a desktop shell's `tauri://localhost` and `http://tauri.localhost`). It is joined onto `middleware.cors.origins`, and onto `middleware.csrf.origins` when that declares its own list; a declared `'*'` stays as written, and unset changes nothing. `cors.credentials` is still the app's to set.

**`combineOrigins()` — share one list between cors and csrf:**

```typescript
import { combineOrigins } from '@frontierjs/junction'

const origins = combineOrigins(['https://myapp.com', 'https://admin.myapp.com'])

app.configure(cors(origins.forCors()))   // passes origins as-is (supports '*')
app.configure(csrf(origins.forCsrf()))   // same list, '*' coerced to allow-all
```

**Full options:**

```typescript
// Function predicate — wildcard subdomains etc.
app.configure(csrf({ origins: (o) => o.endsWith('.myapp.com') }))

// Refuse a request with no Origin, Referer or Sec-Fetch-Site (the default allows it)
app.configure(csrf({ allowMissingOrigin: false }))

// Custom rejection handler — log instead of throwing
app.configure(csrf({
  origins:    ['https://myapp.com'],
  onRejected: (ctx, reason) => logger.warn('CSRF blocked', { reason, ip: ctx.ip }),
}))
```

**With cookie sessions from any auth library:**

```typescript
import { cors, csrf, combineOrigins } from '@frontierjs/junction'

const origins = combineOrigins(['https://myapp.com'])

// 1. cors() first — handles OPTIONS preflight before csrf() runs
app.configure(cors({ ...origins.forCors(), credentials: true }))

// 2. csrf() second — protects POST/PUT/PATCH/DELETE against cross-site requests
//    Needed whenever a session cookie exists
app.configure(csrf(origins.forCsrf()))
```

If you use **bearer tokens only** (no cookies), omit `csrf()` entirely — bearer tokens are already CSRF-safe.

---

## Circuit breaker


```typescript
import { createService } from '@frontierjs/junction'
import { circuitBreaker } from '@frontierjs/junction/hooks'

app.services.register(createService({
  name: 'rates',
  async find() { return (await fetch('https://rates.example.com/today')).json() },
  hooks: {
    around: {
      all: [circuitBreaker({
        threshold: 5,         // open after 5 consecutive failures
        timeout:   30_000,    // wait 30s before probing again (OPEN → HALF_OPEN)
        onOpen:    (ctx) => app.logger.warn(`Circuit open: ${ctx.service}`),
        onClose:   (ctx) => app.logger.info(`Circuit closed: ${ctx.service}`),
      })]
    }
  },
}))
```

Throws `Unavailable` (503) in open state so error hooks and logging still run.

---

## API versioning

```typescript
import { createApp, defaultConfig } from '@frontierjs/junction'

const config = { ...defaultConfig, name: 'notes' }
const app = createApp({
  config: { ...config, apiPrefix: '/api/v1' },
})
// All services now at: /api/v1/users, /api/v1/notes, etc.
```

**Every route registered through `app.get`/`app.post`/… moves with it**, not
just the service routes: `/api/v1/health`, `/api/v1/auth/login`,
`/api/v1/webhooks`. A route that must sit at a fixed path — a callback URL
somebody else owns, a probe path an orchestrator owns — is registered on
`app.http.router` directly, the layer beneath the shortcuts, which applies no
prefix. Every route handler, on either layer, runs inside the request scope.

**The `channels()` socket does not move**: it is at the origin's `/ws` under any
prefix, so a proxy in front of the app forwards two paths, `/api` and `/ws`. An
`app.ws` route of your own takes the prefix as `app.get` does.

Default is `''` — services mount at `/{service}`. Handles missing/extra slashes automatically, so `api`, `/api` and `/api/` all mean the same thing.

The browser client takes the same option and must be given the same value:

```typescript
createJunctionClient({ url: 'http://localhost:3000', apiPrefix: '/api/v1' })
// client.auth.signIn() then posts to /api/v1/auth/login — `authPrefix` is the auth
// plugin's own prefix and stays relative to this one.
```

---

## Idempotency-Key

A mutating request carrying an `Idempotency-Key` header executes **once**. The
repeat replays the first call's answer without running the pipeline again — no
second hook, no second row, no second broadcast.

```bash
curl -X POST localhost:3000/orders -H "Authorization: Bearer $TOKEN" -H 'Idempotency-Key: 8f3c…' -d '{...}'   # runs
curl -X POST localhost:3000/orders -H "Authorization: Bearer $TOKEN" -H 'Idempotency-Key: 8f3c…' -d '{...}'   # replays
```

The key is scoped to the service, the method, **the principal and the tenant**, and
it names the request's outermost call: a service called from inside that one runs
or does not with it. Replay runs the app's data hook, which is what names the
tenant, and skips the rest of the hook pipeline, so it skips the auth checks in it, and a key shared across
callers would hand one caller another's answer. A caller with no principal has
nothing to scope by, so its key is ignored. Reads are never replayed.

Two cases worth knowing:

- **A failed call releases its key.** A caller is entitled to retry a request
  that did not succeed, and remembering the failure would answer the retry with
  the failure.
- **A duplicate arriving while the first is still running** is a `409` with
  `retryable: true` — the first may yet succeed, and then the request is
  answerable. It is not executed in parallel, which is the outcome the key
  exists to prevent.

```typescript
import { createTestApp } from '@frontierjs/junction/testing'

const app = await createTestApp({ config: {
  idempotency: {
    enabled:    true,          // default
    ttl:        '24 hours',    // how long a completed key is remembered
    pendingTtl: '2 minutes',   // how long the in-flight marker lives
  }
} })
```

Backed by the app cache, so it is per-process: two instances behind a load
balancer do not share it. Nothing is stored unless a caller sends a key.

---

## Bulk operations

Bulk `patch` and `remove` without an `id` are disabled by default — a guard against accidental whole-table mutations:

```typescript
createService({
  name:      'logs',
  allowBulk: true,    // opt in explicitly
  bulkMax:   1000,    // optional — rows one filtered write or one array create may carry (default 1000)
})
// DELETE /logs?status=archived  ← now allowed
// DELETE /logs                  ← still rejected (no filter conditions)
```

**A filtered write runs one statement per row**, and answers the same envelope a bulk create does — the rows it wrote in `data`, one `{ data, error }` pair per row it could not in `errors`:

```json
{ "kind": "list", "data": [ { "id": 1, "status": "shipped" } ], "total": 1,
  "errors": [ { "data": { "id": 2 }, "error": { "type": "about:blank", "title": "Bad Request", "status": 400, "detail": "…", "kind": "invalid_request", "retryable": false } } ] }
```

Row by row rather than one `UPDATE` because that is what applies the schema. Litestone's `updateMany` refuses a `@@transitions` column outright (`BulkTransitionError`, a 400: a bulk write reads no from-state to grade), and bumps `@version` without requiring it. A loop of single-row updates grades each row's move and checks each row's version. A compare-and-set claim on a status column is not an `updateMany` filtered on the status. It is `db.<model>.transition(id, '<move>')`, whose from-state sits in the `UPDATE`'s `WHERE`, so a second claimer gets a `TransitionConflictError`. What follows from the loop:

- **`bulkMax` refuses before it writes.** One statement per row means an unbounded filter is unbounded work under SQLite's single write lock. Over the cap the call is a 400 naming the count. An array create takes the same cap: more rows than `bulkMax` in one POST is refused before the first is written. It runs as one transaction with a savepoint per row, so a failed row rolls back alone and the POST pays one commit, while every other writer waits for the whole array.
- **A `$` parameter that names fewer rows is a 400, before anything is written** — `$limit`, `$offset`, `$search`, `$onlyDeleted` and the like, on the derived write and a hand-written one alike. The write takes every row the filter matches, so dropping `$limit=1` would take more than was asked (`FJS-D2615`).
- **Only rows the caller can read are touched.** Selecting the targets applies the read policy; the write applies the update/delete one.
- **A caller-supplied `@version` is refused** — one value cannot be right for N rows. Each row is written against the version selected with it, so a row that moved underneath lands in `errors` as a `VersionConflictError` instead of being overwritten.
- **No atomicity**, the same trade bulk create makes. `transactional: true` on the service buys all-or-nothing back: one failed row is a 422 carrying the failures, and nothing is written.

---

## Config options

| Key | Type | Default | Description |
|---|---|---|---|
| `port` | `number` | `3000` | HTTP port. `FRONTIER_PORT_BE` (the slot `fli dev` and `fli deploy` hand the process), else a bare `PORT` (a PaaS's), beats the file; a `port` passed in `createApp`'s `config` beats both |
| `hostname` | `string` | `'0.0.0.0'` | Bind address. `FRONTIER_HOSTNAME` beats the file; a desktop sidecar sets it to `127.0.0.1` so the API is not on the network |
| `apiPrefix` | `string` | `''` | Prefix for every route the app registers — `''` mounts services at `/{service}`. The `channels()` socket stays at `/ws` |
| `publicUrl` | `string` | `FRONTIER_API_URL` | The origin a client reaches the API at, with no path and no trailing slash, or start refuses it (`FJS-D1935`). Stated, never derived from a request: auth's provider redirect URI and the local file URLs are built on it. A file's `app:` or `createApp`'s `config` beats the env |
| `paginate` | `{ default, max }` | `{ default: 20, max: 100 }` | Page size of every model service that declares no `paginate` — `default` when `$limit` is unstated, `max` the most a wire `$limit` may ask for (above it is a 400). A service's own `paginate` wins. In `junction.config.js` it goes under `app:` |
| `http.drainTimeout` | `number` | a third of `shutdown.timeout` | ms an in-flight request gets to finish during shutdown |
| `shutdown.timeout` | `number` | the stop grace less 1 s | ms the WHOLE shutdown gets, inside `FRONTIER_STOP_GRACE` (10 s when unset). Past it the process exits **1** rather than waiting — a hung step used to end with node exiting 0 |
| `shutdown.pluginTimeout` | `number` | the rest of `shutdown.timeout` | ms each plugin's `shutdown()` gets. One that never settles is logged and skipped instead of taking the rest of the list with it |
| `shutdown.crashHandlers` | `boolean` | `true` | install `unhandledRejection`/`uncaughtException` handlers that log, emit `app:crash` (`{ message, error }`) and await its listeners for at most 3 s, stop the app and exit 1. The listeners and the stop share `shutdown.timeout`; a second throw is logged and starts nothing. Skipped where the app already has its own |
| `http.compress` | `boolean` | `true` | gzip responses |
| `http.maxBodySize` | `number` | `262144` | max request body bytes. A body declaring no length is read incrementally and cancelled at the bound, so it is a memory limit and not only a check. It also bounds every service call, login and (through `maxFrameBytes`) every socket frame, so one route that takes more states its own `maxBodySize` in its options instead |
| `http.idleTimeout` | `number` | the runtime's `10` | seconds a connection may go without progress before the RUNTIME closes it. `0` disables; above `255` is refused at boot. Coarse — measured, it closes at about twice the value with a floor near four seconds, so it is not a deadline |
| `http.requestTimeout` | `number` | off | ms a handler may take before the app answers `503` itself. Absent means no bound. Setting it raises the runtime's per-request timer, so this answer wins the race instead of the socket resetting. It does not stop the handler |
| `http.tls` | `{ cert, key }` | off | Serve https from a PEM cert and key, given as paths (a missing file is refused at boot, naming it). Development only: a client that refuses `http://`, localhost included (the Bitwarden CLI), needs the app itself to speak TLS; in production a proxy does |
| `http.maxConcurrentRequests` | `number` | off | requests being handled at once before the next is refused `503` + `Retry-After: 1` with a `retryable: true` body, before any work. Counts requests, not sockets — Bun has no connection hook, so an idle keep-alive socket is invisible. A WebSocket upgrade is not counted; `http.ws.maxConnections` bounds those and the two are never summed. `0` or absent is unlimited |
| `http.ws.maxFrameBytes` | `number` | `maxBodySize` | largest inbound frame this app accepts. Refused by name — 1009 `frame_too_large` — because Bun's own ceiling closes with a bare 1006 that reads as the network dropping. Follows `maxBodySize` by default: a socket must not be a wider door than a POST |
| `http.ws.maxPayloadLength` | `number` | `1048576` | the runtime's ceiling — what this process will buffer at all |
| `http.ws.maxFramesPerSecond` | `number` | `100` | per socket, token bucket, burst 2x. Over it a frame is dropped and the client is told once a second |
| `http.ws.maxInFlight` | `number` | `32` | concurrent unresolved frames per socket. The rate bounds arrivals; this bounds outstanding work |
| `http.ws.maxConnectionsPerIp` | `number` | `256` | refused at the upgrade with a 503, so the caller reads a status rather than a close code. 0 is unlimited |
| `http.ws.maxConnections` | `number` | `0` | total sockets. Unlimited by default — only an operator knows what the box holds |
| `http.ws.reverifySeconds` | `number` | `60` | seconds a socket that sends nothing keeps its principal before `verifySession` is asked again; every frame asks it anyway. A session gone closes the app's socket 4001, a changed principal closes 1001 and the reconnect re-resolves it. `0` asks only on a frame (`FJS-D1201`) |
| `cache.defaultTtl` | `string` | `'5 minutes'` | default entry TTL of `app.cache`. A service's `cache: true` does not read it: it keeps 30 seconds |

### Where the services are

Where `createApp({ root: import.meta.url })` says (`FJS-D1080`). The root is
the directory of the module that calls `createApp`, and every folder derives
from it: `services/` and `routes/` beside it, caravan's `jobs/` and the
notifications plugin's `notifications/` beside it too, `junction.config.js` in
`../config` above it. Nothing is probed from the entry file or the working
directory — under a test runner or a drive both name the RUNNER — and an app
with no root reads nothing from disk.

```
api/src/app.ts        createApp({ root: import.meta.url })
api/src/services/     *.service.ts
api/src/jobs/         *.job.ts
api/config/           junction.config.js
```

The boot banner carries the answer either way:

```
🚀 shop v1.0.0
    services  20
    autoload  api/src/services
🚀 shop v1.0.0
    services  3
    autoload  none — no api/src/services
```

The second banner is an app that loaded nothing and will 404 every route those
services would have mounted. Nothing throws — a missing directory is a
deliberate no-op — so the banner is where that shows.

### Where the routes are

A route is a URL an outsider fixes — a vendor's webhook setting, a link in an
inbox. Junction loads the `routes/` folder **beside the services folder** (or
beside the entry, when there are no services), and a file's path there is the
URL it answers. Its `GET`, `POST`, `PUT`, `PATCH` and `DELETE` exports are the
handlers, the same `(ctx) => …` that `app.get` takes. A route file has no
closure over the app, so it reaches the app as `ctx.app`, the object
`createApp` returned (`FJS-D1663`):

```ts
// api/src/routes/hooks/calendar.ts  →  POST /hooks/calendar
export const POST = async (ctx) => { /* verify the signature, answer 200 */ }

// api/src/routes/archive/[id].ts    →  GET /archive/{id}
export const GET = async (ctx) => {
  ctx.app.logger.info('archive fetched', { id: ctx.route.id })
  return ctx.app.service('archives').get(ctx.route.id).then(row => ctx.json(row))
}

// api/src/routes/files/[id].ts      →  GET /files/{id}, read as ctx.route.id
// api/src/routes/index.ts           →  GET /

// api/src/routes/content.ts         →  PUT /content, its body unread
export const options = { PUT: { body: 'stream' } }
export const PUT = async (ctx) => { /* pipe ctx.body somewhere */ }
```

`options` is keyed by verb, and each value is that verb's third argument to
`app.put`, `app.get` and the rest (`FJS-D2219`). A route that takes a larger
body than `http.maxBodySize` states its own bound there, and login, every other
route and every socket frame keep the app's:

```ts
// api/src/routes/ciphers/import.ts  →  POST /ciphers/import, up to 16 MB parsed
export const options = { POST: { maxBodySize: 16 * 1024 * 1024 } }
export const POST = async (ctx) => { /* ctx.body is the whole vault */ }
```

 `apiPrefix` applies as it does
to `app.get`. A file or folder beginning `_` is private to the files beside it.
Boot refuses, naming the files, a file that exports no verb, one whose `options`
names a verb it does not export, one that threw, and two that answer one URL (`routes/a.ts` and
`routes/a/index.ts`, or `[id]` and `[slug]` at one position). A route that must
sit outside the prefix still goes through `app.http.router`. An app with no
`root` loads neither.

---

## Auth

```typescript
import { createLitestoneAuth, auth as authPlugin } from '@frontierjs/auth'

const auth = createLitestoneAuth(db)
const app  = createApp({ auth, db })
app.configure(authPlugin({ auth }))  // mounts /auth/* routes
```

Junction defines the `IAuth` interface and ships no vendor adapter. An app that wants another library implements `IAuth` over it and mounts the library's handler on a raw route.

The transport reads `Authorization: Bearer` or `X-API-Key`, calls `auth.verifySession()` and stamps `ctx.user`; the `authenticate` hook only refuses a call that has no `ctx.user`.

### Credentials that are not a bearer token

`createApp({ credentials: [...] })` is an ordered list of verifiers the
transport asks before the bearer path (`FJS-D475`). Each is shown the request
and answers a session, `null` (*not mine*, ask the next) or `REFUSE` (*mine and
wrong*). A refusal is a 401 at once, never anonymous, and its `WWW-Authenticate`
names the scheme the caller tried: a refused `Authorization: Basic` is answered
`Basic realm="<host>"`, which is what makes git ask for another token
(`FJS-D2223`). `signedRequest({ keyFor })` is the shipped verifier for a
request signed with `@frontierjs/toolbelt/signature`.

```ts
import { createApp, REFUSE, type CredentialVerifier } from '@frontierjs/junction'

const tokens = new Map([['pat-alice', { id: 'alice' }]])

// git sends a personal access token as HTTP Basic
const basicToken: CredentialVerifier = (req) => {
  const m = /^basic (.+)$/i.exec(req.headers.authorization ?? '')
  if (!m) return null
  return tokens.get(atob(m[1]).split(':')[1] ?? '') ?? REFUSE
}
const app = createApp({ credentials: [basicToken] })
app.get('/whoami', (ctx) => ctx.json({ id: ctx.user?.id ?? null }))
await app._startForTest()

const res = await app.http.fetch(new Request('http://git.test/whoami', {
  headers: { authorization: `Basic ${btoa('alice:wrong')}` },
}))
if (res.headers.get('www-authenticate') !== 'Basic realm="git.test"') throw new Error('not a Basic challenge')
await app.stop()
```

A raw route holds `ctx.user` and no client. The schema still decides who may
read and write (Invariant 6): read through the client `app.principalFor(ctx)`
scopes to the caller, claims included and typed as `$.db` is, and ask a write
the route makes outside a table method with `$checkWrite`, which grades
`@@allow` and the gate without writing. A client scoped by hand with
`$setAuth(ctx.user)` lacks the claims the app's `principal` resolver adds.

```ts
app.post('/{owner}/{repo}.git/git-receive-pack', async (ctx) => {
  const { db } = await ctx.app.principalFor(ctx)
  const repo = await db.repository.findFirst({ where: { slug: ctx.route.repo } })
  if (!repo) throw new NotFound()
  if (!(await db.$checkWrite('repository', 'update', repo)).ok) throw new Forbidden()
  // ...the push
})
```

### Sessions from a cookie

Off by default. Turn it on and the transport reads the session token from a
cookie as well — on HTTP requests **and** on the WebSocket upgrade:

```typescript
app.http.setAuthCookie('session')      // or config: { auth: { cookie: 'session' } }
```

Using `@frontierjs/auth` you never write that: `auth(auth, { cookieAuth: true })`
declares it from its own `register()`, so cookie mode is one switch.

Three rules worth knowing:

- **Explicit beats ambient.** `Authorization: Bearer` and `X-API-Key` both win
  over the cookie, so acting as someone else for one call still works from a
  browser holding a session cookie.
- **An empty cookie is not a token** — that is what a logout leaves behind.
- **`secure` names it `__Host-<name>`.** `setAuthCookie('session', { secure: true })`
  writes and reads `__Host-session`, `Secure` with `Path=/`, a clear included, so
  another app under the same parent domain cannot plant a session here
  (`FJS-D1957`). Only that name is read (`FJS-D1978`). `@frontierjs/auth` passes
  `secure` in production; a `Secure` write of the cookie the transport was not
  told is secure, or a `Path` other than `/`, throws.
- **It is off by default for a security reason, not caution.** A bearer token has
  to be attached by script, so a cross-origin page cannot forge one. A cookie is
  attached by the browser automatically, which is what makes CSRF possible at
  all — so an app takes that exposure deliberately, and turning it on installs
  `csrf()` at start (`FJS-D610`). `SameSite=Lax` (which `@frontierjs/auth` sets)
  withholds the cookie from cross-site writes, but a cross-site POST to
  `/auth/login` needs no cookie: it sets one. See `csrf()` below.

**`SessionContext` shape** — what `ctx.user` looks like inside hooks and services:

```typescript
interface SessionContext {
  id:           string                           // always present; the session row is sessionId
  userType:     string                           // the kind, never a role: 'user' | 'bot' | 'peer' | 'service'
  authMethod:   'session' | 'apiKey' | 'oauth'  // how they authenticated
                | 'created' | 'verified'
  email?:       string
  name?:        string
  accountId?:   string                           // multi-tenant account scope
  workspaceId?: string                           // multi-tenant workspace scope
  role?:        string
  scopes?:      string[]

  // Standing — read by sessionGateLevel() to grade a caller on Litestone's
  // 0–7 @@gate scale. `undefined` = the app doesn't model this stage (not an
  // objection); `null` = it does and this user hasn't reached it.
  verifiedAt?:     Date | string | null
  activatedAt?:    Date | string | null
  isAdmin?:        boolean    // → ADMINISTRATOR (5)
  isOwner?:        boolean    // → OWNER (6)
  isSystemAdmin?:  boolean    // → SYSADMIN (7)
}
```

**`IAuth` optional flow methods** — implement these on your auth adapter to support password reset and email verification. The plugin's route handlers call them if present.

```typescript fragment
// Password reset flow
auth.requestPasswordReset?(email)                        // sends reset email
auth.confirmPasswordReset?(token, newPassword)           // consumes token, sets password

// Email verification flow
auth.requestEmailVerification?(userId)                   // sends verification email
auth.verifyEmail?(token)                                 // consumes token: { signedIn: LoginResult } for a registration, else { verified }

// Magic link — the mailbox as a first factor
auth.requestMagicLink?(email)                            // mails a link and a six-digit code
auth.verifyMagicLink?({ token } | { email, code })       // a LoginResult, as login() answers
```

These are optional on `IAuth` — if your provider handles them differently (e.g. the library has its own email flows), implement them in your `IAuth` or leave them unset and handle the routes yourself.

---

## Running as somebody

`ctx.user` propagates, so a service call made inside a request already runs
as that caller and nothing has to be said. Work that outlives the request — a
queued job, a retry, a scheduled sweep — is the case that does not: the store is
gone by the time it runs, and no principal is `STRANGER(0)`, refused by the
model's own `@@gate`.

```typescript
createApp({
  system: { id: 'system', userType: 'service', role: 'system', authMethod: 'created' },
})
```

`system` is the principal an app is when it acts **on its own behalf**. It is
graded by the app's own `getLevel` like any other. Declaring none is a valid
answer and yields `null` — an app whose background work touches nothing gated
needs no system identity, and inventing one would hand every app a privileged
principal it never asked for.

```typescript fragment
app.principal()                  // who is in scope, or null
await app.runAs(userId, async (user) => { … })   // open a scope for them
await app.runAs(null,   async ()     => { … })   // as the app itself
```

`runAs` **re-resolves** the id through `IAuth.sessionFor(userId)` rather than
replaying a stored session. That is the whole reason an id is what travels: a
caller demoted, suspended or stripped of a role between asking and running is
graded at what they hold *now*, where a snapshot is a privilege that outlives its
own revocation. Inside the scope, `auth` propagates as it does anywhere else, so
the body makes ordinary service calls that name nobody.

An id that cannot be resolved — a deleted user, or a provider that implements no
`sessionFor` — **throws by name**. Falling back to no principal reinstates the
refusal this exists to remove; falling back to `system` would silently escalate.
Neither is safe, so there is no fallback.

`IAuth.sessionFor` is optional on the interface and **proves no credential** — it
is reached only from code that has already decided whose behalf it acts on, and
must never be wired to anything a request can name.

`@frontierjs/caravan` is the first caller: it records `app.principal()?.id`
at dispatch and runs the handler inside `app.runAs(actorId, …)`.

### A bot acting for a person

`await app.withDelegate(session, botId)` answers a principal to pass as a call's
`user`, and `app.runAs(personId, { delegate: botId }, fn)` opens a scope for one.

A call made this way goes through only where the person **and** the bot may each
make it (`FJS-D2589`). The bot is a `User` of kind `bot`, read afresh through
`sessionFor`. Every `@@gate`, row and field policy, method `gate:`, `claims:`,
`scope:` and live frame asks both, the bot under the person's id, so
`ownerId == auth().id` means the person's rows for either. The trail files the
bot as actor and the person as subject.

- **`createApp({ principal })` runs once for each**, with `ctx.user` that side
  itself, so a membership is the bot's own. A throw for the bot refuses the call.
- **`ctx.user` is still the person.** `delegateOf(ctx.user)` is
  `{ id, type, standing }`, or null. A check your code makes on `ctx.user.role`
  reads the person alone; put it in the schema, in `gate:`, or ask both.
- **`{ ...user, x }` keeps the bot.** A principal built field by field, through
  JSON or `structuredClone` loses it and is the person again.
- **`asSystem()` skips both**, as it does for a person. Give the method a `gate:`.
- **A job or outbox row carries the bot** and resolves both when it runs. An
  outbox installed before the `delegateId` column refuses a pair until
  `fli db:migrate`. `{ delegate: null }` on a dispatch or on `runAs` states the
  person alone; saying nothing for the same person keeps the bot.
- **A support operator is carried the same way**: `runAs` for the customer they
  are acting as keeps the episode, and a job queued then names the operator when
  it runs, though the episode has ended (`FJS-D2661`). An outbox without the
  `support` column refuses that work until `fli db:migrate`.
- **What cannot carry it refuses**: `refuseDelegated`, a webhook registration,
  `heldClaims()`, `applyClaims()`, and starting or changing an orion flow.

`withDelegate` throws `PRINCIPAL_MISSING` for a bot that does not resolve, and 403
for an account that is not a bot, a session that already has one, or a support
session. No header, body or query makes a pair. Whether this person may ask this
bot is yours to decide before you call it.

## Schema validation

```typescript
import { createSchema, createService, v } from '@frontierjs/junction'

const AddressSchema = createSchema({ city: v.required.string(), zip: v.string() })

const CreateUserSchema = createSchema({
  name:     v.required.string({ minLength: 2, maxLength: 100, trim: true }),
  email:    v.required.email(),
  age:      v.number({ min: 0, max: 150 }),
  role:     v.string({ enum: ['user', 'admin'], default: 'user' }),
  tags:     v.array(v.string(), { minItems: 0, maxItems: 10 }),
  address:  v.object(AddressSchema),
})

// Use as a before hook
app.services.register(createService({
  name:  'users',
  async create(ctx) { return ctx.data },
  hooks: { before: { create: [CreateUserSchema.hook()] } },
}))

// Or call directly
const data = CreateUserSchema.parse({ name: 'Alice', email: 'alice@example.com' })   // throws BadRequest on failure
const { valid, errors } = CreateUserSchema.validate({ name: 'A' })

// Schema combinators
const UpdateSchema  = CreateUserSchema.partial()          // all fields optional
const PublicSchema  = CreateUserSchema.omit('passwordHash')
const LoginSchema   = CreateUserSchema.pick('email', 'password')
```

**Convenience types** (`v.*` and `v.required.*`):

```typescript fragment
v.string()        v.required.string()
v.number()        v.required.number()
v.boolean()       v.required.boolean()
v.email()         v.required.email()
v.url()           v.required.url()
v.uuid()          v.required.uuid()
v.date()          v.required.date()
v.array(items)    v.required.array(items)
v.object(schema)  v.required.object(schema)
v.any()
```

**Array constraints**: `minItems`, `maxItems` — `v.array(v.string(), { minItems: 1, maxItems: 5 })`.

**Passthrough unknown fields**:

```typescript
// Default: unknown fields are stripped (safe for APIs)
const Strict = createSchema({ name: v.required.string() })

// passthrough: true — extra fields flow through unchanged
const Loose = createSchema({ name: v.required.string() }, { passthrough: true })
```

---

## Service caching

Add `cache: true` to any service to automatically cache `find` and `get` responses for 30 seconds — a fixed default, not `cache.defaultTtl`, which is `app.cache`'s. Writes (`create`, `patch`, `remove`) bust the cache for that service automatically.

```typescript
createService({
  name:  'products',
  cache: true,           // 30s TTL, auth-scoped automatically
})

// Custom TTL
createService({
  name:  'config',
  cache: { ttl: '5 minutes' },
})

// Custom key function — full control
createService({
  name:  'reports',
  cache: { keyBy: (ctx) => `report:${ctx.id}:${ctx.query.format}` },
})
```

Cache keys include the authenticated user's ID and any claims the request proved — `GET /orders` for user A never serves user B's cached result, nor one link holder another's. The service name always leads the key, a `keyBy` one included. Public routes share a single cache entry per query.

The cache is asked after the `before` hooks and before the method, so a hook that scopes or refuses a read runs on every call and the key holds the filters it set. A hit skips the method, not those hooks.

The underlying store is the app's, shared across its services. Own a SQLite-backed one before the first cached call for persistence across restarts:

```typescript
import { createSqliteCache } from '@frontierjs/junction/cache'

app.own('serviceCache', createSqliteCache({ path: './cache.db', defaultTtl: '1 minute' }))
```

---

## Database

Junction opens no database (`FJS-D641`). `createApp({ db })` is the one way in: a Litestone client, or any table-shaped client, becomes `app.db`. Opening it, its pragmas and its migrations are the client's business.

```typescript
import { createApp, defaultConfig } from '@frontierjs/junction'
import { createClient } from '@frontierjs/litestone'

const config = { ...defaultConfig, name: 'notes' }
// A .lite file goes in `path: './db/schema.lite'`; `schema` is inline text
const db  = await createClient({ schema: 'model Note { id Int @id\n title String }', db: './app.db' })
const app = createApp({ config, db })
```

---

## Litestone ORM

[Litestone](https://github.com/frontierjs/litestone) is Junction's first-party SQLite ORM. When installed, `createService` replaces manual CRUD — all five methods are generated from the schema, validation is auto-generated from the JSON Schema output, and `File` columns wire up to object storage transparently.

```typescript
import { createService, withLitestoneDb } from '@frontierjs/junction'
import { authenticate } from '@frontierjs/junction/hooks'
import { createClient, generateJsonSchema, GatePlugin, LEVELS } from '@frontierjs/litestone'

const SCHEMA = `
  model Post {
    id        Int  @id
    title     String     @length(1, 200) @trim
    body      String
    authorId  Int
    createdAt DateTime @default(now())
    updatedAt DateTime @default(now()) @updatedAt

    @@gate(0.4.4.6)   // R=public  C/U=USER  D=OWNER
  }
`

// One options object, never positional. `schema` is inline text — a .lite file
// goes in `path`.
const db = await createClient({
  schema: SCHEMA,
  db:     './app.db',
  plugins: [new GatePlugin({ getLevel(user) {
    if (!user) return LEVELS.STRANGER
    return (user as { role: string }).role === 'admin' ? LEVELS.ADMINISTRATOR : LEVELS.USER
  }})],
})

const jsonSchema = generateJsonSchema(db.$schema)

// Wire per-request auth scoping — runs as an around hook before every service call
app.hooks({ around: { all: [withLitestoneDb(db)] } })

// createService generates find/get/create/patch/remove automatically.
// schema: jsonSchema auto-generates create + patch validators from the Litestone schema.
app.services.register(createService({
  name:       'posts',
  model:      'post',      // optional — resolved per call from the service name
                            //   ('posts' → db.post) when omitted
  schema:     jsonSchema,   // optional — enables auto-validation
  softDelete: 'deletedAt',  // optional — soft-delete via a nullable DateTime field
  allowBulk:  false,        // optional — default false, blocks bulk patch/delete
  bulkMax:    1000,         // optional — rows one filtered patch/remove or array create may carry
  paginate:   { default: 20, max: 100 },  // optional — omitted, config.paginate, else this
  cache:      true,         // optional — cache find/get responses, bust on writes
  methods:    ['find','get'],  // optional — narrow what this service answers.
                               //   Omitted = everything. See below.
  hooks: {
    before: {
      create: [authenticate],
      patch:  [authenticate],
      remove: [authenticate],
    },
  },
}))
```

### `methods:` — the surface, declared

A model service answers every CRUD verb through the base **with validation**,
whether or not your file declares one. Writing only `find()` does not make a
service read-only; it makes the writes invisible. An append-only audit trail
built that way accepts a forged `POST`.

Declare the narrower set with one key. Two forms:

```typescript
createService({ name: 'audit',   model: 'AuditEvent', methods: 'readOnly' })
createService({ name: 'tickets', methods: ['find', 'create', 'approve'] })
```

- **Omitted means everything** — existing services are unaffected.
- `'readOnly'` is shorthand for `['find', 'get']`.
- **CRUD and custom methods share the list.** Being defined on the service is
  not being offered; a method the list omits is refused like any verb.
- An unlisted method answers **405**, on every transport *and* to an in-process
  `app.service('audit').create()` — the check is in `callService`, which every
  caller goes through, so a job or a hook cannot do what a request cannot.
- **A method for in-process callers only declares `transports: ['internal']`** —
  `methods: ['find', { method: 'pushed', transports: ['internal'] }]`
  (`FJS-D2237`). Listing it admits `app.service('repositories').call('pushed')`
  from an internal route or a job; HTTP, the socket and an agent's tool call
  (`'mcp'`) answer 405, and `/manifest`, OpenAPI and MCP leave it out. The
  values are `ctx.transport`'s: `http`, `websocket`, `internal`, `mcp`.
- **A method that spans tenants declares `tenant: false`** —
  `methods: ['find', { method: 'run', tenant: false }]` (`FJS-D2320`), for a
  weekly payout over every shop or opening a new account under `tenancy { strategy
  row }`. The call names no tenant, and `$.db` and `$.user` carry no tenant
  claim even when the caller holds one: `$.db.asSystem()` reaches every tenant,
  `$.db` alone reaches none, and `$.db.$setAuth({ ...$.user, shopId }).asSystem()`
  narrows to one. Only a caller holding `<claim>Platform` may call it
  (`FJS-D2320`), since a shop's own admin can stand at any level; the `gate:`
  grades them as well. A resolver answers that claim and names it in `describe()`,
  and an app with none is refused at boot:

  ```typescript
  const operator = Object.assign(
    (ctx, user) => ({ shopIdPlatform: user?.isSystemAdmin === true }),
    { describe: () => ({ kind: 'platform', claims: ['shopIdPlatform'], model: null, subject: null,
                         tenant: null, standing: null, include: [], namedBy: null }) })
  createApp({ db, principal: [operator] })   // beside the resolver that answers the tenant
  ```

  A cron calling it under `app.runAs(null, …)` is the `createApp({ system })`
  principal, which holds the claim only if the resolver answers it for that id.
- **A method that answers in frames declares `stream: true`** —
  `methods: [{ method: 'draft', stream: true }]` on an `async *draft(ctx)`
  (`FJS-D1031`). Each value it yields is a frame, and every frame goes through
  the service's `protect()` hooks and the wire's protected-column drop; the
  after chain runs once, on the last frame, which is the call's answer
  (`FJS-D854`). The socket sends `{ type: 'service_frame', id, frame }` per
  frame, HTTP sends `event: frame` over SSE when the request accepts
  `text/event-stream`, and a wire that cannot stream -- `app.service()`, MCP,
  HTTP without that `Accept` -- answers the last frame alone (`FJS-D853`).
  The client's `invoke()` is both: `for await (const f of svc.invoke('draft'))`
  reads frames, `await` the last. An async generator that is not declared is
  still refused by name.
- A name the service does not have **throws at construction**, so `['find','gett']`
  fails immediately instead of silently blocking `get`.
- `/manifest`, `/metrics` and the OpenAPI spec all filter by the policy, so what
  a service answers and what it advertises cannot drift.

**The list also DECLARES the actions.** With no `methods:`, an action is found by
scanning the definition for a function whose key is not a known option — which
works, is what most services do, and cannot see a name an option already owns.
Declaring it is the way in:

```typescript
import { createService } from '@frontierjs/junction'

createService({
  name:    'reports',
  model:   'Report',
  methods: ['find', 'get', 'cache'],       // 'cache' is an ACTION here
  async cache(ctx) { return { cached: ctx.id } },  // undeclared, this is eaten as config
})
```

`cache`, `schema`, `channel` and the other option names were previously
impossible as action names, silently. In TypeScript a *typed* option still needs
a cast — `cache` is declared `CacheDeclaration` and cannot also be a function —
so the runtime honors the declaration and the type does not know about it.

Because the policy is structural rather than authorization, it is checked ahead
of the hook pipeline — an anonymous caller gets 405, not 401.

**`withLitestoneDb(db)`** attaches the base Litestone client to the call, read as `$.db`, as an around hook. Auth scoping (`$setAuth`) happens inside `getTable()` at call time — after the `authenticate` hook has run — so the right user is always applied to every query.

**`deriveModelName`** converts a service name to a Litestone model name: `'users'` → `'user'`, `'blogPosts'` → `'blogPost'`. Pass `model` explicitly if your naming doesn't follow this pattern.

**`jsonSchemaToJunctionSchema`** is available directly if you need to build a schema manually:

```typescript
import { jsonSchemaToJunctionSchema } from '@frontierjs/junction'

// What litestone's generateJsonSchema(db.$schema) answers
const jsonSchema = { $defs: { Post: { type: 'object', required: ['title'], properties: {
  id: { type: 'integer' }, title: { type: 'string', minLength: 1, maxLength: 200 },
} } } }

const schema = jsonSchemaToJunctionSchema('Post', jsonSchema, 'create')
// Returns a Junction Schema object — pass to createSchema()
```

### One search across models — `searchService()`

A palette that finds an issue, a comment and a project in one ranked list is
one call to litestone's `db.$search` (`FJS-D970`), and `searchService` is its
route. The mount names the models the palette holds; a caller may narrow that
list and never widen it.

```typescript
import { searchService } from '@frontierjs/junction/search'

app.services.register(searchService({ models: ['issue', 'comment', 'project'] }))
```

```
GET /search?q=quasar                    every mounted model, ranked on one scale
GET /search?q=quasar&models=issue       a subset; a model outside the mount is a 400 naming it
GET /search?q=quasar&$limit=8           the limit is spent only on rows the caller may read
```

It is a `find`, so over HTTP it answers the list envelope —
`{ kind: 'list', object: 'search', data: [...hits], errors: [] }` — not a bare
array. A hit is `{ model, id, title, sub, _rank, _snippet }`, unchanged from
`$search`. The grade is the caller's client, so a hit is never a row the caller
may not read. An empty `q` answers an empty `data`, the last word is a prefix, and a query
key other than `q` and `models` is refused by name. Each mounted model declares
`@@fts` and `@@label`; one that does not fails on the first call with
litestone's own refusal. `name:` moves the route from `/search`.

---

## Transactions

Multi-step operations that need atomicity — create a user and a workspace together, or not at all — require a transaction. Litestone exposes `db.$transaction()` for this.

```typescript
import { createService, $ } from '@frontierjs/junction'
import { authenticate } from '@frontierjs/junction/hooks'

app.services.register(createService({
  name: 'accounts',

  async provision(ctx) {
    const db = $.db

    return db.$transaction(async (tx) => {
      const user      = await tx.user.create({ data: ctx.data })
      const workspace = await tx.workspace.create({ data: { ownerId: user.id } })
      return { user, workspace }
    })
  },

  hooks: {
    before: { provision: [authenticate] },
  },
}))
```

**What this bypasses — be explicit:**

- Service hooks on `users` and `workspaces` do not run — no `before`/`after` hooks on the individual writes
- The individual writes are announced by the Data boundary's own tap when the transaction commits, not by a service
- Gates and row policies still apply to every write — `tx` is the caller-scoped client
- Cache is not busted for affected services automatically

**When this is acceptable:**

- The operation is internal and has no real-time subscribers on the individual sub-writes
- The calling service's own hooks handle any necessary side effects (e.g. an `after` hook on `provision` that publishes a single composite event)
- Consistency matters more than the hook pipeline for this operation

```typescript
// Handle side effects in the provision service's own after hook
createService({
  name: 'accounts',
  async provision(ctx) { /* ... db.$transaction(...) ... */ },
  hooks: {
    after: {
      provision: [
        // Publish once after the whole transaction succeeds
        announce((_r, ctx) => app.channel('accounts')),
        // Bust cache for affected services explicitly
        async () => { bustServiceCache('users'); bustServiceCache('workspaces') },
      ]
    }
  }
})
```

When the unit of work is one service call, prefer `transactional: true` on the service: it wraps the whole pipeline, hooks included, in one transaction, and `ctx.afterCommit()` below runs effects only once it commits. `db.$transaction()` is the escape hatch for work that spans services.

### `ctx.afterCommit()` — the effect that must not run early

`after` means after the **method**, not after the call. Hooks run in sequence,
so an `after` hook that sends an email runs, a later `after` hook throws, and
the client is told the call failed with the email already gone — and under
`transactional:` the row is rolled back while the email stays sent.

```typescript
hooks: {
  after: {
    create: [(ctx) => {
      // Queued here, run only if the whole call succeeds — and, under
      // `transactional:`, only after the transaction commits.
      ctx.afterCommit(() => app.conduit.send('order.placed', { to, order: ctx.result }))
    }]
  }
}
```

Queue from any phase; callbacks run once, in order, after the announcement.
Three things to know:

- **A throw does not fail the call.** The write is committed and the broadcast
  is out — a 500 would tell the client a write failed that did not. It is logged
  and emitted as `junction.aftercommit.error`, and the remaining callbacks run.
- **Not durability.** A crash between the commit and the callback loses the
  effect; nothing is recorded anywhere that it was owed. `ctx.enqueue()` below
  is the verb that survives that.
- **A failed call runs nothing**, even where the write itself committed (no
  `transactional:`). The effect follows the call's verdict, which is the same
  condition the real-time announcement uses.

### `ctx.enqueue()` — the effect that must not be lost

`afterCommit` buys ordering. It buys nothing against a **crash**: the process
dies between the commit and the callback, and the email is simply never sent —
with no row anywhere saying it was owed.

`ctx.enqueue(job, payload)` writes an intent into your own database **inside the
call's own transaction**, so it commits with the write or rolls back with it. A
relay hands it to `app.jobs` afterwards and marks it delivered.

```bash
fli outbox:install     # imports the OutboxMessage model into db/schema.lite
```

```typescript
import { caravan } from '@frontierjs/caravan'
import { outbox }  from '@frontierjs/junction/outbox'

app.configure(caravan())   // the relay needs a queue
app.configure(outbox())

createService({
  name:          'orders',
  transactional: ['pay'],

  async pay(ctx) {
    const order = await $.db.order.transition(ctx.id, 'pay')
    await ctx.enqueue('payment-announce', { orderId: order.id })
    return order
  },
})
```

**Two verbs and not one verb with a flag**, because a closure cannot be written
to a table. Anything that must outlive the process has to be addressed by name,
so the API says so rather than letting the first crash say it.

- **The row lives in your app's database and can live nowhere else.** Litestone
  opens one connection per declared `database` block and holds a single
  transaction manager, over `main`'s — a row written to a second database
  survives the rollback that was supposed to take it. That is also why the job
  queue stays its own file.
- **It refuses rather than degrades**: outside a transaction, on a schema with
  no `OutboxMessage`, or with no relay configured. A row nothing delivers is
  worse than an error. The transaction test asks the client
  (`db.$inTransaction`), not the `transactional:` declaration, because a hook
  can run against a method that declaration does not name.
- **A job or receiver has no call, so it writes with `app.outbox.enqueueOn(tx,
  job, payload, { tenant })`** inside `app.withDb(db => db.$transaction(tx => …))`.
  `tx` must be the transaction's client; the actor is `null`. Nothing there
  knows when the commit lands, so kick `app.outbox.deliver({ db, tenant })`
  after it for latency — the timer finds the row regardless.
- **Delivery is at-least-once and no version of it is not.** The queue is a
  separate SQLite file, so the insert there and the delivery mark here cannot be
  one transaction. The relay dispatches under the outbox row's own id and
  Caravan treats a taken job id as work already queued, so a crash in between
  replays into a no-op — but **write your handlers to be idempotent anyway**,
  which is the queue's own retry contract regardless.
- **The timer is recovery, not latency.** A committed call kicks the relay
  immediately; `intervalMs` (default 5s) is how long a row left behind by a
  crash waits.

`GET /metrics` answers `outbox: { pending, delivered, failed, lastPassAt }` —
`pending` is a count and therefore a query, so it is refreshed once per relay
pass rather than once per scrape.

| option | default | |
| --- | --- | --- |
| `intervalMs` | `5000` | how often the recovery sweep runs |
| `batch` | `50` | rows per pass |
| `claimTimeoutMs` | `30000` | when a claim from a dead relay is retaken |
| `retentionMs` | 7 days | how long a delivered row is kept; `0` keeps forever |

### `commitments()` — the clock under `@@commitment`

A schema says what the SYSTEM owes a row and when —
`@@commitment(abandon, on: createdAt + 14d)` beside
`abandon: pending -> cancelled @system` — and Litestone answers which rows are
due (`db.order.due()`). Nothing in Litestone moves a row; this plugin does.

```typescript
import { caravan }     from '@frontierjs/caravan'
import { commitments } from '@frontierjs/junction/commitments'

app.configure(caravan())   // the sweep is a Caravan cron
app.configure(commitments())
```

**One sweep over every declaration, not a job per declaration** (`FJS-D358`).
A cron (`commitment-sweep`, every minute) asks `due()` of each declaring model
for rows due within the lookahead and dispatches a `commitment-fire` per row
with a delay to its time, so the cadence is not the precision. Under
`tenancy { strategy database }` it walks every tenant cold, as the outbox relay
does.

- **The fire asks again before it moves.** A row that moved, was held by
  `while:`, or had its anchor edited since the sweep is no longer due, and the
  fire does nothing — counted as `lapsed`. Once-ness is the transition's own:
  the from-state is in the UPDATE's WHERE.
- **It moves the row `due()` names as the target.** That is the declaring row,
  or the one a to-one relation reaches: `@@commitment(subscription.lapse, …)` on
  an `Invoice` moves the invoice's subscription (`FJS-D362`). The target's
  from-state is part of what `due()` asks, so with two unpaid invoices the older
  one lapses the subscription and the later one's fire is `lapsed`, not failed.
- **The move is made as the app, not through `asSystem()`.** `asSystem()`
  lifts every move's `@gate` and `@system` marker (`FJS-D502`), so the fire uses the
  client a job gets — scoped to `createApp({ system })` — with
  `{ system: true }`, which unlocks an `@system` move and nothing else. A gate
  the app's principal does not clear FAILS the fire, loudly, and the queue
  retries it.
- **Never through a service method of the same name.** `example`'s
  `subscriptions.cancel` sets `cancelAtPeriodEnd`; its `cancel` transition
  cancels now. The move announces through the Litestone tap under the
  transition's name either way.
- **What a move owes beyond itself is a hook, run in the move's transaction**
  (`FJS-D368`). Any `*.commitments.ts` under `createApp({ root })` default-exports
  `{ 'SubscriptionPeriod.close': defineCommitment({ after: renewPeriod }) }`
  — keyed `<Model>.<commitment>` (`FJS-D1141`); the `hooks` option takes the same
  map for a caller with no app tree, and a key claimed twice, by two files or by a
  file and the option, is refused naming both. The hook runs inside one `$transaction` on the
  fire's client, so a closed period and the invoice and next period it owes
  commit together or not at all; a throw rolls both back and fails the fire.
  **The tiers are the service pipeline's, in its order** (`FJS-D1022`):
  `around` enter → `before` → the move → `after` → `around` exit, with
  `around(ctx, next)` failing the fire if it never calls `next()`. A `@seals`
  move's owed writes — the number, a refresh of the draft — go in `before`,
  where `record` is the row at its from-state: after the seal they are refused,
  and a look-up of the draft finds none (`FJS-2163`). A write the move's own
  from-state would contend with — the next period, under an open-period guard
  — goes in `after`. The plugin still makes the move, so a hook cannot lose the
  from-state lock.
  `afterCommit(fn)` carries what a rollback could not take back — a dispatch to
  a queue in another file. **`enqueue(job, payload)` is the durable one**: an
  outbox row on the move's transaction, for an effect whose loss the move would
  lie about — a reminder's email, where `reminded` is set and a moved row is
  never due again (`FJS-D370`). It refuses by name with no `outbox()`
  installed. Only the fire runs a hook, and a key naming no declared
  commitment, or a value that is not a spec, is refused at start.
- **`fireCommitment(client, payload, { hooks, outbox, tenant })` is the fire
  itself**, exported for a drive with no app: the same re-derivation, move and
  hook on a client the caller scopes. `outbox` is `app.outbox`, which
  `enqueue` needs.
- **A schema declaring `@@commitment` with no `commitments()` configured is
  refused by a process that keeps time** — `start()`, or any boot of an app
  carrying caravan — because every declared move would stay owed forever. Asked
  of `app.db`, or of the registry's parsed schema under `createApp({ tenants })`,
  which opens no tenant. An app booted in-process with no queue
  (`_startForTest()`, `_startOnce()`) is not refused: nothing in it runs on its
  own clock, and its caller is the clock (`FJS-D938`).
- **`fireDue(app, { hooks, timeZone })` fires every row due by the client's clock
  now, in this process, with no queue** — the sweep and the fire run back to
  back, each fire the plugin's own: as `createApp({ system })` in the row's
  tenant, re-derived before it moves, `hooks` in the move's transaction. A test
  sets the clock (`env.clock.set(at)`) and calls it; one that fails throws, where
  the queue would have retried. Answers `{ due, fired, lapsed }`. Nothing fires
  early: there is no lookahead.

`GET /metrics` answers `commitments: { due, fired, lapsed, failed, lastSweepAt }`.
`app.commitments.sweep()` runs one sweep now.

| option | default | |
| --- | --- | --- |
| `cron` | `'* * * * *'` | when the sweep runs |
| `lookaheadMs` | 5 min | how far ahead a sweep dispatches; must exceed the sweep's interval |
| `queue` | caravan's default | the queue both jobs run on |
| `timeZone` | `'UTC'` | whose calendar a day-kind `on:` is read in — a zone, or `(tenant) => zone`, which may be async since a sweep reaches a tenant cold. The fire's delay is to the day's start THERE |
| `hooks` | none | what a move owes beyond itself, beside any `*.commitments.ts` under the app root, keyed `<Model>.<commitment>` — **Hook tier**: runs in the move's transaction and a throw halts it. Handed `{ db, record, model, commitment, dueAt, timeZone, now, afterCommit, enqueue }` |

---

## File uploads

Junction handles multipart file uploads transparently. The bridge merges uploaded files into `ctx.data` as native `File` objects before the service method runs — no special handling required in service code.

**Receiving a file upload** — clients `POST` or `PATCH` with `multipart/form-data`:

```bash
curl -X PATCH https://api.example.com/users/1 \
  -H "Authorization: Bearer $TOKEN" \
  -F "name=Alice" \
  -F "avatar=@photo.jpg"
```

`ctx.data` arrives as `{ name: 'Alice', avatar: File }` — all standard text fields and file fields merged together. When using Litestone with a `File` / `File?` column, the `FileStorage` plugin detects the `File` instance, uploads to R2/S3, and stores a JSON ref in SQLite. The service never knows storage happened.

**Accessing files in custom routes** — use `ctx.files` (already parsed, no manual `formData()` call):

```typescript
app.patch('/users/{id}/avatar', async ctx => {
  const upload = ctx.files.find(f => f.name === 'avatar')
  if (!upload) throw new BadRequest('avatar file required')

  const file = new File([upload.data], upload.filename, { type: upload.type })
  // pass file to your storage layer
})
```

**Streaming an upload larger than memory** — every route's body is parsed and buffered before its handler runs, under `http.maxBodySize`. A route that states `{ body: 'stream' }` skips the parse: `ctx.body` is the unread `ReadableStream` (or `null`), `ctx.files` is empty, and `ctx.$raw.$req` reads that same stream (`FJS-D1159`):

```typescript
app.put('/uploads', async ctx => {
  const id = crypto.randomUUID()
  await Bun.write(`/data/uploads/${id}`, new Response(ctx.body as ReadableStream))
  return ctx.json({ id }, 201)
}, { body: 'stream', maxBodySize: 2 * 1024 ** 3 })
```

Every route, parsed or streamed, is bounded by `maxBodySize` — its own when the third argument states one, otherwise `http.maxBodySize` (`FJS-D2258`). On a stream route a declared length past it is a 413 before the handler runs, and a chunked body is counted as the handler reads: the read that passes it cancels the sender and errors with a 413 `BodyTooLargeError`, and the app logs `request body cut at its bound` naming the route, which matters when the handler has already answered. Bun's `maxRequestBodySize` is sized to the largest bound any route states, so it never cuts first. A credential verifier that reads the body sees none on a stream route. The third argument also takes `middleware: MiddlewareFn[]`.

**Expanding file refs in responses** — Litestone stores file references as JSON. Use an after hook to expand them to URLs before the response goes out:

```typescript
import { fileUrl } from '@frontierjs/litestone/storage'

app.services.register(createService({
  name: 'users',
  hooks: {
    after: {
      all: [async (ctx) => {
        // ctx.result is the envelope: `kind` says whether `data` is a list or one row
        const r    = ctx.result as { kind: 'list' | 'single'; data: unknown }
        const rows = r.kind === 'list' ? r.data : [r.data]
        for (const row of rows as Record<string, unknown>[]) {
          if (row.avatar) row.avatar = fileUrl(row.avatar as string) ?? row.avatar
        }
      }],
    },
  },
}))
```

**Presigned uploads — not supported yet.** This section used to show a
`/avatar/presign` route built on `storage.sign(key)`. That code cannot work:
litestone's `useStorage().sign(value)` signs an **existing stored reference**
(it runs the value through `parseRef()` and throws `invalid file reference` on
a bare key), and the URL it returns is a **GET** — `provider.sign()` calls
`presignUrl('GET', …)`. Nothing in litestone signs a PUT, so there is no upload
URL to hand a browser.

Presigned uploads need a `signUpload(key, { expiresIn, contentType })` on the
storage provider — litestone's `presignUrl(method, …)` already takes a method,
so the primitive is there, but the API is not. Until then, upload multipart
through the API (the pattern above) and let the FileStorage plugin do the
put.

---

## Testing

```typescript
import { expect } from 'bun:test'
import { createService, createTestApp, testCtx, request, callService } from '@frontierjs/junction'

// In an app this is `import notes from './services/notes.service.ts'`
const notes = createService({ name: 'notes', async create(ctx) { return { id: 1, ...ctx.data } } })

const app = await createTestApp({
  services: [notes],
  users:    [{ id: 'u1', role: 'admin' }],
})

// Direct service call — no HTTP at all
const ctx = testCtx('notes', 'create', { title: 'Hello' }, { user: { id: 'u1' } })
await callService(app.services.get('notes')!, ctx)
expect(ctx.result.data.title).toBe('Hello')

// HTTP-style assertion — no real port
// Supports: .get() .post() .patch() .put() .delete() .options()
const res = await request(app)
  .post('/notes')
  .auth(app.tokenFor('u1'))
  .send({ title: 'Hello', body: 'World' })
expect(res.status).toBe(201)   // create returns 201 by default
```

**A signed payload is sent as bytes.** `.send(value)` encodes JSON, a string included; a `Buffer`, typed array or `ArrayBuffer` goes out untouched, so a webhook test signs and posts the same bytes: `.set('stripe-signature', sig).send(Buffer.from(payload))`. The content-type is `application/json` unless `.set()` names another.

**Lifecycle:** `createTestApp` returns a fully wired app without binding a port. The first `request()` call lazily runs `_startForTest()` — which fires all queued plugin `register()` calls, registers service routes, and compiles hook pipelines. This means you can call `app.configure(middleware)` freely between `createTestApp()` and the first request and the middleware will wrap the routes correctly.

```typescript
import { expect } from 'bun:test'
import { createService, createTestApp, request, cors, csrf } from '@frontierjs/junction'

const app = await createTestApp({ services: [createService({ name: 'notes', async find() { return [] } })] })
app.configure(cors({ origins: ['https://myapp.com'] }))  // queued
app.configure(csrf({ origins: ['https://myapp.com'] }))  // queued
// First request call triggers _startForTest() → plugins run → routes registered
const res = await request(app).options('/notes')
expect(res.status).toBe(204)
```

**Booting your own app for an HTTP test:** `await app._startForTest()` then `app.http.fetch(new Request(...))` answers every route, with no port. Export a `buildApp()` factory from `app.ts` and call it in each test file — a module-level `export const app` is cached by bun, so the second file in one `bun test` run gets the app the first stopped, and the start is refused (`FJS-D479`).

`createTestApp` creates no database: `app.db` is `undefined` unless the test passes a client in. For a test that needs a real database, real factories and a principal bound into
every call, `@frontierjs/testing` composes this with Litestone's `createTestEnv`
— it sits above this package, so it can mount an app where Litestone cannot.

---

## OpenAPI

```typescript
import { createSchema, v } from '@frontierjs/junction'
import { openapi } from '@frontierjs/junction/openapi'

const CreateNoteSchema = createSchema({ title: v.required.string() })

app.configure(openapi({
  title:   'My API',
  version: '1.0.0',
  ui:      '/docs',
  schemas: { notes: { create: { body: CreateNoteSchema } } },
}))
// GET /openapi.json  — machine-readable spec
// GET /docs          — Scalar API reference (pinned CDN script, no extra deps)
```

The generator respects `config.apiPrefix` — if your routes live at `/api/v2`, the spec paths will too. The default endpoint also moves: `/api/v2/openapi.json`.

Schema registration improves the generated docs. Both raw `Schema` objects and compiled `CompiledSchema` objects work — compiled schemas expose their field definitions automatically:

```typescript
import { createSchema, v } from '@frontierjs/junction'
import { openapi } from '@frontierjs/junction/openapi'

const CreateNoteSchema = createSchema({
  title: v.required.string({ minLength: 1, maxLength: 200 }),
  body:  v.string(),
  tags:  v.array(v.string(), { maxItems: 10 }),
})

app.configure(openapi({
  title:   'Notes API',
  version: '1.0.0',
  schemas: {
    notes: {
      create: { body: CreateNoteSchema },   // compiled schema — fields introspected automatically
      find:   { response: CreateNoteSchema },
    },
  },
}))
```

Action schemas are also supported:

```typescript
import { createSchema, v } from '@frontierjs/junction'
import { openapi } from '@frontierjs/junction/openapi'

const RebootOptionsSchema = createSchema({ force: v.boolean() })
const JobSchema           = createSchema({ jobId: v.required.string() })

app.configure(openapi({ title: 'Servers API', version: '1.0.0', schemas: {
  servers: {
    reboot: { body: RebootOptionsSchema, response: JobSchema },
  },
} }))
```

---

## Webhooks

At-least-once webhook delivery built on the existing event bus. Every service mutation that fires `orders:created` etc. automatically fans out to registered HTTP endpoints with signed payloads and exponential-backoff retries.

```typescript
import { Database } from 'bun:sqlite'
import { webhooks, createSqliteWebhookStore } from '@frontierjs/junction/webhooks'

app.configure(webhooks({
  events: ['orders:created', 'orders:patched', 'users:created'],
  // or catch everything:
  // events: ['*'],
  store: createSqliteWebhookStore(new Database('webhooks.db')),
}))
```

`store` is required — there is no default drawn from `app.db`.

The plugin listens for declared events, writes a `webhook_deliveries` row, fires the HTTP request immediately, and schedules retries on failure: 1m → 5m → 30m → 2h → 8h → 24h. After 7 attempts the delivery is marked `dead` and stays in the table permanently.

Every retry first asks again whether the subscriber may read the row. One who may not is sent nothing and the delivery is `cancelled`; otherwise the stored payload goes out unchanged. A check that could not be made, such as a database that would not open, counts as a failed attempt.

**Registering a subscriber:**

```typescript fragment
const hook = await app.webhooks.register(
  'https://partner.com/hooks/orders',
  ['orders:created', 'orders:patched']
)
// hook.secret — show once; the receiver stores this to verify signatures
```

Every delivery is signed with `@frontierjs/toolbelt/signature` under the `X-Webhook` prefix — `X-Webhook-Signature`, `X-Webhook-Timestamp`, `X-Webhook-Nonce` — over eight lines: the method, path, query, service method, timestamp, nonce, a hash of the body and the audience, where a delivery leaves the service method and the audience empty. The body is `{ id, event, timestamp, data }`; `id` is the delivery, stable across retries, and it is inside the signature where the `X-Webhook-Id` header is not — deduplicate on the body's. A receiver outside FrontierJS verifies with `verifyRequest({ prefix: 'X-Webhook', … })`.

**Receiving — a subscription** (`FJS-D1087`). The same scheme read the other way: a *subscriber* is the far side of a registration this app made, a *subscription* is this app's side of a registration a far app holds. The row carries the secrets the far app signs under, the route is `POST {apiPrefix}/webhooks/subscriptions/{id}`, and one `receive` says what to do:

```typescript
import { Database } from 'bun:sqlite'
import { webhooks, createSqliteWebhookStore } from '@frontierjs/junction/webhooks'

const events = ['orders:created']
const store  = createSqliteWebhookStore(new Database(':memory:'))

app.configure(webhooks({
  events, store,
  receive: async (ev, { subscription }) => {
    // ev: { id, event, timestamp, payload } — verified. No principal: run as
    // whom the app decides; the route never mints one.
    await app.runAs(null, () => app.service('orders').call('record', null, ev.payload))
    return 'applied'          // or 'ignored' — both make a redelivery a duplicate
                              // or 'parked' — the subject is not here yet: answers 503, so the sender's retry runs this again
  },
}))

const sub = await app.webhooks.subscribe({ to: 'shop' })
// sub.path is the route under apiPrefix, sub.secrets[0] the key minted for it —
// hand both to the far app: register(`${origin}${sub.path}`, events, sub.secrets[0])
```

The order is verify → receipt → `receive` → mark applied, and **dedupe means applied, not seen**: a `receive` that throws answers 500 and leaves the receipt unapplied, so the sender's retry gets a clean run — applying twice must be safe, which the subject's own unique key is for. A forgery, a stale clock, a replayed nonce and an unknown id are one 401, `not verified`, with the reason in the log and never the body. `secrets` is a list so a rotation is two valid keys for a while; `subscribe({ to, secrets })` states them, absent means one is minted. With no `receive` the route is not mounted.

Under `createApp({ tenants })` an event is graded against the tenant it was emitted for, so one emitted with no tenant in scope, `app:ready` and `app:shutdown` included, is delivered to nobody and says so once. A delivery a dead process left `pending` is sent again by the retry timer once no attempt can still be running; a store of your own does that by honoring `pendingRetries`'s third argument.

**Other API:**

```typescript
import { Database } from 'bun:sqlite'
import { webhooks, createSqliteWebhookStore } from '@frontierjs/junction/webhooks'

app.configure(webhooks({ events: ['orders:created'], store: createSqliteWebhookStore(new Database(':memory:')) }))
const payload = { id: 1, total: 4200 }
const deliveryId = 'd-1', hookId = 'h-1'
const { id: subId } = await app.webhooks.subscribe({ to: 'shop' })

await app.webhooks.deliver('orders:created', payload)  // manual fan-out
await app.webhooks.retry(deliveryId)                   // retry a dead delivery; cancelled if access was lost
await app.webhooks.setActive(hookId, true)             // turn one back on after repeated failures
const list = await app.webhooks.list()                  // all registrations, every tenant's
const log  = await app.webhooks.deliveries(hookId)     // delivery history
const subs = await app.webhooks.subscriptions()         // what this app receives from
await app.webhooks.unsubscribe(subId)
```

**HTTP management routes** (auto-registered; a caller needs gate level `manage`, default 5 — 401 for a stranger, 403 below it, or for an API key issued with scopes):

| Route | Description |
|---|---|
| `GET {apiPrefix}/webhooks` | list registrations |
| `POST {apiPrefix}/webhooks` | register `{ url, events }` |
| `GET {apiPrefix}/webhooks/{id}` | one registration |
| `PATCH {apiPrefix}/webhooks/{id}` | turn it off or on, `{ active }`; on again, earlier failures stop counting |
| `DELETE {apiPrefix}/webhooks/{id}` | unregister |
| `POST {apiPrefix}/webhooks/{id}/test` | fire a test ping |
| `GET {apiPrefix}/webhook-deliveries` | delivery history |
| `GET {apiPrefix}/webhook-deliveries/{id}` | one delivery |
| `POST {apiPrefix}/webhook-deliveries/{id}/retry` | manually retry |

**In an app with tenancy, a registration belongs to the tenant it was made in** (`FJS-D2663`). It receives only that tenant's events, and these routes manage only the caller's tenant: another tenant's id answers 404, and a request naming no tenant is refused. Under `strategy row` a caller holding `<claim>Platform` who names no tenant manages every one. Under `createApp({ tenants })` the full list is `app.webhooks.list()`, in server code.

A registration made in no tenant receives from all of them, each event graded as its subscriber, so its subscriber id must name the same person in every tenant. One stored before tenants were recorded counts as made in none: remove it and register it again inside its tenant.

**REPL commands:**

```
webhooks                                  list registrations
webhooks add https://x.com/h event [...]  register
webhooks remove <id>                      unregister
webhooks deliveries [webhook-id]          delivery log
webhooks retry <delivery-id>              force-retry dead/failed
webhooks test <webhook-id>                fire a test ping
```

**Custom store** — `createSqliteWebhookStore` takes a raw `bun:sqlite` `Database`; implement `IWebhookStore` for Postgres, Redis, etc. A store must keep the `tenant` of a registration and of a delivery; one that drops it is refused at registration:

```typescript
import { Database } from 'bun:sqlite'
import { webhooks, createSqliteWebhookStore, type IWebhookStore } from '@frontierjs/junction/webhooks'

const myPostgresStore: IWebhookStore = createSqliteWebhookStore(new Database(':memory:'))   // stands in for yours

app.configure(webhooks({ events: ['*'], store: myPostgresStore }))
```

---

## Scheduler

```typescript
app.scheduler.every('5 minutes', async () => { /* cleanup */ })
app.scheduler.cron('0 2 * * *',  async () => { /* backup */ })
app.scheduler.once('30 seconds', async () => { /* warmup */ })
```

**A registered job is held until `app.scheduler.arm()`.** A serving `app.start()`
arms it in its `work` phase, so a job ticks only in a process that serves; a
one-shot process, a read-only copy and a test never tick unless they call
`app.scheduler.arm()` themselves.

---

## Browser client

`@frontierjs/junction/client` is a zero-dependency browser client for connecting Sierra/Mesa frontends (or any browser app) to a Junction API. Import as ESM or bundle with Vite.

```typescript
import { createJunctionClient, localTokenStore } from '@frontierjs/junction/client'

const client = createJunctionClient({
  url: 'http://localhost:3000',
  // Where the token lives between page loads. Omit and it lives only as long
  // as this object does.
  tokenStorage: localTokenStore('my_app_token'),
})
await client.auth.signUp({ email: 'alice@example.com', password: 'correct horse battery', name: 'Alice' })

// Sign in — stores the token and opens the socket
const { token } = await client.auth.signIn('alice@example.com', 'correct horse battery')

// Or set a token directly — this also opens (or cycles) the socket
client.setToken(token)

// Open the socket without a token, as an anonymous caller
client.connect()

// What the upgrade asks for — a room joined in channels.on('connection').
// Kept across a reconnect; a change cycles the open socket.
client.setSocketQuery({ room: 'tavern' })
```

**`client.auth`** is the whole auth surface, and it speaks the server's own
split: the routes that ESTABLISH a session, and the services for what the
caller does to their own credentials afterwards.

```typescript fragment
await client.auth.signUp({ email, password, name })
await client.auth.signOut()          // tells the server, THEN clears here
const me       = await client.auth.me()
const sessions = await client.auth.sessions()          // where else am I signed in
await client.auth.revokeOtherSessions()
const { key }  = await client.auth.createApiKey({ name: 'ci' })  // the key exists once
await client.auth.reauthenticate(password, code)      // sudo mode: an hour of the changes below
await client.auth.changePassword(next)                  // 403 reauthentication_required past it
await client.auth.requestPasswordReset(email)
await client.auth.requestMagicLink(email)
await client.auth.signInWithMagicLink({ token })       // or { email, code } — answers what signIn does
```

A Sierra app gets a reactive `session` object and a `ready` promise over the
top of this — see `@frontierjs/sierra/resource`.

### Typed from the schema

The row types Litestone generates reach the browser through **one registry**, so
a service name types itself and no call site restates anything:

```bash
litestone types --schema db/schema.lite --audience client \
                --augment junction --out web/src/lib/db.d.ts
```

That file carries the rows AND the augmentation that registers them:

```typescript
declare module '@frontierjs/junction/client' {
  interface ServiceTypes extends GeneratedServiceTypes {}
}
```

```typescript
// the server side of this example
app.services.register(createService({ name: 'posts', async find() { return [{ id: 1, title: 'Hello' }] } }))

const rows = await client.service('posts').findData()
rows[0].title      // string
rows[0].slug       // error — not a column on Post
```

`--audience client` is the audience that belongs in a browser: `@guarded` and
`@secret` columns are stripped from the row, which is what every response does
too. A scaffolded app has this as `bun run db:types`, generating the system
audience for the API beside it.

An app that generates nothing is unaffected — the registry is empty, so
`keyof ServiceTypes` is `never`, and `service('posts')` answers the open
`Record<string, unknown>` it always did. `service<Post>('posts')` still works,
declared or not.

A custom method's declared `output: 'SearchResult'` reaches `invoke()` and
`call()` the same way, through a second registry the app fills — which service
answers which method is in its `methods:` arrays, and the generator reads only
the seed:

```typescript
declare module '@frontierjs/junction/client' {
  interface ServiceMethods { posts: { search: SearchResult } }
}

// the server side of this example
app.services.register(createService({
  name:    'posts',
  methods: ['search'],
  async search() { return { total: 1, hits: [{ id: 1 }] } },
}))

const q = 'hello'
const found = await client.service('posts').invoke('search', null, { q })
found.total        // number — a method not listed still answers `unknown`
```

**Service proxy** — CRUD methods prefer WebSocket when connected, fall back to HTTP automatically. File uploads always use HTTP (multipart/form-data):

```typescript
// the server side of this example
import { createApp, createService } from '@frontierjs/junction'
import { createClient }             from '@frontierjs/litestone'

const db = await createClient({ db: ':memory:', schema: `
  model User    { id Int @id  name String  email String }
  model Comment {
    id     Int    @id
    body   String
    postId Int
    post   Post   @relation(fields: [postId], references: [id], onDelete: Cascade)
  }
  model Post {
    id        Int       @id
    title     String
    body      String?
    status    String    @default("draft")
    cover     File?
    authorId  Int?
    author    User?     @relation(fields: [authorId], references: [id], onDelete: SetNull)
    comments  Comment[]
    deletedAt DateTime?
    @@softDelete
  }
` })
const app = createApp({ db })
app.services.register(createService({ name: 'posts', allowBulk: true }))
await db.asSystem().post.create({ data: { id: 1, title: 'Hello' } })

const posts = client.service('posts')

// TypeScript — typed generic (optional, JS users omit)
const typed = client.service<Post>('posts')

// find(query?, params?) → ListResult<T> — the list envelope, same as HTTP
const res  = await posts.find({ status: 'published' }, { limit: 20 })
res.data     // the rows
res.total    // total matching, or null where no count ran ($after, $total: false) — read res.hasMore there
const rows = await posts.findData({ status: 'published' })  // rows only
// A find that answers anything but a list throws ResultShapeError, at the server
// and in the browser. find means a list; a service answering one thing gives it
// a name and calls it as a custom method, which is handed back whole.

// populate — load relations with the rows. The component declares its own
// shape instead of a hook over-fetching server-side to cover every caller.
const withAuthor = await posts.find({}, { populate: 'author' })
const both       = await posts.find({}, { populate: ['author', 'comments'] })
const justTheName = await posts.find({}, { populate: 'author:name+email' })

// count — a to-many relation's size on each row, as row._count, graded by the
// related model's read policy. A where counts only the related rows it matches,
// so "surveys this month per area" is one request rather than one per area.
// Over the wire: ?$count=comments, or ?$count={"comments":{"where":{…}}}.
const counted = await posts.find({}, { count: 'comments' })
const recent  = await posts.find({}, { count: { comments: { where: { body: { contains: 'thanks' } } } } })

// get(id) or get(query) → T  (query form uses $first routing)
const post    = await posts.get(1)
const first   = await posts.get({ status: 'draft' })   // findFirst
const full    = await posts.get(1, { populate: 'author' })

// create(data) → T
const newPost = await posts.create({ title: 'Hello', body: 'World' })

// patch(id, data) → T  /  patch(query, data) → ListResult<T>
await posts.patch(1, { title: 'Updated' })
await posts.patch({ status: 'draft' }, { status: 'published' })  // bulk → { data, errors }

// remove(id) → T  /  remove(query) → ListResult<T>, the removed rows
await posts.remove(1)
await posts.remove({ status: 'archived' })   // bulk → { data, errors }

// restore(id) or restore(query) — soft-delete reversal
await posts.restore(1)

// upsert — data.id != null → patch, else → create
await posts.upsert({ id: 1, title: 'Updated' })
await posts.upsert({ title: 'New' })

// File upload — detected automatically, sent as multipart/form-data
const file = new File(['…'], 'cover.png', { type: 'image/png' })   // input.files[0], in a page
await posts.create({ title: 'With image', cover: file })
```

**Real-time events** — the server broadcasts mutations over WebSocket:

```typescript
const posts = client.service('posts')
const updateRow = (post) => console.log('row', post), removeRow = updateRow

posts.on('created', (post) => console.log('new post', post))
posts.on('patched', (post) => updateRow(post))
posts.on('removed', (post) => removeRow(post))

// A custom method announces under its own name — no past tense is invented.
posts.on('publish', (post) => updateRow(post))
```

Reads never announce. A method that only reads says so with `ctx.dispatch =
false`, which suppresses the broadcast to browsers and the in-process bus alike.
A write whose answer is a report around a row sets `ctx.dispatch = row` instead:
the announcement carries the row, and the caller still gets the report.

**`resource()`** — convenience wrapper that combines a service proxy, a reactive `Tether`, and a `load()` function. The tether stays in sync with real-time events automatically:

```typescript
// the server side of this example
app.services.register(createService({
  name: 'posts',
  async find()      { return [{ id: 1, title: 'Hello', status: 'active' }] },
  async create(ctx) { return { id: 2, ...ctx.data } },
}))
const render = (posts) => console.log(posts.length, 'posts')

const { service, tether, load } = client.resource('posts')

// Initial fetch from server — load(query?, params?)
await load({ status: 'active' })

// Subscribe to changes — emits immediately with current value
tether.subscribe(posts => render(posts))

// Mutations update the tether via WS events
await service.create({ title: 'New post' })  // tether auto-updates on 'created' event
```

Every option is named — `createResource`'s shape, with no positional argument
(`FJS-D1316`): `client.resource('posts', { idField, model, match, until })`.
`idField` defaults to `'id'`; `null` holds a projection that has no key.

**`Tether<T>`** is framework-agnostic. Works with Svelte, Mesa, or plain JS:

```typescript fragment
// Svelte
const posts = writable([])
tether.subscribe(v => posts.set(v))

// Mesa, in a Sierra app — the resource's tethered() is the one door
const posts = postsResource.tethered({ state: 'local' })

// Plain JS
tether.subscribe(list => document.querySelector('#count').textContent = list.length)

// Direct manipulation
tether.upsert({ id: 1, title: 'Updated' })   // upsert by id
tether.remove(1)                              // remove by id
tether.set([])                                // replace all
```

**URL normalization** — pass `http://`, `https://`, `ws://`, or `wss://` — the client normalizes to `http(s)://` for requests and converts back to `ws(s)://` for the WebSocket connection:

```typescript
createJunctionClient({ url: 'ws://localhost:3000' })   // works fine
createJunctionClient({ url: 'wss://api.example.com' }) // works fine
```

**`relay`**: a client whose connection is somebody else's. Some contexts cannot keep a socket. An extension page is one, because MV3 keeps the connection in the service worker. Such a page still needs the whole client, since `resource()`'s tether is what a Resource is built on. A relayed client hands each call to `relay` as the frame the socket would have carried. The client that holds the connection makes it with `forward()` and hands each push back through `receive()`:

```typescript
// the server side of this example, and a channel standing in for the extension's port
app.services.register(createService({ name: 'posts', async find() { return [{ id: 1 }] } }))
const listeners = {}
const port = {
  on:      (name, fn)  => { listeners[name] = fn },
  send:    (name, msg) => listeners[name]?.(msg),
  request: (name, msg) => listeners[name](msg),
}
const holder = createJunctionClient({ url: 'http://localhost:3000' })

// the page
const page = createJunctionClient({ relay: (call) => port.request('call', call) })
port.on('frame', (frame) => page.receive(frame))   // { type: 'event', event, data }, or { type: 'connected' }

// whoever holds the connection
port.on('call', (call) => holder.forward(call))    // the socket when it is up, HTTP when it is not
holder.on('event', (event, data) => port.send('frame', { type: 'event', event, data }))

const found = await page.service('posts').findData()   // carried by the holder
```

Every `connected` after the first emits `reconnected`, as a socket's reconnect does. `connect()` opens nothing. A call only HTTP can carry is refused by name, because there is no origin to send it to: a file upload, a filtered bulk write, a findFirst, an `/auth` route, or `client.fetch()`. A streamed method answers its result, and its frames are dropped with a warning. `@frontierjs/jetty`'s `harborApp()` is the one in use.

---

## Mail

`@frontierjs/junction/mail` puts an `IMail` on `app.mail`. Pick a transport and
hand it to `mail`:

```typescript
import { mail, createSmtpMailer, createResendMailer } from '@frontierjs/junction/mail'

const env = { SMTP_HOST: 'smtp.acme.com', SMTP_USER: 'system', SMTP_PASS: process.env.SMTP_PASS }

// Any SMTP server: no package, no account. Bun opens the socket.
const smtp = createSmtpMailer({
  host: env.SMTP_HOST,
  port: 587,
  user: env.SMTP_USER,
  pass: env.SMTP_PASS,
  from: 'system@acme.com',
})

// Or Resend, with the key resolved at send time rather than held.
const resend = createResendMailer({
  from:        'Acme <noreply@acme.com>',
  credentials: { get: k => process.env[k] },
  apiKeyRef:   'RESEND_API_KEY',
})

// One mailer per app: `mail` owns `app.mail`, so a second configure throws
app.configure(mail({ mailer: process.env.RESEND_API_KEY ? resend : smtp }))
```

Send from anywhere you have `app`:

```typescript
import { mail } from '@frontierjs/junction/mail'

// A mailer is `{ send, batch }`; this one keeps what it is handed, as a test's does.
// `SendResult` requires `messageId`, the id a reply's In-Reply-To names
const outbox = []
const send   = async (m) => {
  outbox.push(m)
  return { id: String(outbox.length), messageId: `<${outbox.length}@test>`, message: 'queued' }
}
app.configure(mail({ mailer: { send, batch: ms => Promise.all(ms.map(send)) } }))

await app.mail.send({
  to:      'alice@example.com',
  subject: 'Your password has been reset',
  html:    '<p>Click here to set a new password.</p>',
  text:    'Visit https://... to set a new password.',
})
```

For a test or a dev run with no provider, two mailers send nothing and grade
each message as the real ones do (a CRLF in an address, a bad header, a `cid`
with no `html` all throw):

```typescript
import { mail, createCaptureMailer, createLogMailer } from '@frontierjs/junction/mail'

// Tests and drives: what was sent is `mailer.sent`, oldest first.
const mailer = createCaptureMailer({ from: 'Acme <noreply@acme.com>' })   // `log: true` also prints
app.configure(mail({ mailer }))
await app.mail.send({ to: 'alice@example.com', subject: 'Hi', text: 'Hello' })
mailer.sent[0]                      // the message, plus the resolved `from`, `messageId`, `sentAt`
mailer.to('alice@example.com')      // the sent messages addressed to her
mailer.clear()

// Dev: prints `[mail] -> to . subject` and the text body, so a link can be
// clicked from the terminal. Hand it to `mail({ mailer })` in place of the above.
const dev = createLogMailer()
```

A message takes `from`, `replyTo`, `cc`, `bcc`, `headers`, `tags` and
`attachments`. An attachment with a `cid` is drawn inline as `<img src="cid:…">`.
`batch(messages)` sends several over one SMTP session. Any other provider is
an `IMail` you write: `send` and `batch`.

**Receiving a reply.** Mail arrives through a conduit Receiver whose dialect the
mail vendor's connector exports (`conduit-postmark`'s `postmarkMailDialect`
over Postmark's parsed JSON, `conduit-mailgun`'s `mailgunMailDialect` over raw
MIME); the dialect parses the vendor's payload into a `ReceivedMail` — a `MailMessage`
read the other way, plus the envelope `recipient` — and your `apply` decides
what the address does with it. To have a reply land on the record it answers,
send with a tagged `replyTo` and read the tag back:

```typescript
import { mail, replyAddress, splitAddress, readReplyTag } from '@frontierjs/junction/mail'
import { generateUlid } from '@frontierjs/toolbelt/ids'

// the setup of this example: the mailer above, and the record being answered
const sent = []
const send = async (m) => { sent.push(m); return { id: String(sent.length), message: 'queued' } }
app.configure(mail({ mailer: { send, batch: ms => Promise.all(ms.map(send)) } }))
// A ULID: the tag's age is read from it, so the record's id is when the clock starts
const secret = 'ab'.repeat(32), message = { id: generateUlid() }
const to = 'alice@example.com', subject = 'Your order', text = 'Reply to this mail.'
const thread = (id, mail) => ({ thread: id }), open = (base, mail) => ({ opened: base })

// Out: support+<token>@acme.test, the token naming the message being answered.
await app.mail.send({ to, subject, text, replyTo: await replyAddress('support@acme.test', message.id, secret) })

// In: the Receiver's apply.
const receiver = {
  async apply(ev) {
    const mail = ev.payload                                   // ReceivedMail
    const { base, tag } = splitAddress(mail.recipient)        // 'support@acme.test', the token
    const now  = Math.floor(Date.now() / 1000)                // seconds
    const read = tag ? await readReplyTag(tag, { secret, now, ttlSeconds: 14 * 86_400 }) : null
    if (read?.ok) return thread(read.id, mail)                // the reply lands on its record
    return open(base, mail)                                   // a new thread; `from` is a claim
  },
}

// Alice answers: her reply is addressed to the tagged replyTo
const answered = await receiver.apply({ payload: { recipient: sent[0].replyTo, from: to } })
expect(answered).toEqual({ thread: message.id })
```

The token is `@frontierjs/toolbelt/signature`'s: a ULID and an 80-bit MAC in
lower-case Crockford base32, which is what fits a 64-octet local part and
survives a server folding case — so a mailbox carrying one has at most 21
characters before the `@`, and `replyAddress` throws past that. A tag expires
from the instant in its ULID; an expired or forged one still delivers the mail,
to the base address, unthreaded. **The token proves the holder received your
mail, not who is holding it**: attribute a reply to the person you wrote to
only when `from` is the address the mail went to. Message-ID and In-Reply-To
are `headerOf(mail, 'Message-ID')`.

**SMTP ports:**

| Port | Protocol     | Notes |
|------|--------------|-------|
| 587  | STARTTLS     | Default — plain TCP upgraded to TLS after connect |
| 465  | Implicit TLS | `tls` auto-enabled |
| 25   | STARTTLS     | Blocked by most providers |

`AUTH PLAIN` is used when the server supports it, falls back to `AUTH LOGIN`. Both methods are only sent after the connection is encrypted: a server that does not offer STARTTLS is refused with an `SmtpError` before any credential is written, unless the host is `localhost`, `127.0.0.1` or `::1`.

Mail to someone who has an account is a notification: `@frontierjs/notifications`
(`app.notify`) stores it, honors their preferences and sends the email through
`app.mail`. Call `app.mail` directly only for mail to an address that may have
no account yet, such as a password reset, a verification link or an invitation.

---

## What is actually mounted

The HTTP surface is emergent: services auto-mount, plugins register their own,
and `hasRoute()` answers a *matching* question — every app registers
`GET /{service}`, which matches almost anything. So "is this mounted, and
where" needs the router asked rather than guessed.

```typescript
import { createClient } from '@frontierjs/litestone'
import { manifest } from '@frontierjs/junction/manifest'

const db = await createClient({ schema: 'model Note { id Int @id }', db: ':memory:' })
app.configure(manifest({ db }))   // devOnly by default
```

`GET /manifest` then carries `routes` beside the services, hooks and channels:

```json
{ "method": "GET", "path": "/api/auth/login", "kind": "raw" }
{ "method": "GET", "path": "/api/{service}",  "kind": "service" }
```

`kind: 'service'` is one of the auto-mounted CRUD templates; `kind: 'raw'` is
what a plugin or the app registered, which is the surface nothing else
describes. `buildRoutes(app)` is the same answer in-process.

From the CLI, against a running app:

```bash
fli api:routes            # everything
fli api:routes --raw      # just what a plugin or the app registered
fli api:routes --json
```

## Tier 1 Plugins

First-party plugins built specifically for Junction. Each is a separate package that wires into Junction via `app.configure()` and integrates cleanly with the hook pipeline, `/metrics`, and the plugin lifecycle.

### `@frontierjs/caravan` — Job Queue

SQLite-backed background job queue. Zero external dependencies. Jobs survive process restarts.

```ts
import { caravan } from '@frontierjs/caravan'

const queue = caravan({
  db:      './db/jobs.db',    // default
  queues: {
    default:  { concurrency: 2 },
    critical: { concurrency: 5 },
    email:    { concurrency: 1 },
  },
})                            // *.job.ts files load from jobs/ beside the root

app.configure(queue)

// Dispatch from anywhere
await app.jobs.dispatch('send-email', { to: 'alice@example.com' })
await app.jobs.dispatch('provision-account', { userId: '123' }, {
  queue:    'critical',
  delay:    5_000,
  priority: 10,
})

// Register handlers
app.jobs.handle('send-email', async (ctx) => {
  await ctx.app.mail.send(ctx.data)
}, { queue: 'email', maxAttempts: 5, retryDelay: [60_000, 300_000, 1_800_000] })
```

A handler runs **on behalf of whoever dispatched it**. Caravan records the
principal in scope at `dispatch()` and re-resolves them when the job runs, so a
service call inside a handler names no `auth` and inherits one:

```ts
import { defineJob } from '@frontierjs/caravan'

const courier = { book: async (order) => 'TRK-1' }   // the app's client for its carrier

export default defineJob({
  handler: async (ctx) => {
    const code = await courier.book(ctx.data)
    // ctx.app is the running app; no principal stated, none needed
    await ctx.app.service('orders').call('recordTracking', ctx.data.orderId, { trackingCode: code })
  },
})
```

Work nobody asked for — a cron fire, a boot-time enqueue — runs as
`createApp({ system })`, the one place an app says who it is when acting on its
own behalf. See **Running as somebody** below.

File-based handlers via `defineJob()` — mirrors `autoloadServices`:

```ts
// jobs/send-email.job.ts
import { defineJob } from '@frontierjs/caravan'

export default defineJob({
  queue: 'email', maxAttempts: 5,
  handler: async (ctx) => { await ctx.app.mail.send(ctx.data) },
})
```

Job stats are automatically included in `GET /metrics` under `jobs`:

```json
"jobs": {
  "queues": {
    "default": { "pending": 4, "running": 2, "done": 91, "dead": 1, "cancelled": 0,
                 "oldestRunningMs": 1200, "pausedMs": null }
  },
  "total": { "pending": 4, "running": 2, "done": 91, "dead": 1, "cancelled": 0,
             "oldestRunningMs": 1200, "pausedMs": null }
}
```

`done` is the retention window, not all time; the field list is Caravan's `queue.stats()`.

Dead jobs (exhausted retries) stay in the database — use `app.jobs.retry(id)` to re-queue them.

---

### `@frontierjs/conduit` — Integrations

One interface for talking to third-party systems — REST APIs, server Outposts, local processes. Abstracts HTTP, WebSocket, and Unix socket protocols behind a single `send()` call.

```ts fragment
import { authenticate } from '@frontierjs/junction/hooks'
import { conduit }           from '@frontierjs/conduit'
import { createSQLiteStore } from '@frontierjs/conduit/stores/sqlite'

app.configure(conduit({
  store:   createSQLiteStore(app.db.db),  // persist targets across restarts
  targets: [
    {
      id:       'provider:hetzner',
      kind:     'provider',
      protocol: 'http',
      address:  'https://api.hetzner.cloud/v1',
      auth:     { type: 'bearer', ref: 'HETZNER_TOKEN' },
    },
  ],
  // registers a service at {apiPrefix}/conduitTargets. It must state an access
  // decision — `hooks` or `public: true` — or configure() throws.
  // Rename with `path: '…'` (one path segment, no slashes).
  management: { hooks: { before: { all: [authenticate] } } },
}))

// Send from anywhere — hooks, services, routes. `targets` are written to the
// store in the plugin's boot(), so a send before the app starts finds no target
const result = await app.conduit.send({
  target: 'provider:hetzner',
  method: 'GET',
  path:   '/servers',
})

// Register targets at runtime (e.g. when an Outpost connects)
await app.conduit.register({
  id:       'outpost:srv-abc',
  kind:     'outpost',
  protocol: 'websocket',
  address:  'ws://10.0.0.5:7700',
  auth:     { type: 'hmac', ref: 'env:FLEET_KEY' },    // a REF, resolved at send time — never the material
})
```

Streaming for Outposts that push data:

```ts fragment
for await (const chunk of app.conduit.stream({ target: 'outpost:srv-abc', method: 'logs' })) {
  console.log(chunk.data)
}
```

Conduit stats appear in `GET /metrics` under `conduit`:

```json
"conduit": {
  "targets": { "total": 3, "byKind": { "provider": 1, "outpost": 2 }, "byProtocol": { "http": 1, "websocket": 2 } }
}
```

Testing with stub transports — no real HTTP calls:

```ts
import { createTestConduit } from '@frontierjs/conduit/testing'

const { conduit, stubs } = await createTestConduit({
  'provider:hetzner': { '/servers': [{ id: 1, status: 'running' }] },
})

await conduit.send({ target: 'provider:hetzner', method: 'GET', path: '/servers' })
expect(stubs['provider:hetzner'].calls).toHaveLength(1)
```

---

## Interface-first adapters

| Subsystem    | Interface      | Swap to                    |
|---|---|---|
| Auth         | `IAuth`        | `@frontierjs/auth`, custom |
| Mail         | `IMail`        | Resend, Postal, SMTP       |
| AI           | a toolbelt `Door` | `claudeDoor`, `anthropicDoor`, `openaiDoor` |
| Cache        | `ICache`       | memory, SQLite, Redis       |
| Events       | `IEventBus`    | in-process (`on`, `once`, `onAny`), Redis pub/sub  |

The blast radius of swapping a provider is exactly one file.

---

## Scripts

| Command | Description |
|---|---|
| `bun run dev` | Start example app with `--watch` |
| `bun run start` | Start in production mode |
| `bun test` | Run the full test suite |
| `bun run repl` | Open the interactive REPL |
| `bun run tools/repl.ts --port 4000` | REPL on a custom port |
| `bun run tools/repl.ts --host x.com --https` | REPL against a remote host |

---

## Deploying

Deploy is `fli deploy`, from the Dockerfile `fli make:deploy` writes. Junction has no build step of its own: the image runs the app with `bun`.

### Autoload does not survive bundling

An app that bundles itself anyway (`bun build`) **must register its services statically** and state no `root`:

```ts
import { createApp, createService } from '@frontierjs/junction'

// In the app this is `import messages from './messages.service.ts'`
const messages = createService({ name: 'messages', async find() { return [] } })

const app = createApp({ config: { /* … */ } })
app.services.register(messages)
```

Directory autoload fails in a bundled build for two independent reasons:

1. The scan root resolves against `Bun.main` — the **output** file, not your source tree. Bundling `./app.ts` to `./dist/app.js` makes junction look for `./dist/services`; inside a compiled binary it looks in `/$bunfs/root`.
2. `findServiceFiles()` globs `**/*.service.ts` — TypeScript source only. Bundled `.js` services are invisible to it, so shipping them alongside does not help.

A missing services directory is a deliberate no-op, so nothing throws. You get a clean boot logging `"services":0` and a 404 on every autoloaded route — with `autoload` on the boot banner naming the directories that were looked at, which is the one place that miss is visible.

### Not Cloudflare Workers

`bun build --target` accepts only `browser`, `bun`, and `node`. Junction is built on `Bun.serve`, `bun:sqlite`, `Bun.file`, and `Bun.main`, none of which exist on workerd. Running on Workers would mean replacing the transport with a `fetch` handler and the cache with D1 — an architecture port, not a build flag. Container-based hosts (CapRover, Fly, Railway, Cloudflare's container product) work like any other Docker target.

---

## Dependencies

**Runtime**: `bun >= 1.0.0`

**Framework core**: zero external dependencies. Router, hook pipeline, logger, schema validator, scheduler, event bus, cache, body parser, static serving, WebSocket routing — all built on Bun's native APIs.

**Optional**: `@frontierjs/litestone` (the only peer — models, gates, generated CRUD) and `@frontierjs/auth` (the native `IAuth`). Neither is required to run the framework.
