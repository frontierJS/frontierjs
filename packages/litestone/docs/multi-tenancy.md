# Multi-Tenancy

**One declaration, in the schema.** A `tenancy { }` block at the top of
`schema.lite` says what a tenant IS, and everything that needs to know — the
registry, the CLI, Litestone Studio, Junction's per-request resolution — reads that one
block rather than being told again.

Two strategies, and the choice is about isolation, not about size:

| | `strategy database` | `strategy row` |
| --- | --- | --- |
| Storage | one SQLite file per tenant | one database, a tenant column |
| Isolation | the filesystem | the schema's own row policies |
| Per-tenant encryption key | yes | no |
| Cross-tenant query | `tenants.query(fn)` — fan-out | an ordinary query, `asSystem()` |
| Backup / restore one tenant | copy a file | export rows |
| Cost per tenant | a file, a connection in the LRU pool | a row |

**A marketplace is `strategy row`.** A buyer, a cart across three shops and the
payment for it belong to no tenant, and an order is the shop's and the buyer's
at once — `@@tenant(admit:)` below says that on the row (`FJS-D1296`). Under
`strategy database` a fleet-wide sqlite file is for what no tenant owns, and
there is none yet: every sqlite database lives in the tenant's own file
(`FJS-3032`).

---

## `strategy database` — a file per tenant

```lite
tenancy {
  strategy database
  dir      "./tenants"                  // where the files live
  registry "./tenants-registry.db"      // the index of who exists
  maxOpen  100                          // LRU connection pool
  resolve  subdomain                    // how a REQUEST names its tenant
}

model Order { id Int @id  total Float }
```

Relative paths resolve against the schema file's own directory, the same rule
`migrations` follows. `dir` and `registry` may be `env("VAR", "./default")`. An
optional `key env("TENANT_KEY")` is one encryption key for every tenant; an `env`
with no default refuses the registry by name while the variable is unset, so a
schema that declares one does not open at all without it.

```js
import { createTenantRegistry } from '@frontierjs/litestone'

const tenants = await createTenantRegistry({ path: './schema.lite' })
await tenants.create('acme')

const db = await tenants.get('acme')
await db.$setAuth({ id: 1 }).order.findMany()
```

That is the whole call. Every option is still accepted and **beats the
declaration** — `dir`, `registry`, `maxOpen`, `encryptionKey`, `migrationsDir`,
`clientOptions` — which is what makes a test able to point the same schema at a
temporary directory.

**Per-tenant keys stay a function**, because a key comes from a KMS or a vault
and a schema is a file in git:

```js
const kms = { getTenantKey: async (tenantId) => 'a'.repeat(64) }   // the vault in a real app

const tenants = await createTenantRegistry({
  path:          './schema.lite',
  encryptionKey: async (tenantId) => kms.getTenantKey(tenantId),
})
```

`key` in the block is the one-key-for-everyone case, read as a value and never
as a path.

### A place

A tenant whose file must live somewhere else — an EU clinic under `data/eu/` —
is created in a **place**: a named directory the block declares, chosen by name
when the tenant is created (`FJS-D1729`).

```lite
tenancy {
  strategy database
  dir      "./tenants"
  place eu "./data/eu"
}

model Order { id Int @id  total Float }
```

```js
import { createTenantRegistry } from '@frontierjs/litestone'

const tenants = await createTenantRegistry({ path: './schema.lite' })
await tenants.create('acme')                       // ./tenants/acme.db
await tenants.create('clinic', { place: 'eu' })    // ./data/eu/clinic.db
if (!tenants.pathOf('clinic').endsWith('data/eu/clinic.db')) throw new Error('expected the eu place')
```

The registry stores the NAME, so a moved directory is one edit of the schema.
`backup`, `replicate`, `restore`, Studio and `migrate` read the places from the
parse. Refused by name: a
place the block does not declare, a `meta.dir` or `meta.path` (neither places a
file), and a change of `meta.place` after create, since moving a tenant is a file
move. `default` names `dir` and cannot be a place.

A place's files leave the machine only for the destination it declares
(`FJS-D1743`): `place eu "./data/eu" backup "./backups/eu"` (a directory, which
`backup` writes) or `backup "s3://eu-bucket/app"` (a url, which `replicate`
streams to). Without one, the default `backup` and `replicate` leave the place
out and print a line naming it; `--place eu` carries that place alone to a
destination named in that run. Each copy holds one place, as
`tenant-files-<place>/` and its trail, so `--zip` never archives two. `export`
writes the tenant's place into its manifest, and Studio shows it beside the
tenant. `strategy row` has no place: one file holds every tenant.

