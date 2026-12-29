# @frontierjs/junction — for agents

Compressed reference for writing a service, a hook or a raw route in an app that
installed this package. The README is written for a person reading once; this
file is written for a program that must get one service right without reading
the rest.

If you are changing this package rather than consuming it, read `CLAUDE.md` in
the repository instead — the rules are different and the suite enforces them.

**This file does not list the API surface of your app.** What your app actually
serves is read off the built app by `junction app --app src/app.ts`
(run from `api/`), which writes `app.snapshot.md`
and rechecks it with `--check`. What is here is the half a generated table
cannot carry: which shape to reach for, and where a legal spelling does
something you did not intend.

Junction is **Bun-only**. Its `exports` point at `.ts` files; nothing here runs
under node.

---

## The one rule

**The schema grades the caller. A service names the work.**

A service over a model is one line, and the model's `@@gate`, `@@allow`,
`@system`, `@guarded` and field rules already give it its 401s, 403s, 400s and
row filtering. Access rules belong in `db/schema.lite`, never in a hook — a hook
guards the callers that pass through it and nobody else. Read
`node_modules/@frontierjs/litestone/AGENTS.md` for how to declare them.

```ts
// api/src/services/orders.service.ts
import { createService } from '@frontierjs/junction'

export default createService({ channel: 'orders' })
```

The file name is the service name (`orders`), the service name resolves the
model (`Order`, accessor `db.order`), and the file is autoloaded — nothing
registers it. `order-lines.service.ts` becomes the service `orderLines` over
`OrderLine`. Where the name cannot reach the model — a service `sales` over
`Order` — state `model: 'Order'`. A
`*.service.ts` with no default export is an authoring error that refuses
`start()`.

---

## Wrong guesses

Ranked by how often Feathers, Express, Nest and Prisma habits produce them.

| You will write | Junction wants |
|---|---|
| `async pay(data, params)` / `ctx.params.user` | a method receives the context: `$.data`, `$.me`, or `(ctx) => ctx.user`. There is no `params` anywhere |
| `import { db } from '../core/db'` inside a service | `$.db` — the client scoped to this caller |
| `if (!user.isAdmin) throw` in a `before` hook | `@@gate` / `@@allow` in the schema |
| `app.get('/orders/:id', …)` | `app.get('/orders/{id}', …)`, read as `ctx.route.id` |
| `GET /posts?limit=10&sort=-createdAt` | `?$limit=10&$orderBy=-createdAt`; the service sees `ctx.directives` |
| a route per action, `POST /orders/:id/pay` | a custom method: `POST /orders/{id}` with `X-Service-Method: pay` |
| `PUT` replaces the row | `update` merges like `patch` and requires an id; an unnamed column is left alone, an explicit `null` clears |
| sending mail from an `after` hook | `$.afterCommit(fn)`, or `$.enqueue(job, payload)` when it must survive a crash |
| `app.service('posts').find({}, { limit: 10 })` | `find(filters, { directives: { limit: 10 } })` |
| `throw new Error('Not found')` | `throw new NotFound()` — or any error carrying a numeric `status` |
| setting a `@system` column in a hook | `ctx.system.add('slug')` beside the assignment, or the write is a 403 |
| `app.myThing = value` in a plugin | `app.own('myThing', value)`, typed by augmenting an exported interface |
| `app.scheduler.every(…, () => app.jobs.dispatch(…))` | `app.jobs.schedule(name, expr, fn)` — the queue owns its clock |
| `process.env.N8N_URL` read where the service is first called | `attachments: { n8n: { env: { … } } }` in `junction.config.js` — startup refuses it unbound or half-bound |

---

## The context you are inside

`$` is the service call in progress, imported from `@frontierjs/junction`. It
works in a service method, any hook, an `afterCommit` effect and anything they
call. **Outside a call it throws** — at module scope, in a job handler, and in a
`setTimeout` that fires after the call has finished. Capture what a deferred
callback needs before the call ends.