### The fleet

```js
const tenants = await createTenantRegistry({ path: './schema.lite', migrationsDir: './migrations' })

await tenants.create('acme', { plan: 'pro' })   // DDL or migrations, then registered
await tenants.getOrCreate('globex')
tenants.list()                                  // ['acme', 'globex']

await tenants.query(db => db.order.count())     // → [{ tenantId, result }]
await tenants.query(db => db.order.findMany(), { where: { plan: 'pro' }, concurrency: 16, flatten: true })
// `where` filters on the tenants' meta; `flatten` concatenates row arrays, stamping each row's tenantId
const totals = await tenants.aggregate(db => db.order.count())  // → { total, byTenant }
await tenants.migrate()                         // every tenant, in parallel — needs migrationsDir
await tenants.migrate({ only: ['acme'] })

tenants.meta.get('acme')                        // { plan: 'pro' }
tenants.meta.set('acme', { plan: 'enterprise' })

await tenants.delete('globex')                  // closes, unlinks, deregisters
if (tenants.list().join() !== 'acme' || totals.total !== 0) throw new Error('expected one tenant left and no orders')
```

### The connection pool

**`maxOpen` is how many tenants to keep WARM, not a ceiling on open
connections** (`FJS-D172`). Eviction removes the least recently used from the
pool and does **not** close it, because `get()` hands a client to a request that
holds it across every await it makes and the pool is full again by traffic
rather than by that request finishing. Files are never deleted by eviction.
Concurrent `get()` calls for one cold tenant share a single open — without that,
K simultaneous requests on a deploy restart each ran a full `createClient` and
leaked K-1 sets of handles.

**A lease is what lets an eviction close anything.**

```js
const tenants = await createTenantRegistry({ path: './schema.lite' })
await tenants.create('acme')

const release = tenants.retain('acme')
try   { /* the unit of work */ }
finally { release() }
```

Junction's `withTenantDb` does exactly this for every request, so an app on
Junction gets it without writing a line. A client evicted after its last lease
ended is closed immediately; one still leased stays open until the last holder
lets go; and a client from a bare `get()` was never leased, so it is dropped and
bun's finalizer closes it when nothing references it. Releasing twice is a
no-op, so a `finally` is safe on a path that already released.

`tenants.poolStats()` answers `{ pooled, leased, retired, overflows, maxOpen }`.
`retired` is evicted clients not yet collected — the number `openCount` cannot
report. `overflows` counts evictions where **every** slot was in use, which is
the only condition that means this process's concurrent tenant working set is
larger than `maxOpen`; it warns once.

**`tenants.query` and `aggregate` insert COLD.** A fan-out walks every tenant,
so through a plain LRU an admin dashboard evicts the tenants under live traffic.
Cold entries are the eviction victim before any hot one, within a ring sized to
the fan-out's concurrency (capped at half the pool) — Postgres uses a ring
buffer for sequential scans and MySQL midpoint insertion for the same reason.

### Where a tenant's audit trail lives

A tenant's file holds every **sqlite** database the schema declares, so a
SQLite trail (`database audit { path "./audit.db"  model AuditTrail }`) is a table
inside each tenant's own file and moves with its place, one trail per tenant.

**A fleet-wide trail under `strategy database` has no spelling yet.** The
redirect into the tenant's file applies to every sqlite database, so a trail
declared this way splits per tenant. The word is ruled, `scope global` on the
database block (`FJS-D1295`), and not built (`FJS-3032`). A shared trail is
then one file per place (`FJS-D1727`).

---

## `strategy row` — a tenant column

```lite
tenancy {
  strategy row
  column   workspaceId     // the column that holds the tenant
  claim    workspaceId     // where it lives on the principal (default: the column's name)
}

model Project {
  id          Int    @id
  workspaceId Int
  name        String
}
```

Nothing is passed to `createClient` and no registry exists. Every model that
**declares the column** is scoped, and a caller-scoped client is the whole API:

```js
const db   = await createClient({ path: './schema.lite', db: ':memory:' })
const mine = db.$setAuth({ id: 1, workspaceId: 10 })   // user.workspaceId decides what exists

const made = await mine.project.create({ data: { id: 1, name: 'New' } })   // workspaceId stamped
await db.$setAuth({ id: 2, workspaceId: 20 }).project.create({ data: { id: 2, name: 'Theirs' } })

const rows = await mine.project.findMany()              // only this workspace's rows
if (made.workspaceId !== 10 || rows.length !== 1) throw new Error('expected the stamp and the scope')
```

### What it desugars into, and why

Each scoped model gains two `@@deny` rules and a stamp — the rules you would
otherwise write on every model by hand:

```
@@deny(read, auth().workspaceId == null || workspaceId != auth().workspaceId)
@@deny(update, auth().workspaceId == null || workspaceId != auth().workspaceId)
@@deny(delete, auth().workspaceId == null || workspaceId != auth().workspaceId)
@@deny(create,             auth().workspaceId == null || (workspaceId != null && workspaceId != auth().workspaceId))
workspaceId Int @default(auth().workspaceId)
```

**A deny, never an `@@allow`.** Allows are OR'd within an operation, so adding
one to a model that already declares `@@allow(read, ownerId == auth().id)`
would *widen* its reads to every row in the tenant. Tenancy narrows; `@@deny`
overrides every allow and applies to a model that declares no policy at all.

**Create and read want opposite answers about an absent value.** The create
policy is evaluated before the `@default` stamp is applied, so a create that
omits the column is legitimate — it is about to be filled in. A READ of a row
holding no tenant is not: it belongs to nobody, and it stays invisible to
everyone but `asSystem()`.

Consequences worth stating:

- **Anonymous is not every tenant, it is none of them.** No principal → no
  claim → nothing matches.
- **`asSystem()` means no permission rules, not no scope**, and which of the two
  you get depends on where you reach for it. `db.asSystem()` off the ROOT client
  has no principal, so there is no claim, so nothing is scoped — that is the
  cross-tenant admin tier, and the only thing that can create a tenant's first
  row before anyone belongs to it. `db.$setAuth(user).asSystem()` keeps that
  user's claim: it crosses the gate, `@guarded` and every hand-written policy,
  and it stays inside the tenant it was standing in. That is the client an
  application wants inside a request — a `@@gate(8)` model can be read by
  nothing else, so before this the only client that could read a credential was
  the one that ignored tenancy (`FJS-519`).
- **So reaching for the app-level client inside a request is the wrong reach.**
  `app.data.asSystem()` in a service handler is unscoped by construction,
  because the app client has no principal to take a claim from. The request's
  own client is the one to elevate. A Junction operation that is meant to span
  tenants is a custom method declared `tenant: false`: its `$.db` carries no
  tenant claim, so `$.db.asSystem()` is the unscoped tier there, and only a
  principal holding `<claim>Platform` (`resolveTenancy(...).platform` names it)
  may call it (`FJS-D2320`).
- **A stated wrong tenant is refused by name** (`AccessDeniedError`), not
  written and then hidden.
- **Raw SQL enforces none of it** — `db.sql` requires `asSystem()` once a schema
  declares access rules, and a raw statement is outside every policy.

**A nullable claim column means the row belongs to no tenant — never *every*
tenant.** `workspaceId String?` is legal and scoped like any other, and a row
holding null is reachable through `asSystem()` alone. It is worth stating
because the other reading is the tempting one: a column where null meant
*shared* could not tell a shared row from a stamp that failed to land, so a
leak and a feature would look identical. Sharing is a property of a MODEL and
is declared — `@@tenant(none)`, checked at parse — and a table holding both
kinds is two models wearing one name.

**The DELEGATED form gives the same answer** (`FJS-D141`). A model scoped
through a parent carries one generated deny per scoped parent, and each lets a
null key through — a widget on a board with no server is still the board's
tenant's (`FJS-382`). A row whose EVERY scoping parent is null belongs to no
tenant, so where every scoping relation is optional the desugar adds one more
deny:

```
@@deny(all, doc == null && srv == null)   // generated, "Outside your workspaceId"
```

A tenant cannot read one, create one, or detach a row into one; `asSystem()`
reads it, and a grandchild of one follows it. `verifyTenantIsolation` seeds the
orphan and reports a read by another tenant or a claimless caller as `leaked`.

### Admitted is not a member

The generated deny admits a principal carrying EITHER the tenant claim or its
twin, `<claim>Admitted` (`workspaceIdAdmitted`; `resolveTenancy(...).admission`
names it). A **member** carries the first. A caller **admitted** without being a
member — a guest on the roster, a share-link holder — carries the twin, so the
tenant deny passes them and `workspaceId == auth().workspaceId`, the common
policy, answers false: `auth().workspaceId` is null for them. Widening for a
guest is a rule the app writes, because nothing reads admission as membership
(`FJS-D1100`).

Junction emits the twin from two places: `membershipClaim({ standing: 'role',
guests: ['guest'] })` for a roster row holding a guest standing, and `bearerClaim`
for any grant whose `claims` name the tenant claim. A create by an admitted-only
caller that omits the tenant column is stamped from the twin; a column naming
another tenant is still refused.

### Models that carry no column