**Code below a service that holds no `ctx` — a conduit credential resolver, a
cache key — reads the tenant with `app.tenant()`, never `requestMeta().tenant`.**
Under `strategy row` a person's HTTP call resolves its tenant per call onto
`ctx.locals.tenantId`, so the request meta's `tenant` is empty there and set only
for a job or `runAs` that stated one. `app.tenant()` is right in both.

**Outside a call, say who the work is for.** A job handler calls
`ctx.app.service('orders')…`, which runs as the job's actor; other code states who
with `app.runAs(userId, () => …)`, and `app.withDb(db => …)` inside it is the
scoped client for work that is not a service call. The `db` exported from
`core/db.ts` grades as nobody, so every row policy answers empty — reach for it
only as `db.asSystem()`, for work that is nobody's (`service-module-db`, below,
refuses it inside a service).

```ts fragment
$.db          // this caller's Litestone client
$.me          // the principal (SessionContext) or null
$.data        // the payload — a row, or an ARRAY of rows on a bulk create
$.id          // the id from the URL, or null
$.query       // filters: becomes the WHERE
$.directives  // { limit, offset, orderBy, select, … } — never a filter
$.locals      // per-call scratch; fresh every call, not inherited
$.log         // a logger already tagged with correlation id, user and tenant
$.config      // app configuration, per tenant where the app declares one
$.afterCommit(fn)          // runs once, on success, after the commit
$.enqueue(job, payload)    // an outbox row inside this transaction
$.system.add('col')        // this call supplies that @system column
$.dispatch = false         // announce nothing for this call
$.dispatch = row           // announce this instead of the answer; the caller still gets the answer
```

**Only `data`, `query`, `id`, `result`, `error`, `statusCode` and `dispatch` can
be assigned.** `$.anything = x` throws by name; per-call state goes in
`$.locals`, app state in `app.own()`.

**In an `after` hook `$.result` is the reply's envelope, not the row** —
`{ kind: 'list' | 'single', data, … }` — so `$.result.id` is `undefined` and
`$.enqueue('job', { id: $.result.id })` enqueues a job that throws on its first
run. Read the row at `$.result.data` (an array when `kind` is `'list'`), or the
id at `$.id` on a `get`, `update`, `patch` and `remove`.

A raw route gets a different context: `ctx.user` (flat, may be `null`),
`ctx.route`, `ctx.headers`, `ctx.query` with `$` keys still present, `ctx.body`,
`ctx.rawBody`, and `ctx.json(body, status)` to answer. It runs no hook pipeline
and no gate, so reach for one only where there is no service shape — a vendor's
webhook, a file download, a stream — and call a service from it for anything
touching a model. Nor does it resolve `createApp({ principal })`: a route whose
caller is a bearer asks with `app.principalFor(ctx)` (*Who the caller is*). A service answers JSON only, so a file is a raw route that
calls the service and encodes what comes back. Verify a signature over `ctx.rawBody`, never a re-serialized `ctx.body`.

A download a player must seek needs a Content-Length, and Bun.serve sends any
`ReadableStream` body chunked without one — a header the route set is dropped,
though `app.http.fetch` still shows it. Answer a path with `ctx.file(path)`, a
file held open as `new Response(Bun.file(fd))`, and bytes in hand as a `Uint8Array`;
ask for the length over a socket, never `app.http.fetch`.

---

## Services

```ts
export default createService({
  channel: 'orders',

  // The whole surface. Anything absent answers 405.
  methods: [
    'find', 'get', 'create', 'patch', 'remove',
    { method: 'ship', gate: 5 },                              // above the model's read gate
    { method: 'recordTracking', input: 'TrackingUpdate' },    // a `type` in schema.lite; or write the body as
                                                              // defineMethod('TrackingUpdate', ctx => …) so ctx.data is typed too
  ],

  transactional: ['ship'],   // or true

  hooks: {
    before:    { create: [(ctx) => { /* shape ctx.data */ }] },
    validated: { create: [async (ctx) => { /* a rule that reads the database */ }] },
  },

  // No `ship()` to write: `ship` is a move in `@@transitions`, served by name.

  async recordTracking() {
    const { trackingCode } = $.data as { trackingCode: string }
    return $.db.order.update({ where: { id: Number($.id) }, data: { trackingCode }, system: ['trackingCode'] })
  },
})
```

**Declaring `methods:` declares the whole surface.** A service with no list
answers every CRUD verb and finds custom methods by scanning; the moment one
entry exists — including one added only to carry an `input:` — every verb it
does not name is a 405.

**A CRUD verb's body is checked against the model's fields, even when you write
the method.** A key naming no field, or a required column left out, is a 400
before your code runs. A key stored
beside the row is `@transient`; a body that is not the row at all — `{ specId }`,
from which a before hook derives a required column — declares a `type` and lists
the verb as `{ method: 'create', input: 'ShareSpec' }`, which replaces the model
check on that verb.

**Every `@@transitions` move is already a method, named for the move.** It is
`transition(id, move)` on the caller's client, so the gate, the row policy and
`@gate(n)` grade it at the Data boundary, and a row the caller cannot see is a
404, not 200 null. A list declares which moves are offered, like any method.
Write a method of the same name only when the move does more than move; yours
replaces the served one.

**A `@system` move is not served, and the method that offers it is yours.** The
application decides a `@system` move, and only a method lifting it with
`{ system: true }` (`$.db.invoice.transition($.id, 'lapse', { system: true })`)
says so; a derived one could only be refused for every caller. Give the method
a `gate:` for who may ask, and `/mcp` offers it from there.

**A custom method takes the model's READ gate as a floor** and runs nothing for
a caller below it. `gate: n` raises that floor for one method. A method called by
something that is not a session (a signed webhook, an invitation link) states
`gate: 0`. If that caller must hold something the principal resolver proves (a
pass, a token), add `claims: ['passId']`: without it `gate: 0` admits every
stranger, because a method touching no row is seen by no `@@allow`.

**A custom method that spans tenants declares `tenant: false`** under `tenancy {
strategy row }`, and reads through `$.db.asSystem()`, never `$.app.db`. Only a
caller holding `<claim>Platform` may call it, so the app adds a principal
resolver that answers that claim for its operators and names it in `describe()`.

**The hook order is `around → before → validated → method → after`, and the
derived gate wraps all of it.** A stranger is refused before any hook an app
wrote runs. `before` shapes the raw payload; the schema validator runs after it;
a rule that needs the coerced payload or reads the database belongs in
`validated:`. `before: { all: [...] }` reaches custom methods too.

**A hand-written `find` must read every filter it was sent.** Any key that names
a column is admitted, and a key the body never reads off `$.query` is a 400 naming
it (`FJS-D553`). A schema-built FilterBar sends columns the body did not name, so
spread the query rather than picking keys out of it:

```ts
import { createService, parseWhere, $ } from '@frontierjs/junction'

const shop = () => $.me?.shopId

createService({
  name: 'orders',
  async find() {
    return $.db.order.findMany({ where: { ...parseWhere($.query), shopId: shop() } })
  },
})
```

The same holds for a hand-written `get` or `aggregate`. A before hook that applies
a key itself deletes it from `$.query`.

**A hand-written write may leave `$select` and `$populate` unread; the answer is
just wider.** A bulk `patch`, `remove` or `restore` sent a `$` parameter naming
fewer rows, `$limit` among them, is a 400 before your body runs (`FJS-D2615`).

**`transactional:` wraps the whole pipeline**, `after` hooks included, and holds
SQLite's write lock for that long. `find` and `get` are never wrapped.
`$.enqueue` refuses outside a transaction.

**A method that calls out BEFORE it writes — a vendor lookup, then the rows —
does not declare `transactional:`**, because the lock would be held across the
network. Leave it undeclared and scope the writes alone:

```ts
import { createService, $ } from '@frontierjs/junction'

const lookupAtVendor = async (q) => (await fetch(`https://vendor.example.com/match?q=${q.address}`)).json()

createService({
  name: 'properties',
  async locate() {
    const match = await lookupAtVendor($.data)                          // no lock held
    return $.db.$transaction(async (tx) => {                            // lock taken here
      const customer = await tx.customer.create({ data: { name: match.name } })
      await tx.property.create({ data: { customerId: customer.id, ref: match.ref } })
      return customer
    })
  },
})
```

The writes are atomic with each other and not with the call's `after` hooks.
Reads that decide the write go inside the `$transaction` too, or another writer
moves the row between the read and the write.

**Report a rule the schema cannot state the way the schema reports its own:**

```ts throws
import { validateFields, BadRequest, Forbidden, NotFound, Conflict } from '@frontierjs/junction'