They are **not** scoped, and that is sometimes exactly right — a plan table, a
country list, an identity table read across tenants. The parse reports them once
by name:

```
tenancy: 2 model(s) declare no 'workspaceId', hold no relation to a model that
does, and are NOT scoped to a tenant — Plan, Country. Add the column, relate
them to a scoped model, or mark each @@tenant(none) to say it spans tenants on
purpose.
```

Four ways to answer it, and a fifth for a model that has the column:

```
@@tenant(none)                  // spans tenants deliberately — silences the report
@@tenant(column: "accountId")   // scoped, under a column of its own
@@tenant(via: order)            // scoped through one named relation, and only that one
@@tenant(admit: buyerId == auth().id)  // scoped, plus the rows one non-member reads
workspaceId Int                 // declare the column and it is scoped like the rest
```

`db.$tenantPath(accessor)` answers which of these a model got, as the steps from a row to its tenant: `['workspaceId']`, `['accountId']` for a model naming its own column, `['order', 'workspaceId']` through a parent, and `null` where nothing scopes it. Read the column from its last step rather than from `$tenancy.column`, which is the block's alone.

A trail model is an ordinary model, so it is scoped like one: where the trail spans tenants on purpose, the model says `@@tenant(none)`, and without it the parser warns that the model is not scoped to a tenant.

### Scoped through a parent

**A model that holds a foreign key to a scoped one is scoped too, and the rule
is generated.** It is not cross-tenant data — it is the same tenant's data, one
hop away — and the delegation costs it no column of its own:

```
@@deny(read, update, delete, create, !check(<relation>))
```

One deny **per scoped parent**, which is why there is nothing to choose. Denies
are AND'd, so a model with two scoped parents has to satisfy both — the
narrowing answer, and the direction tenancy always takes. `@@tenant(via: rel)`
narrows to a single relation for an app that wants exactly that.

Transitive: a grandchild is scoped once its parent is. A self-relation is
skipped, and so is a parent that is not itself scoped.

`check(rel, 'read')` states the operation rather than inheriting the containing
one — the question is always *is that parent mine*, never *may I create that
parent*, which is what the default would ask on a create.

The report names them:

```
tenancy: 2 model(s) carry no 'workspaceId' and are scoped through a parent —
Deploy (via app), LogLine (via deploy).
```

### A row the tenant and one non-member both read

**`@@tenant(admit: <expression>)` keeps the model scoped and exempts the rows
the expression names from the read, update and delete deny** (`FJS-D1296`). A
marketplace order is the shop's and the buyer's, and the buyer is a member of
no shop. The generated deny admits nobody outside every tenant, and a deny
beats every allow, so no `@@allow` can let the buyer in — only `admit` can:

```lite
tenancy { strategy row  column shopId }

model Order {
  id      Int         @id
  shopId  Int
  buyerId Int
  lines   OrderLine[]
  @@tenant(admit: buyerId == auth().id)
}

model OrderLine {
  id      Int   @id
  orderId Int
  order   Order @relation(fields: [orderId], references: [id])
}
```

The read deny becomes `<tenant test> && !(buyerId == auth().id)`: the shop's
rows plus the buyer's, in every shop. The create deny and the stamp are
untouched, so a buyer cannot create an order naming a shop — checkout writes it
from the shop's side or at `asSystem()`. A child scoped through the model asks
its generated denies, so `OrderLine` reaches the buyer too. Post-update grades
the same rule, so a row a non-member re-points away from themselves is refused.
The admission is the deny's only exemption: what the buyer may then do to the
row is still the model's own `@@allow`. A view cannot take `admit`.

### A `@unique` is not scoped for you

The desugar guards **reads**. A `@unique` guards **writes**, and it is taken by
the same block — the tenant column is **prepended**, so this builds
`UNIQUE (workspaceId, slug)`:

```lite
model Post {
  id          Int    @id
  workspaceId Int
  slug        String @unique      // ← UNIQUE (workspaceId, slug)
}
```

A model naming its own column with `@@tenant(column: "accountId")` is led by
that one: `UNIQUE (accountId, slug)`.

It used to be reported and left alone, and the second cost was the sharper one:
tenants collided on values that should be theirs alone — a slug, an email, an
SKU, an order number — and the refusal carried the value, telling the second
tenant that a row they may not read exists. That is exactly what
`docs/access-control.md` says a refusal must never do. Reporting it was also
unanswerable from the place it is usually declared: a schema **fragment** a
package ships cannot name your tenant column, so neither the package nor the app
could fix the index by editing anything (`FJS-1159`).