const total = 250_000, note = ''
await validateFields(e => {
  if (total >= 100_000 && !note) e.invalid('note', 'An order this large needs a note')
})
// → 400 with errors: [{ pointer: '/note', detail: '…' }], rendered under the control
```

---

## Calling a service from code

```ts
import { createService, $ } from '@frontierjs/junction'

const posts = new Map([[1, { id: 1, title: 'Hello', status: 'open' }]])
app.services.register(createService({ name: 'posts',
  async find()     { return [...posts.values()].filter(p => p.status === $.query.status).slice(0, $.directives.limit) },
  async get(ctx)   { return posts.get(ctx.id) },
  async patch(ctx) { return Object.assign(posts.get(ctx.id), ctx.data) },
}))
app.services.register(createService({ name: 'orders', async pay(ctx) { return { id: ctx.id, paid: true } } }))
const id = 1, title = 'Hello again', data = { amount: 100 }

app.service('posts').find({ status: 'open' }, { directives: { limit: 10 } })
app.service('posts').get(id)
app.service('posts').patch(id, { title })
app.service('orders').call('pay', id, data)
app.runAs(null, () => app.service('orders').call('pay', id, data))   // as the app: createApp({ system })
```

**A call that names no `auth` inherits the principal in scope**, at any depth,
including from a raw route handling a signed-in request. `{ user: null }`
is a different statement — *as nobody* — and is how you ask what a stranger would
see.

`find` answers the list envelope `{ kind: 'list', data, total, … }`, not a bare
array. Branch on `kind`.

In the browser: `client.service('orders').invoke('pay', id, data)`.

**`invoke()` answers what the method returned**: an array as the array, an
object as the object (`FJS-D937`). Only `find` answers a page, and only the bulk
partial-write protocol `{ data, errors }` is a list on any other method.
Never hedge with `answer?.data ?? …`: against an array answer, `?.data ?? []`
is an empty screen and no error.

**A refusal's payload is `err.data` in the browser and in process alike.** A method that throws
`new Conflict('Needs a notice', { residentNotice: 'required' })` puts the payload
on the error's `data`, and `toJSON()` sends an RFC 9457 body,
`{ type, title, status, detail, kind, retryable, data }`. The client throws a
`CallError` with `status`, `kind`, `retryable`, `title`, `message` (the body's `detail`),
`errors` (`[{ pointer, detail }]` or `[{ parameter, detail }]`) and `data` (the payload,
whole). A body that is not a problem (a raw route's own JSON) is kept whole under
`err.data`. HTTP and WebSocket shape it alike, so one unwrapper serves both.
In-process (`app.service(…).call`) the `FrameworkError` itself is thrown, with
`status`, `kind`, `errors` (`[{ path, message }]`) and `data`.

---

## Who the caller is — sessions, claims, bearers

**A session says who; a claim says what they hold for THIS request.** The session
comes from the auth plugin. Claims come from `createApp({ principal })` — one
resolver, or a LIST of them run in order and merged — on every service call, for
a guest too, before the Data boundary scopes `$.db`. A raw route runs none of it
unless it asks: `const { db, claims, user } = await app.principalFor(ctx)` runs
the same resolver, answers the scoped client, and throws the 401 for a dead key —
call it before reading a streamed body, since a route that never does lets a
revoked bearer through with a 200 (`FJS-D1856`). Whatever they return is what a
policy reads as `auth().x`, and every name must be declared in `db/schema.lite`
(litestone's AGENTS.md, *Claims*).

| The caller holds | Resolver |
|---|---|
| a session, and a role that differs per account | `membershipClaim({ … })` — reads the membership row |
| a session, and a role that differs per course, project or anything else that is not the tenant | `membershipClaim({ scope: 'courseId', scopeFrom: header('X-Course'), … })`, listed after the tenant's; the schema declares `claim courseId` bare |
| no session, only a token — a cart, an emailed link, a portal | `bearerClaim({ … })` |
| two of the above, with disjoint claims | `principal: [a, b]` — a claim name both emit is refused by name (`FJS-D522`) |
| two sources where one WINS a shared claim | `async (ctx, user) => …` applying the precedence, with `describe: () => [a.describe(), b.describe()]` (`FJS-D694`) |
| something else | `async (ctx, user) => ({ … })` — returns `{}` for no standing |

```ts
import { createApp } from '@frontierjs/junction'
import { bearerClaim, cookie } from '@frontierjs/junction/bearer'
import { createLitestoneAuth } from '@frontierjs/auth'

const auth = createLitestoneAuth(db)
const env  = { LINK_KEY: 'ab'.repeat(32) }

export const portal = bearerClaim({
  from:    cookie('portal'),                 // or header('x-cart-token'), or authorization()
  model:   'portalGrant',                    // the accessor of the grant model
  column:  'tokenHash',                      // holds the DIGEST, never the token
  key:     env.LINK_KEY,
  claims:  { portalClientId: 'clientId', capabilities: 'capabilities' },
  subject: 'clientId',                       // the audit trail's subjectId
})

createApp({ auth, db, principal: portal })
```

**The resolver is a module of its own, never a literal inside `createApp`** —
`api/src/core/principal.ts`, beside `core/db.ts` — because the redeem route and
any service calling `portal.mint` import it, and neither may import `app.ts`,
the module whose boot loads them.

**The grant model is the shipped trait** —
`import "@frontierjs/litestone/references/Grant.lite"` then `@@trait(Grant)` on the
host model, which declares its own `@@gate` and `@@allow(create, …)`: who may
issue a link is the host's declaration, at the Data boundary. **The row is minted
by the resolver, never by hand**: `portal.mint($.db, { clientId })` is the
caller's own create with the digest written by naming the column
(`system: ['tokenHash']`, `FJS-D1133`) and answers `{ token, row }` once. A
column named that way is spelt `@guarded @system` — the trait's is — and a
grant model of the app's own needs the same pair, because naming a plain
`@guarded` column is refused (`FJS-D1133`);
`hooks: portal.mintOnCreate()` in the service's definition makes the model's
`create` the mint, with the token in the answer and out of the broadcast; beside
hooks of the file's own it is `hooks: mergeHookMaps(portal.mintOnCreate(), { … })`.
A definition has no `.hooks()` — that exists only on the service
`app.service()` returns, so `svc.hooks(…)` in a service file fails to load. A
grant with a past `expiresAt` or a set `revokedAt` is no claim, and so is no row.

**A link is redeemed once for the cookie** (`FJS-D340`), by a route file —
`api/src/routes/portal/redeem.ts` answers `POST /portal/redeem` (`FJS-D626`) and
holds three lines: `import { db } from '../../core/db.ts'`,
`import { portal } from '../../core/principal.ts'` and
`export const POST = portal.redeem(db, { maxAge })`. An `app.post` in `app.ts`
answers the same, and `fli check`'s `app-layout` warns on it. The page posts the
token from the URL fragment, the grant's digest is rotated to a fresh token's
under the resolver's purpose, that token is set as the httpOnly
`SameSite=Strict` cookie `from: cookie()` reads, and `{ subject }` comes back so
the page knows what the link opens. The emailed link is dead from that moment.
A signed-in caller's redeem is a 400 and the link still works (`FJS-D832`): the
page shows that `detail` instead of calling the link dead. A context built by
hand for `redeem()` states `user`, `null` for a visitor.
**A grant that spends a budget is spent by the open** (`FJS-D1132`): the model
declares `accessCount Int @default(0)` and `maxAccessCount Int?`, and the
service method that IS the open calls `await send.spend($.db, ctx)`
once. The resolver never spends, so a later fetch riding the same token does not
spend. The increment is one conditional UPDATE, so the (max+1)th open under
concurrency is the 401 a dead link gets; a null maximum counts and refuses
none. A path that never calls `spend()` is a free open — nothing else counts.
Only a `cookie()` bearer has a `redeem()`; a `header()` or `authorization()`
bearer is handed its token directly. Over the socket the cookie is the one the
UPGRADE carried; a response that changes it cycles the socket when the client
read that response, so redeem through `client.fetch`, not a bare `fetch`
(`FJS-D548`). **An API key sent as `Authorization: Bearer <key>` is
`authorization()`**, never `header('authorization')`, which throws: that header
also carries every signed-in person's session, and `authorization()` passes on a
token the request already signed in with rather than refusing it as a dead link.
A policy compares ids, never the token:
`@@allow(read, clientId == auth().portalClientId)`. Two grants on one request
each keep their row: `$.locals[BEARER]` is the first in the list's order and
`bearerOf($, 'csatLink')` reads the other. **A session beside a `header()` grant is a 400**,
before the grant is read (beside a session cookie an `authorization()` key wins
and a `cookie()` grant is passed over, and `session:` over either refuses to start): a person who also presents a link is two standings,
and merged, a `@default(auth().contactId)` stamps the link's contact on a row
the person's own rule admitted. An app whose signed-in callers still hold a
grant — a basket the shopper opened before signing in — states
`session: 'merge'` on that `bearerClaim`, and the person is then the trail's
actor (`FJS-D832`).

**A claim decides rows, never standing: a bearer is still STRANGER(0).** A model
it reads is gated at 0 for that operation and its `@@allow` does the scoping; a
custom method it calls states `gate: 0` and `claims: ['portalClientId']`
(*Services*, above). A resolver may not set `id` or `userId`.

**Under `tenancy { strategy row }` a grant's tenant claim arrives as its
admission twin** (`FJS-D1100`): `claims: { accountId: 'accountId' }` reaches the
principal as `accountIdAdmitted`, never `accountId`, because a link holder is
admitted to the tenant without being a member of it. The schema's tenant deny
passes the twin, and a create that omits the tenant column is stamped from it;
`accountId == auth().accountId` answers false for the holder, so a rule that
admits a link reads `auth().accountIdAdmitted`, and a test principal for a
holder is `{ accountIdAdmitted, shareLinkId }` — `{ accountId, shareLinkId }` is
a member. `membershipClaim({ standing: 'role', guests: ['guest'] })` emits the
same twin for a roster guest (litestone's `docs/multi-tenancy.md`, *Admitted is
not a member*).

**The browser names its account with `getClient().setCallHeader(name, id)`** from
`@frontierjs/sierra/resource`, once, after sign-in; the id comes from a find-only
service over the `@@tenant(none)` membership model, because every tenant-scoped
service refuses a call that names no account (sierra's README, *A header on every
call*).

**A broadcast carries no header**, so a claim read by `tenantFrom: header(...)`
is absent from every socket, and a frame whose rule needs it is refused. Name the
tenant in the channel (`shop:<id>`) and state what a socket holds there with
`channels(setup, { claims })`, which re-reads the membership per channel; the
boot warns when a header claim has no such resolver (`FJS-4683`).

**A bearer's claims are not on `$.me`.** With no session `ctx.user` stays
`null` — promoting the claims to a user would grade every guest CREATOR(3) — so the
claims reach only the Data boundary, through `$.db`. A `gate: 0` method that needs
the grant itself reads it off the call: `bearerOf($, 'portalGrant')?.row` (or
`$.locals[BEARER]` for the first grant), whose `row` holds every column the
resolver's `claims` mapped, and `subject` the audit actor. A person who also holds
a grant (`session: 'merge'`) has the claims merged onto `$.me` as well.

Pinned by `test/principal-claims.test.ts`, `test/principal-list.test.ts` and `test/bearer-claim.test.ts`.

---

### A bot acting for a person

`await app.withDelegate(session, botId)` answers a principal both must pass
(`FJS-D2589`); `app.runAs(personId, { delegate: botId }, fn)` opens a scope for
one. Gates, policies, `gate:` and `claims:` ask each. `ctx.user` reads as the
person, so a check on `ctx.user.role` in a service misses the bot: declare it, or
read `delegateOf(ctx.user)`. Hand the principal on whole or as `{ ...user, x }`;
one rebuilt field by field is the person alone. Work kept past the call that
stores only a user id takes `refusePair(ctx.user, 'do that')`.

## Effects that must happen once — idempotency and the outbox

**A mutating call carrying an `Idempotency-Key` runs once.** A repeat under the
same key, from the same principal, answers the first call's result without running
a hook, a write or an announcement. The browser client sends it from
`CallOptions.idempotencyKey`; Sierra's held writes send one of their own.

- **A caller with no principal gets no protection** — anonymous is everybody, so
  two guest POSTs with one key are two calls.
- **It is per process**: the claim lives in the app cache, so two instances behind
  a load balancer can each run it once. Config: `idempotency: { ttl, pendingTtl }`.

**An effect that must survive a crash is `$.enqueue(job, payload)`, not
`$.afterCommit(fn)`.** `afterCommit` runs after the commit, in memory, and a
process that dies in between never runs it. `enqueue` writes an outbox row INSIDE
the call's transaction, so the intent commits with the write or not at all, and a
relay hands it to `app.jobs`. What it needs — the schema import, a transactional
method, the relay plugin — is refused by name with the fix when missing.

**Delivery is at least once, so the job handler is idempotent** — a send that
reached the mailer and then failed to report back is sent again. The job runs as
the caller who enqueued it, RE-RESOLVED when it runs (`{ actor: null }` for the
app's own work); `node_modules/@frontierjs/caravan/README.md` § *Who a job runs
as* has the table.

Pinned by `test/idempotency.test.ts` and `test/outbox.test.ts`.

**A move the schema owes at a time — `@@commitment` — is made by
`commitments()`**, from `@frontierjs/junction/commitments`, configured after
caravan. `start()` refuses a schema declaring one without it, and so does any
boot of an app that configures caravan. An app a test builds in-process with no
queue boots without it and keeps no time: the test is the clock. Set the
client's (`env.clock.set(at)`), then `await fireDue(app)` fires every row due by
then, as `createApp({ system })`, with the same `hooks` the app hands
`commitments()`. Pinned by `test/commitments-clock.test.ts`.

---

## Silent failures

Everything above is loud. These are not.

- **The module client sees nobody.** A service reading `db` imported from
  `core/db.ts` runs with `auth()` null, so every `ownerId == auth().id` policy
  matches nothing — the caller's own rows vanish from a 200. Writes belong to
  nobody in the audit trail. Use `$.db`.

- **`$.me.id` is `undefined`.** The principal's id is `id` (`FJS-D1307`), never
  `userId`; a stated principal spelled `userId` is refused by name. A mock that
  builds one uses `sessionContext({ id })`. `ctx.params` is `undefined` too, so a role
  check reading `ctx.params.user` passes for everyone.

- **A payload key the caller may not write is dropped with a 201.** A key that
  names no field is a 400 naming it; `id` on a create, `createdAt`, or a
  `@guarded` column is removed and the write proceeds. A client echoing a fetched
  row back relies on this.

- **An `after` hook that throws answers 500 over a committed write.** Without
  `transactional:` the row is saved and the caller is told it failed. Declare
  the method transactional, or move the work to `$.afterCommit`.

- **A flat option on an internal call does nothing.**
  `find({}, { limit: 1 })` returns every row; directives go under `directives:`
  and filters in the first argument.

- **A broadcast reaches only connections that joined the channel.** `channel:
  'orders'` announces every write; nothing arrives until something calls
  `app.channel('orders').join(conn)`. The scaffold's `api/src/core/channels.ts`
  joins every declared channel on connect. Each frame is then graded per
  recipient against the model's `@@gate` and `@@allow`, so joining is a
  subscription, not a permission.

- **A custom method's RESULT is announced under its own name** (`orders pay`) on
  the service's channel. A method that writes no record — a search, a count, a
  report — is declared `{ method: 'search', read: true }` in `methods:`, which
  announces nothing and keeps no answer under an `Idempotency-Key` (`FJS-D505`).
  A method a client calls dozens of times a second (a drag position) adds
  `log: false`, which drops its request-log line while it succeeds; a refused
  call still logs (`FJS-D2129`).
  A WRITE whose answer is not a row — a credential — sets `$.dispatch = false`.
  A write whose answer is a REPORT around a row (`{ sheet, lines, noRate }`) sets
  `$.dispatch = sheet`: other tabs get the record, the caller keeps the report.
  A write whose answer is ANOTHER model's row (`messages.promote()` answers the
  Task) declares `{ method: 'promote', answers: 'Task' }`: the announcement is
  checked, re-read and graded against Task, not the service's model (`FJS-D914`).
  A write through `$.db` inside a declared read is refused with a 500 naming the
  method and the model (`FJS-1477`), so never declare `read: true` on a writer.

- **A header a caller varies per call must be listed in
  `middleware.callHeaders`** in `junction.config.js` (`config.http.callHeaders`
  at runtime), unless the principal resolver reads it through `header()` —
  `declaredCallHeaders()` adds that one itself. Over HTTP it arrives regardless; over the
  WebSocket, which the browser client prefers once connected, an undeclared
  header is absent — a token-scoped row policy then answers empty.

- **`apiPrefix` moves raw routes too.** `app.get('/webhook', …)` under
  `apiPrefix: '/api'` is served at `/api/webhook` only. A path that must not move
  goes on `app.http.router`.

- **`createApp({ config })` beats `api/config/junction.config.js` at the leaf.**
  A field stated in both keeps the code's value and the file's is decoration.

- **A hook on `create` receives an array for a bulk create.** Narrow with
  `Array.isArray($.data)` and map, or the hook writes properties onto the array.

- **`app.scheduler` is in-process only.** It is not persisted, not retried, has
  no principal, and runs in every replica. Durable or once-per-cluster work is
  `app.jobs`.

---

## Checklist before emitting a service

1. The file is `api/src/services/<plural>.service.ts` and exports
   `create<Plural>Service()`.
2. The service name resolves to a PascalCase singular model, or `model:` states
   it.
3. No role, ownership or tenant check in a hook — it is an `@@gate`, `@@allow`
   or `tenancy` declaration.
4. Every database read or write goes through `$.db`, never a module-level
   client; `asSystem()` is taken off `$.db` and only where the bypass is the
   point.
5. If `methods:` is present it names every verb the screens call, custom methods
   included.
6. A custom method called by a machine or a stranger states its `gate:`.
7. Irreversible effects are in `$.afterCommit` or `$.enqueue`, not `after`.
8. A method that writes more than once is `transactional:` — unless it calls a
   vendor first, then its writes sit in `$.db.$transaction` instead.
9. A custom method that writes no record declares `read: true`.
10. Raw routes use `{param}` and call services rather than the database.

---

## What grades it

**`fli check` is the executable half of this document.** Its app rules read your
service source for the shapes above, by id:

| Rule | Catches |
|---|---|
| `service-module-db` | a service or job reading the module client instead of `$.db` / `ctx.app.withDb` |
| `service-as-system` | `asSystem()` off the app client, which crosses tenants |
| `service-model` | a service whose name resolves to no model |
| `ctx-params` | `ctx.params` |
| `raw-route-param` | `:id` in a raw route |
| `set-auth-discarded` | `db.$setAuth(user)` called for its side effect |
| `call-header-declared` | a per-call header missing from `http.callHeaders` |
| `scheduler-dispatch` | `app.scheduler` dispatching into the queue |
| `battery-raw-secret` | `createResendMailer({ apiKey })` — name the key with `credentials` + `apiKeyRef` |
| `queue-operator-verb` | a service pausing, resuming or draining a queue |
| `transition-methods` | a `@@transitions` move and the method that makes it drifting apart |
| `commitment-swept` | a job still making a move a `@@commitment` already makes |
| `commitment-unadmitted` | a `@@commitment` on a model whose row policies refuse `createApp({ system })` |

Run it after writing, not instead. Three more ways to ask:

```
fli api:routes                                          # every route the running API serves
junction app --app src/app.ts                           # from api/: the committed app snapshot
fli test:snapshots                                      # recheck every committed snapshot
```

`app.snapshot.md` carries each service's policy-applied method list and its
hook chain in run order, so a verb that stopped being answered is a diff before
it is a 405.