The rewrite is **skipped where it is already right**, and the test is
**transitive**: a unique is per-tenant if its columns carry the tenant column
**or** a key reaching a model that is itself scoped. Both of these are untouched —

```lite
tenancy { strategy row  column workspaceId }

model Post {
  id          Int    @id
  workspaceId Int
  slug        String
  @@unique([workspaceId, slug])     // names the column
}

model Server { id Int @id  workspaceId Int  volumes Volume[] }

model Volume {
  id       Int    @id
  serverId Int
  server   Server @relation(fields: [serverId], references: [id])
  name     String
  @@unique([serverId, name])        // a Server is scoped, so a Volume is
}
```

— and so is a grandchild, because the check reads the same scoping fixpoint the
delegation above is built on.

Where the global reading is the one you meant — a credential looked up **by** its
value, before anybody knows whose it is; a public subdomain — say so:

```lite
tenancy { strategy row  column workspaceId }

model Credential {
  id          Int    @id
  workspaceId Int
  token       String @unique(global)
}

model Site {
  id          Int    @id
  workspaceId Int
  hostname    String
  @@unique([hostname], global: true)
}
```

That is the opt-out, and it is the only thing that keeps a constraint
installation-wide on a scoped model.

**Two things the rewrite does not do.** A model scoped through a **parent**
carries no tenant column of its own, and which parent to scope by is not
decidable — a model may have two — so those are still reported, with the same
three ways out. And the column is prepended to the **declaration**, which means a
field-level `@unique` is lifted to a table constraint: `db/ddl.snapshot.sql` is
where the result is readable. An `upsertMany({ conflictTarget })` naming the
declared columns alone is led with the tenant column, so it reaches the scoped
index; a target of a `@unique(global)` is taken as written.

---

## How a request names its tenant

```
resolve subdomain              // acme.example.com  → 'acme'
resolve header("X-Tenant-Id")  // the header's value
resolve claim(workspaceId)     // a field on the principal
```

**`resolve` belongs to `strategy database` and is refused under `strategy row`**
(`FJS-D360`). The tenant registry is the only thing that reads it, and it exists
only under `database`; a row app's tenant is a CLAIM on the principal, and where
a request names it — a header, a query key, the session, tried in whatever
order the app wants — is the app resolver's `tenantFrom`, a function
(`createApp({ principal: membershipClaim({ tenantFrom, … }) })`). A declared
`resolve` there would be a transport rule that looks enforced and routes nothing.

`strategy database` has **no default**: which of a host, a header and a claim
names the tenant is a deployment fact nothing can infer, and guessing would
route every request at one tenant in silence.

Applied in one place — `registry.tenantFor({ host, headers, principal })` — so
the API realm asks rather than re-reading the declaration:

```js fragment
import { createApp } from '@frontierjs/junction'

const app = createApp({ tenants })     // instead of createApp({ db })
```

Junction then resolves a tenant per call and puts that tenant's caller-scoped
client on `$.db`. Work with no request behind it (a job, a scheduled
sweep) names its tenant explicitly:

```js fragment
await app.service('orders').find({}, { locals: { tenantId: 'acme' } })
```

`db` and `tenants` are alternatives, not a pair — one `$.db` cannot be
assigned by two hooks.

Under `strategy row` there is nothing to swap, so `createApp({ db })` is
unchanged. What Junction adds there is a refusal: a **signed-in** caller whose
principal carries no claim, calling a scoped service, gets a 401 naming the
claim instead of an empty list with a 200. Anonymous is left to the gate.

---

## Reading the declaration yourself

```js
import { resolveTenancy, parseFile } from '@frontierjs/litestone'

db.$tenancy          // on every flavor of client — root, $setAuth, asSystem, $scopedBy
// tenants.tenancy   — the same, off a registry (strategy database)
// tenants.tenantFor({ host, headers, principal })

const declared = resolveTenancy(parseFile('./schema.lite').schema, { schemaPath: './schema.lite' })
if (declared.strategy !== 'row' || db.$tenancy.column !== 'workspaceId') throw new Error('one declaration, read two ways')
```

`null` when the schema declares no tenancy.

---

## CLI

```bash
litestone tenant list
litestone tenant create <id>
litestone tenant info <id>
litestone tenant delete <id>
litestone tenant migrate [--only=acme,beta] [--concurrency=8]
```

All of it reads the block. `--dir` / `--registry` and a `tenants:` key in
`litestone.config.js` still override, in that order: **flag, then config, then
the schema, then the default**. Run against a `strategy row` schema, the
commands refuse by name rather than creating files nothing will read.

Studio's tenant switcher opens the same directory the CLI writes to, for the
same reason.
