# Access Control

This is the mechanics of the Warden, the access system. [warden.md](warden.md) is the map of it: the layers in order, and how they fit together. This file covers each layer in turn: row policies (`@@allow`/`@@deny`), field policies, the gate, capabilities, and how they combine.

## Row-level policies

`@@allow` and `@@deny` compile to SQL `WHERE` injections — filtering happens inside SQLite, not in JS. No rows are ever fetched and filtered in memory.

**Why SQL and not JavaScript?**

Most ORMs that have access control implement it as a JS filter: fetch the rows, check each one in the app layer. This has a critical failure mode — if you forget to apply the filter, you expose data. The filter is opt-in and can be skipped by accident.

Litestone's policies are structural. Once a policy is declared on a model, it is injected into every query automatically. There is no path to unfiltered data except `asSystem()`, which is always explicit. The only way to bypass it is intentional.

As a concrete example: `@@allow(read, accountId == auth().accountId)` compiles to:

```sql
WHERE "accountId" = ? -- bound to ctx.auth.accountId
```

That clause is part of every `SELECT`, `UPDATE`, and `DELETE` that touches this model from a scoped client. It cannot be forgotten.

```lite
model User { id Int @id  accountId Int  @@auth }   // the claims a policy may read come from here

model Post {
  id        Int  @id
  accountId Int
  ownerId   Int  @default(auth().id)
  status    String     @default("draft")
  title     String

  @@allow(read,   status == 'published' || accountId == auth().accountId)
  @@allow(create, auth() != null)
  @@allow(update, ownerId == auth().id)
  @@deny(delete,  status == 'published')   // published posts can never be deleted
}
```

Rules:
- No `@@allow` for an operation → unrestricted
- First `@@allow` makes the operation deny-by-default
- `@@deny` always wins over `@@allow`
- Multiple `@@allow` on same op → OR'd together
- Custom error messages: `@@allow(update, expr, "You can only edit your own posts")`

### Policy expressions

```
auth()                — the caller's id: `ownerId == auth()` is `ownerId == auth().id`
auth().field          — field on auth object (e.g. auth().id, auth().role)
auth().level          — the gate's grade for THIS model, getLevel(auth, model); on no principal
auth().userType       — the caller's KIND: 'user' · 'bot' · 'peer' · 'service'. The gate grades a
                        machine like a person, so `auth().userType == 'user'` is how a rule says
                        "people only" (FJS-D2228); a principal stating no kind reads it as null
auth() != null        — the caller has an id. A caller holding claims and no id (a `bearer`
                        claim's holder) is null here and is named by its claim instead:
                        `auth().contactId != null` (FJS-D2560)
now()                 — current UTC timestamp, ONE instant per evaluation
check(field)          — delegates to the related model's policy for THIS rule's operation
check(field, 'read')  — delegates to the related model's read policy, whatever the rule's operation
check(field, 'update') — the same, for any operation: read · create · update · post-update · delete
!check(field, 'update') — the delegation negated; legal in a @@deny, and in a field @allow(write, …)
relation.column       — a column ONE relation away (to-one only)
field == value        field != value  field > value  field >= value  field < value  field <= value
value in list         membership — the list is always the RIGHT operand
cond ? a : b          a value chosen by a condition — see below
expr1 && expr2        expr1 || expr2  !expr
```

### Encryption keys, and rotating one

Every stored value names the key that wrote it — `v2.<kid>.<payload>`, where the
kid is a truncated HMAC of the key: it identifies a key without being one, so it
is safe in a column, a log line and an error.

```js
const db = await createClient({
  path:                   './schema.lite',
  db:                     ':memory:',
  encryptionKey:           process.env.ENCRYPTION_KEY     ?? 'b'.repeat(64),    // 64 hex chars
  previousEncryptionKeys: [process.env.ENCRYPTION_KEY_OLD ?? 'a'.repeat(64)],   // read-only
})
```

`previousEncryptionKeys` is what makes a rotation safe rather than a cliff.
`$rotateKey` runs **one transaction per database**, so a crash between two
commits leaves a schema in two keys — with both keys held that state is readable
and the rotation resumable, because running it again re-encrypts what is left
and costs a write on what is already done.

A value that cannot be decrypted **raises** rather than reading as `null`:

```
Secret.ssn: Cannot decrypt: the value names key '59514c9d' and this client holds
'bd16940a'. A key that has been rotated away from is passed as
previousEncryptionKeys: ['<hex>'].
```

The one exception is `@secret(rotate: false)`, which is a loss the schema
declares and `$rotateKey` makes you acknowledge by name — that column reads as
empty instead, because raising would make the whole row unreadable to punish a
column you already gave up. It stays readable for as long as the old key is on
the ring.

**A caller cannot send a value that merely looks encrypted.** A payload naming a
column `@encrypted` or `@hashed` with a ciphertext-shaped string is refused —
a caller never legitimately holds one, since a non-system read strips or
decrypts. A system write may carry one, which is the re-save and the restore
path, and it is skipped only where it actually verifies.

### What `auth().x` may name

A claim is checked at startup like any other identifier, and an unknown one is
refused by name:

```
Note: 'isStff' is not a claim the principal carries — in @@allow/@@deny
'auth().isStff == true'.
  Claims: activatedAt, capabilities, id, isAdmin, isOwner, isStaff (@@auth User),
          isSystemAdmin, level, role, userType, verifiedAt
  A claim that is on no row is declared in the schema — a top-level `claim isStff`.
  The app still resolves the VALUE per request.
```

It matters because a misspelling is not inert. An absent claim is `NULL`, and
`NOT (NULL = 1)` excludes **every** caller while the create path's `null ===
true` excluded **none** — so one typo was a lockout on read and an open door on
create, and the side that refused read exactly like a policy doing its job.

The set has six sources:

| | |
| --- | --- |
| **the framework's ten** | `id`, `capabilities` and `userType` (the caller's kind), the six the default gate resolver grades a caller by — `role`, `isAdmin`, `isOwner`, `isSystemAdmin`, `verifiedAt`, `activatedAt` — and `level`, the grade itself. A standing is not a column: an app whose ladder tops out at `isAdmin` has no such field on `User`, because auth puts it on the session |
| **the `@@auth` model's columns** | whatever your app carries onto the session out of its own principal row — `isStaff`, `plan` |
| **`tenancy { claim }`** | the tenant claim, named by the tenancy block |
| **a top-level `claim`** | a claim resolved PER REQUEST — a cart token, an impersonation. It is on no row, so nothing can derive it: the schema names it, the app resolves the value |
| **`claim … from <Model>(<subject>)`** | a claim on a row POINTING AT the caller — the employee record, the customer record. The schema names it and says where it is, and the value is read per request with nothing written in the app |
| **`createClient({ claims: [...] })`** | the same statement made in code, for a claim an app adds to a schema it does not own |

```
claim cartToken            // read by `@@allow(read, token == auth().cartToken)`
claim contactId bearer     // carried by a link or widget holder the app mints
```

**`bearer` says who carries the claim**: a principal the app mints for someone
with no account — a link holder, a chat widget's visitor — which grades at
STRANGER(0). `litestone advise` reads it to say when every `@@allow` for an
operation reads only such claims under a gate above 0, so the gate refuses the
one caller the rule admits. A bare `claim` may be a signed-in member's, emitted
by a `membershipClaim` resolver advise cannot see, and is never graded that way
(`FJS-D1134`). A claim read off a row is a signed-in caller's, so `from` and
`bearer` together are refused.

### A claim that lives on another row

```
claim employeeId from Employee(userId)            // the row's primary key
claim siteId     from Employee(userId).siteId     // another column of it

model Shift {
  …
  @@allow(read, siteId == auth().siteId)
}
```

A role a person holds is usually a ROW, not a column of `User` — an `Employee`, a
`Customer`, a `Member` — and the fact a policy needs about the caller is on it.
`from` says which row: the one whose `<subject>` is the caller's id. Junction
reads it on every request, as the system, before the app's own `principal:`
resolver runs, so that resolver sees it too. **Every request, never at sign-in**:
a value fixed on the session goes on answering after the row moved, and a
manager moved to another site keeps reading the old one with nothing said.

Refused at parse, because each would resolve to the WRONG value rather than to
none: a subject that is not a key to the `@@auth` model, a subject that is not
unique (one caller, two rows), a subject unique only per tenant (that claim
depends on which tenant the request names — `membershipClaim` is the resolver
for it, and a person with several rows where the request names which, a teacher in
one course and a student in another, is the same resolver with `scope` and
`scopeFrom` over a bare `claim`), a column that is not one stored value, and a protected column, since a
claim is copied onto every principal. A name that is one of the framework's is
refused when the client is built. **A caller with no such row holds `null`** —
not refused, because a signed-in customer who is not an employee is a legitimate
caller — and a null claim denies in both policy interpreters. A resolver that
answers a claim the schema reads off a row is refused by name: one claim, one
origin.

`db.$claimsFor(principal)` is the read, on every flavor of client, for a tool
or a test that holds a client and not an app.

**Declare it in the schema rather than only at `createClient`.** A tool that has
the file and not the app — `litestone studio`, `litestone repl`, `fli auth:*` —
builds a client off `schema.lite` alone and cannot see your call, so a claim
named only there made every one of those tools refuse a schema that was correct
(`FJS-772`). The name is the schema's; the value stays the app's.

A claim declared and read by no policy is reported by `litestone advise` — the
other direction is a startup refusal, so this is the half that can go silent
after a rename.

**It grades only when there is a set to grade against.** A schema declaring no
`@@auth` and a client passing no `claims` have said nothing, so nothing is
refused — and that is announced once rather than assumed:

```
[litestone] auth().isStaff is not graded: this schema declares no @@auth model and
createClient() was passed no claims. …
```

Mark your principal model `@@auth` to switch it on, or declare a `claim`. Either
one is a statement about what the principal carries, and so is `claims: []` — the framework's ten and nothing else — where leaving the option
off is silence.

### An absent claim is UNKNOWN, in both halves

Read, update and delete compile to SQL; create and post-update evaluate the same
expression in JS. They agree about a claim the caller does not carry, and the
answer is SQL's:

| | |
| --- | --- |
| `auth().x == 'y'` with `x` absent | **UNKNOWN** — not `false` |
| `!(auth().x == 'y')` with `x` absent | **UNKNOWN** — `NOT` of unknown is unknown, not true |
| `auth().x in ['a','b']` with `x` absent | **UNKNOWN** |
| `auth().x == null` | a **boolean** — this is how the language spells `IS NULL` |

An `@@allow` holds only on TRUE, and an `@@deny` fires on TRUE **and on
UNKNOWN** — which is the one rule `(allows) AND NOT (denies)` already implies,
since a WHERE that is NULL keeps no row. So a deny naming a claim an anonymous
caller does not carry refuses them, on every verb.

`auth().x == null` is the way to write *the caller carries no such claim*, and it
is exempt for the same reason SQL spells `IS NULL` differently. The same
exemption applies to a column: `ownerId == null` compiles to `ownerId IS NULL`.

### `cond ? a : b`

Binds looser than `||` and is **right-associative**, so `a ? x : b ? y : z`
nests into the else — which is how a four-value ladder is written without a
CASE keyword:

```
@@scope(urgent, priority > 8 ? true : priority > 5 ? status == 'open' : false)
@@allow(create, priority > 8 ? auth().isAdmin == true : auth() != null)
```

A parenthesized group is an operand on **either** side of a comparison, so a
ternary can choose the value being compared against:

```
@@allow(read, ownerId == (status == 'open' ? auth().id : auth().adminId))
```

This is where the language stops being predicate-only and starts producing
**values**, so it carries two obligations, both met:

- It lands in **both** compilers — `CASE WHEN … THEN … ELSE … END` in the SQL
  half, `?:` in the JS half. A form in one and not the other is the shape that
  let `field == null` allow a row on create that then read as hidden.
- `verifyRowPolicies` grades one against the other over it, with rows on both
  sides of the condition.

### Arithmetic — `+ - *` and `round()`

An operand may be a sum: `*` binds tighter than `+ -`, and both bind tighter
than a comparison (`FJS-D1107`). A ratio between two counts is cross-multiplied
rather than divided, because there is no `/`:

```
@@scope(underRatio, adults * ratioAttendees < enrolled * ratioAdults)
@@allow(create, round(price * qty * 0.01) <= auth().limit)
```

Each operand is an `Int` or `Float` column, a number, a claim or another sum. A
String, Boolean, array or encoded column is refused at startup by name, because
SQLite would answer anyway — `'abc' * 2` is 0. A null operand makes the sum
null, which a comparison then reads as UNKNOWN. `round()` is SQLite's: half away
from zero, so `round(2.5)` is 3 and `round(-2.5)` is -3.

### `in` — a list on one side

The grammar compared scalars, so *this row is visible to these principals* — an
audience held on the row — could not be said at the Data boundary at all and had
to become a service where-clause, which is what `@@allow` exists to prevent: a
forgotten filter is an exposure.

**The list is always on the right**, which is what makes one operator enough for
all three shapes:

```
model Doc {
  memberIds Int[]
  ownerId   Int
  status    String

  @@allow(read,   auth().id in memberIds)          // the row holds the list
  @@allow(delete, ownerId in auth().ownedIds)      // the principal holds it
  @@allow(update, status in ['draft', 'review'])   // written literally
}
```

An array column compiles to `EXISTS (SELECT 1 FROM json_each("memberIds") WHERE
value = ?)` — the same SQL `where: { memberIds: { has: … } }` produces, so
membership has one definition. The other two compile to `IN (?, …)`. **An empty
list admits nothing** and is answered before any SQL is built, because `IN ()`
is a syntax error.

A list the caller does not hold is not an empty one. With no `ownedIds` on the
principal the answer is UNKNOWN, so an `@@allow` admits nobody and a `@@deny`
refuses. Where a missing list means *none*, say so:
`auth().blockedIds != null && ownerId in auth().blockedIds`.

A literal list also replaces the shape that had to be written as
`status == 'draft' || status == 'review'`.

**What the schema can decide is decided at startup**, naming the model and
quoting the expression back, because a wrong policy is an empty screen with a
200 rather than an error:

- the right operand is not an array field, or is not a field at all
- the left operand is an array — overlap between two lists is not expressible
- both operands name a column on the same row
- the list column is `@encrypted`/`@hashed`/`@secret`, so it holds an encoding
  rather than its members

It lands in **both** compilers — `compileSql` for the WHERE and `evalJs` for
`create` — because a form in only one is `FJS-195` repeating: a row that create
allows and read then hides. `verifyRowPolicies` grades one against the other.

### Comparing an encrypted column

A predicate over an encoded column encodes its operand the same way the column
was encoded, which is the rewrite a `where` gets — so a `@hashed` or
`@encrypted(deterministic: true)` column is comparable in a policy:

```
model Doc {
  owner String @hashed
  @@allow(read, owner == auth().email)
}
```

Plain `@encrypted` is not: a random IV means the same value stores different
bytes on every write, so no operand can be encoded to match it. That, a
comparison other than `==` / `!=`, and a column compared against another column
are all refused when the client is built rather than compiling to a predicate no
row satisfies — see [filtering.md](filtering.md) § An encoded column inside a
policy for the table and the `create` / `post-update` exceptions.

### `now()` and the clock

`now()` resolves **once per policy evaluation**, not once per occurrence — so
`@@allow(read, startAt < now() && now() < endAt)` compares both sides against
the same instant. Without that a query has no single "as of" moment and can
return a row satisfying a contradiction, which matters far more for a report
than for an access check.

The clock is injectable:

```js
const db = await createClient({ path: './schema.lite', db: ':memory:', now: () => new Date('2026-01-01T00:00:00Z') })
```

`now` takes a function returning a `Date` or an ISO string; absent, it is the
wall clock. It reaches both halves of the policy compiler — the WHERE and the
JS evaluator a `create` policy uses — and `@@softDelete`'s stamp.

**It does not reach every timestamp litestone writes.** `@default(now())` is a column DEFAULT and `@updatedAt` is an AFTER
UPDATE trigger, and both are `strftime('%Y-%m-%dT%H:%M:%fZ','now')` — SQLite's
own clock, which no JS injection can move (`FJS-531`). A test that needs a row
to be old states its timestamp on the write; a column default only applies to a
column the write omits. `createTestEnv`'s `env.clock` is the movable form of
this option and carries the same caveat.

**SQLite's own clock is refused in a `$raw` predicate.** `datetime('now')`
answers `2026-08-13 07:38:31` — a space, no milliseconds, no `Z` — while
litestone stores `2026-08-13T07:38:31.984Z`. The comparison is string-wise and
`'T'` sorts after a space, so `dueAt < datetime('now')` was right for rows from
earlier days and silently wrong for rows from today (`FJS-226`). Write
`sql\`dueAt < ${now()}\`` instead, or the structured form
`{ dueAt: { lt: new Date().toISOString() } }`.

`now()` and this `now` are **different clocks**, deliberately. The one here is
the request's instant, resolved once and injectable for a test. `now()` in a
`$raw` is SQLite's, fixed for the duration of one statement — which is what lets
two occurrences in one predicate agree, and what puts it out of reach of
`createClient({ now })`. A test that needs a frozen instant in a raw predicate
binds its own ISO string.

### A create policy is answered against the PAYLOAD

`read`, `update` and `delete` compile the predicate to a WHERE and let SQLite
answer it. `create` cannot — there is no row yet — so the same predicate is
evaluated in JS against the data as written, which is the whole reason the two
halves exist and the reason they can disagree.

One consequence is worth stating on its own: **a column SQLite computes from the
row is not in a payload**, so naming one in a create policy compares against
`undefined`.

```
model Doc {
  qty Int?
  big Boolean? @derived(qty > 5)

  @@allow(read,   big == true)   // fine — SQL answers it
  @@allow(create, big == true)   // refused at build: nobody could ever create one
}
```

`@derived`, `@generated` and `@from` are refused at `createClient`, with the fix
in the message: write the predicate over the columns the value is computed from,
and leave the read policy naming it. `@computed` and `@transient` are refused
too, for a different reason — they are not columns at all, so the *read* half is
broken as well.

`@system` is not in that set. It reaches the payload through `system: ['col']`
on the call, so a create policy naming one is answerable.

### An `update` policy grades the row as it IS

`update` compiles to a WHERE, so it asks about the row before the write. A rule
that reads a parent therefore reads the parent the row is *leaving*: a PATCH
moving `collectionId` into somebody else's collection passes
`collection.ownerId == auth().id`, because the old collection is the caller's.
`create` refuses the same move for a new row, which is why the hole is easy to
miss. `post-update` is the operation that grades the row as it WOULD BE, inside
the transaction, and rolls the write back when it refuses.

```
model Bookmark {
  ownerId      Int
  collectionId Int?
  collection   Collection? @relation(fields: [collectionId], references: [id])

  @@allow(create,      collection.ownerId == auth().id)
  @@allow(update,      ownerId == auth().id)
  @@allow(postUpdate, collection.ownerId == auth().id)   // without this line the move is admitted
}
```

`'all'` includes `post-update`; `'update'` and `'write'` do not. Generated
tenancy denies already carry it. `litestone advise` warns on a model whose
`create` or `update` policy reads a parent through a key a caller may write and
which declares no `post-update` allow
(`write-policy-reads-a-parent-without-post-update`); an `@immutable` or `@system`
key cannot be moved and is exempt.

### Applying policies

```js
// Scope client to a user — policies apply to all queries
const userDb = db.$setAuth({ id: 1, accountId: 1 })

await userDb.post.create({ data: { accountId: 1, title: 'Mine' } })   // checked against @@allow(create, ...)
await db.asSystem().post.create({ data: { id: 2, accountId: 2, ownerId: 9, title: 'Theirs' } })
const posts = await userDb.post.findMany()   // only returns allowed posts

// Bypass all policies
const all = await db.asSystem().post.findMany()
if (posts.length !== 1 || all.length !== 2) throw new Error('expected one post scoped, two as the system')
```

### Reaching a model through a filter or a sort

`where: { team: { is: { … } } }` and `orderBy: { team: { … } }` read Team, so its
row policy narrows them and its `@@gate` refuses them, exactly as below.
[Filtering § What the caller may not read](filtering.md#what-the-caller-may-not-read).

### Reaching a model through `include`

A relation is a read of the model it points at, and every rule that model
declares applies there too — the row policy filters the children, `_count`
counts only what the caller may read, `@guarded` and field `@allow` withhold
columns, and a `@@gate` the caller does not clear **refuses the query** rather
than answering an empty list (a gate is per model: *no rows* and *not for you*
are different answers).

```lite
model User    { id Int @id  accountId Int  role String?  @@auth  @@gate(0) }
model Team    { id Int @id  secrets Vault[]  @@gate(0) }
model Vault   { id Int @id  teamId Int  team Team @relation(fields: [teamId], references: [id])  @@gate(7) }
model Account { id Int @id  posts Post[]  @@gate(0) }
model Post {
  id        Int     @id
  accountId Int
  account   Account @relation(fields: [accountId], references: [id])
  title     String
  @@allow(read, accountId == auth().accountId)
}
```

```js
const sys    = db.asSystem()
const userDb = db.$setAuth({ id: 1, accountId: 1, role: 'user' })   // level 4
await sys.team.create({ data: { id: 1 } })
for (const accountId of [1, 2]) {
  await sys.account.create({ data: { id: accountId } })
  await sys.post.create({ data: { id: accountId, accountId, title: `post ${accountId}` } })
}

// Vault is @@gate(7); the caller is level 4
try {
  await userDb.team.findMany({ include: { secrets: true } })
  throw new Error('expected the gate to refuse the query')
} catch (e) {
  if (e.name !== 'AccessDeniedError') throw e
}
// AccessDeniedError: "Vault.read" requires level 7, user has level 4

// Post is @@allow(read, accountId == auth().accountId)
const accounts = await userDb.account.findMany({ include: { posts: true } })
// each account carries only the posts this caller may read
if (accounts[0].posts.length !== 1 || accounts[1].posts.length !== 0) throw new Error('the include is filtered by the child policy')
```

The gate is checked before the query runs, so it names the model it refused.
`asSystem()` bypasses all of it, here as everywhere.

### Delegating to another model — `check(field)`

`check(parent)` says *whatever the parent's policy decides, decide that here*.
It compiles to a correlated `EXISTS` over the parent's table, so it is exact and
it costs one subquery; an **absent** foreign key allows, in SQL and in JS alike.

```lite
model User { id Int @id  @@auth }
model App  { id Int @id  ownerId Int  deploys Deploy[]  @@allow(read, ownerId == auth().id) }

model Deploy {
  id    Int @id
  app   App @relation(fields: [appId], references: [id])
  appId Int
  @@allow(read, check(app))            // readable if the app is
  @@allow(update, check(app, 'read'))  // updatable by anyone who may READ the app
}
```

**A bare `check(parent)` asks the parent the rule's own operation.** In a read
rule that is read; in `@@allow(create, check(inbox))` it is *may this caller
create an inbox*, which is almost never what a child's write rule means. Chained
through two models it climbs to whoever may write the root, so the child is
writable by admins only. Write `check(inbox, 'read')` for *a member of it*, and
name the write operation when the inherited question is the one meant.
`litestone advise` warns on every bare `check()` in a rule that is not read-only
(`check-without-an-operation-in-a-write-rule`).

It compiles **the parent's row policy and nothing else**, which is the one thing
about it worth knowing, because the section above sets the opposite expectation:
an `include` refuses on the parent's `@@gate`, and a delegation cannot see one.
A gate and a capability grid are enforced a tier above, where no compiled
predicate reaches, so a parent held **only** by a gate delegates as *no
restriction at all* — `createClient` warns, naming the model, the operation and
what the parent is actually protected by.

```lite
model Vault { id Int @id  docs Doc[]  @@gate(7) }        // ← no row policy
model Doc   { id Int @id  vaultId Int  vault Vault @relation(fields: [vaultId], references: [id])  @@allow(read, check(vault)) }
// [litestone] Doc: @@allow/@@deny(read, check(vault)) delegates to Vault, whose protection
// for 'read' is a @@gate and no row policy ... places no restriction at all on Doc
```

Give the parent an `@@allow` for that operation, or say what the child requires
in its own terms.

**The delegation is an expression, so it goes where an expression goes.** It
takes any operation (`check(org, 'update')`), a `!` in front of it, and a seat in
a field's `@allow(write, …)` as well as in a model rule:

```lite
model User { id Int @id  @@auth }
model Org  { id Int @id  ownerId Int  items Item[]
  @@allow(read, true)
  @@allow(update, ownerId == auth().id)
}

model Item {
  id     Int     @id
  orgId  Int
  org    Org     @relation(fields: [orgId], references: [id])
  title  String?
  secret String? @allow(write, check(org, 'update'))      // only whoever may update the org may write it
  @@allow(read,   check(org, 'read'))
  @@allow(update, true)
  @@deny(postUpdate, !check(org, 'update'))              // no edit leaves a row its caller could not edit
}
```

A field `@allow(write, check(…))` is graded against the STORED row, like any
write predicate, so the org it asks about is the one the row is in now, never one
the payload names. `check(org, 'update')` is written for the parent's `update`
policy and `!check(org, 'update')` is exactly its complement: a parent with no
`update` policy admits, so the negation never fires and the `@@deny` denies
nothing. `litestone advise`
raises nothing on either form (`test/policy-delegation.test.ts`, *an operation
named in a check()*).

**A cycle is refused at startup.** Two models delegating to each other — or a
self-relation delegating to its own parent — re-enter a model already on the
path, which compiles to a predicate no row satisfies. That fails closed, which
is the right direction and is not an answer: the rule then admits only rows
whose foreign key is `NULL`, so a comment thread reads its roots and nothing
under them, and a mutual pair reads nothing at all. Both are data-dependent, so
they look like a filter working. `createClient` names where the loop closed.

A self-relation has no way to express *readable if its parent is* — there is no
recursion in a compiled predicate — so the answer there is a column every row
carries, compared directly.

### Naming a column one relation away — `relation.column`

A policy may name a column on the model this one belongs to, written as a path.

```lite
model User  { id Int @id  @@auth }
model Order { id String @id  userId Int  lines OrderLine[] }

model OrderLine {
  id      Int    @id
  order   Order  @relation(fields: [orderId], references: [id])
  orderId String
  @@allow(read, order.userId == auth().id)   // the lines of my own orders
}
```

Before this the shape had nowhere to live but a **copy** of the id on the child,
kept in step by whichever transaction wrote both — a second origin for one fact,
where nothing declares the two are the same fact and the failure when they
diverge is a row readable by the wrong person (`FJS-D1027`). The relation's key
is known at compile time, so the join is derivable and the copy was a
restatement.

It compiles to a correlated **scalar subquery** and reaches the parent by its
referenced key, so the plan is a key lookup rather than a scan per row. On
`create` — where there is no `WHERE` to correlate against — the row is looked up
through the foreign key in the payload, the way `check()` is.

**An absent parent is an absent VALUE**, and that is the one place this differs
from `check()`. A missing foreign key **allows** under `check(parent)`, because
a row naming no parent is not a row naming somebody else's; a path yields a
value, so a missing parent is `NULL`, an `@@allow` keeps no row and an `@@deny`
fires. Both compilers answer that identically, and a scalar subquery over no row
is `NULL` for free.

**Two hops** (`FJS-D1027`). A path may cross two to-one relations —
`@@allow(read, order.customer.userId == auth().id)` — and a `.some(…)` may follow
up to two (below). A third hop is a parse error naming the bound, because each is
a join the author cannot see, per policy, per query — and a policy that is slow
is a policy an app routes around, which is how the copy comes back wearing a
service method. Each hop is a key lookup. On create, a parent or grandparent the
caller cannot read answers as missing (`FJS-1712`). Where the row being created
is what opens that parent — the first member of a team whose read admits
members — the create rule is graded on the parent as it stood BEFORE the row:
its stored columns, and `check(parent, 'read')` as it answered then. The row is
not counted, so it cannot admit itself, and a rule that held only while the
parent read as missing refuses (`FJS-4521`). A hop does not skip a
soft-deleted parent, and does not need to: a delete is refused while a child
still names the parent, or it cascades to the child, or it clears the key. To
revoke access, remove the membership row the `.some(…)` tests.

Refused at startup, each naming the column:

| Written | Why |
| --- | --- |
| `docs.id == …` | a to-many. *Any child matches* is a different question, written `docs.some(…)` — below |
| `owner.usrId == …` | not a field on the target model — the message lists the target's fields, not this one's |
| `owner.tag == …` where `tag` is `@computed`/`@transient` | no column to correlate on |
| `owner.tok == …` where `tok` is `@encrypted`/`@hashed`/`@secret` | the column holds an encoding, so the comparison would match nothing — an empty screen with a 200 |
| `auth().id in owner.userId` | `in` takes a list on the right, and the target column is a scalar |
| `@derived(owner.vip == true)` | a derived field is one value for the row; use `@from(owner, vip)` |
| `@@index([qty], where: owner.vip == true)` | an index predicate reads the row it is about and nothing else |

**`verifyRowPolicies` reports a crossed policy as not-graded**, by name, the same
as `check()`. The grader makes one row and what admits it is on another, so
*skipped* and *graded, and every row landed on one side* would otherwise read
identically from the summary while only one of them is a broken policy.

### Any row of a to-many — `relation.some(condition)`

*The caller is one of this row's members* is a question about the CHILD rows:
does any of them match.

```lite
model User { id Int @id  @@auth }

model Team {
  id      Int          @id
  private Boolean      @default(false)
  members TeamMember[]
  @@allow(read, private == false || members.some(userId == auth().id))
}
model TeamMember { id Int @id  teamId Int  team Team @relation(fields: [teamId], references: [id])  userId Int  @@index([teamId]) }

model Lens {
  id      Int     @id
  ownerId Int
  grants  Grant[]
  @@allow(read, ownerId == auth().id || grants.some(granteeId == auth().id && status == 'active'))
}
model Grant { id Int @id  lensId Int  lens Lens @relation(fields: [lensId], references: [id])  granteeId Int  status String  @@index([lensId]) }
```

Without it the rule had two homes, and both are copies. A principal resolver
filled a `claim teamIds` per request, so a job, a seed and `fli db:repl` graded
against a list they had to recompute. A `readerIds String[] @system` on the
parent was kept by the one service that moved it, so a revoke made on the model
left the grantee reading (`FJS-1291`). Here the membership row is the only
origin: revoke it, soft-delete it or stamp it, and the next read and the next
broadcast frame both see the change (`FJS-D566`).

It is the query `where`'s `{ members: { some: … } }` under the same word, and
it compiles to the same correlated `EXISTS`: the children are reached through
their foreign key, and **a soft-deleted child is not one of the relation's
rows**. On `create` there is no child yet, so the test is false and a create
rule that needs a member refuses. The JS half runs the same `EXISTS` with the
parent's key bound, which is how `$readAs` grades a broadcast against the live
membership row rather than a snapshot.

**Index the child's foreign key.** The `EXISTS` looks children up by it, and
SQLite indexes no foreign key on its own. Unindexed, every parent row read builds
a throwaway index. `litestone advise` names the column (`foreign-key-without-index`).

**After up to two to-one hops**: `@@allow(update, organization.memberships.some(userId
== auth().id && role == 'finance'))`, or `phoneNumber.org.members.some(userId ==
this.userId)`. **Inside the parentheses a name is a column of the CHILD**, and
`.some(…)` ends the chain. **`this.col` is a column of the row the rule is declared
on** (`FJS-D1027`) — *no reviewer is the author* compares a child with its own
parent, so it crosses nothing. The `EXISTS` reads it off the outer row; the JS
half reads the stored parent by the key it already binds, or, past a hop, the row
in hand.

```lite
model User { id Int @id  @@auth }

model PullRequest {
  id       Int      @id
  authorId Int
  reviews  Review[]
  @@allow(update, reviews.some(approved == true && reviewerId != this.authorId))
}
model Review { id Int @id  pullRequestId Int  pullRequest PullRequest @relation(fields: [pullRequestId], references: [id])  reviewerId Int  approved Boolean  @@index([pullRequestId]) }
```

`this.col` is refused outside a `.some(…)`, where the bare name already says it,
and so are `this.rel.col`, a column with no storage, an `@encrypted`, `@hashed`
or `@secret` column on either side, and `this.col in <child array>`.

**`.every(…)` and `.none(…)` are the `where`'s other two words** (`FJS-D566`),
and everything above holds for them too: the same chain, the same `this.col`, the
same refusals. `none` is `NOT EXISTS`. `every` is `NOT EXISTS` over the children
whose condition is not TRUE, so **a child whose condition is NULL fails
`every`**: a check with no `state` is not green. **Over no children both are
true**, on `create` included, so `every` alone does not say a check exists. Pair
it with a `.some(…)` when one must.

```lite
model User { id Int @id  @@auth }

model PullRequest {
  id      Int     @id
  headSha String
  checks  Check[]
  @@allow(update, checks.some(sha == this.headSha) && checks.every(state == 'green' || sha != this.headSha))
}
model Check { id Int @id  pullRequestId Int  pullRequest PullRequest @relation(fields: [pullRequestId], references: [id])  sha String  state String?  @@index([pullRequestId]) }
```

Refused, each naming the rule:

| Written | Why |
| --- | --- |
| `members.some(team.private == false)` | a dot inside: `.some(…)` ends the chain |
| `members.some(team.some(…))` | one `.some(…)` per chain |
| `members.some(check(team))` | a delegation from the child is a second hop |
| `a.b.c.members.some(…)` | three to-one hops before the test |
| `members.some(private == false)` where `private` is the parent's | not a field on the child. The message lists the child's fields; the parent's is `this.private` |
| `team.some(…)` on a to-one | one row, so there is no *some*. Read it as `team.<column>` |
| `tags.some(…)` over an implicit many-to-many | the join table is a second hop. Declare the join model and test it |
| `members.some()` | a test needs a condition |
| `@derived(members.some(…))`, `@@index(…, where: members.some(…))` | as for a path: a derived field reads with `@from`, and an index predicate reads its own row |

**`verifyRowPolicies` reports it as not-graded**, by name, like a path and
`check()`.

### A rule about the data, for every writer — `@@require`

`@@deny` is the caller tier: `asSystem()` drops it, and a carrier send, an
automation and a job all write as the system. A rule that is about the DATA —
*a number that texted STOP may not be texted* — has to hold for them too, and
`@@check` cannot say it (single-row SQL; SQLite refuses a subquery in a CHECK).
`@@require` takes the policy language, reaches one hop across a to-one, and is
graded under `asSystem()`.

```lite
model Conversation {
  id         Int       @id @default(autoincrement())
  optedOutAt DateTime?
}

model Message {
  id             Int          @id @default(autoincrement())
  direction      String
  conversationId Int
  conversation   Conversation @relation(fields: [conversationId], references: [id])

  @@require(create, direction == 'inbound' || conversation.optedOutAt == null, 'They texted STOP.')
}
```

- **Write the allowed case, not the forbidden one.** The predicate must be TRUE
  for the row as it lands; an unknown (a null, an absent claim) refuses.
- **`create`, `postUpdate`, `update` and `delete`; never `read`.** `create` and
  `postUpdate` grade the row as it lands, in JS. `update` and `delete` grade the
  row as STORED, through the WHERE the write already carries, so
  `@@require(update, status != 'archived')` freezes an archived row for a job
  and a webhook as it does for a member. A single write that reaches no row
  answers `null` and a bulk write narrows to the rows it admits, as an update
  policy does.
- **Messages and ordering follow `@@deny`**: the message is the third argument,
  and a refusal is an `AccessDeniedError`.

#### Two rows whose states agree

A requirement grades the row being written, so a rule tying two rows' states
holds from ONE side. Declare it on the row that moves second, and let the
service that moves the first row move the second in the same transaction.
There is no keyword for the pair (`FJS-D2227`).

```lite
model Issue {
  id    Int    @id @default(autoincrement())
  state String @default("open")
}

model PullRequest {
  id      Int    @id @default(autoincrement())
  state   String @default("open")
  issueId Int
  issue   Issue  @relation(fields: [issueId], references: [id])

  @@require(postUpdate, (state == 'open') == (issue.state == 'open'), 'A pull request is open while its issue is.')
}
```

```js
const sys   = db.asSystem()
const issue = await sys.issue.create({ data: {} })
const pull  = await sys.pullRequest.create({ data: { issueId: issue.id } })

// The pull cannot move first: its issue is still open
try {
  await sys.pullRequest.update({ where: { id: pull.id }, data: { state: 'closed' } })
  throw new Error('expected the requirement to refuse')
} catch (e) {
  if (e.name !== 'AccessDeniedError') throw e
}

// issues.close moves the issue, then its pull
await sys.$transaction(async tx => {
  await tx.issue.update({ where: { id: issue.id }, data: { state: 'closed' } })
  await tx.pullRequest.update({ where: { id: pull.id }, data: { state: 'closed' } })
})
const after = await sys.pullRequest.findUnique({ where: { id: pull.id } })
if (after.state !== 'closed') throw new Error('expected the pull closed with its issue')
```

- **The same rule on `Issue` as well refuses both orders** — whichever row
  moves first disagrees with the other — so it is declared once.
- **A write to the issue alone is not graded against the pull.** Closing an
  issue and leaving its pull open passes; keeping them in step is the service's
  half.

### Field-level policies

```lite
model User {
  id     Int     @id
  role   String
  salary Float?  @allow(read,  auth().role == 'admin')   // hidden unless admin
  apiKey String? @allow(write, auth().role == 'admin')   // read-only unless admin
  @@auth
}
```

`@allow(read, expr)` — field silently stripped when expr is false
`@allow(write, expr)` — field silently dropped from write data (create and update) when expr is false
`@allow(all, expr)` — both

An operation is a bare word, never quoted, and a rule takes one: `@@allow(update, …)` beside `@@allow(delete, …)` where `update, delete` was once written. A model rule's words are `read`, `create`, `update`, `postUpdate`, `delete`, `write` (create, update and delete) and `all`; a field rule's are `read`, `write` and `all`.

`asSystem()` always sees and writes all fields.

**A `where` narrows, an `orderBy` does not.** A `where` or a cursor naming a
read-policied field is ANDed with the predicate, so a row whose cell the caller
cannot read matches nothing — not even `null`. A sort is not a filter: a hidden
cell sorts as NULL (`nulls:` applies) and its row stays, so `count()` and the
sorted list agree. When the predicate reads only the caller and is false for
them, every cell would be NULL and the sort is refused by name. `findManyCursor`
refuses a sort on a per-row field outright — a hidden cell has no value to
resume from — so page those with `limit`/`offset` (`FJS-1664`).

**It does not lift row tenancy.** A `tenancy { strategy row }` declaration
desugars into `@@deny`, and those are the one kind of policy a system context
keeps — while a tenant is in scope. `db.$setAuth(user).asSystem()` crosses the
gate and every hand-written policy and stays inside that user's tenant;
`db.asSystem()` off the root client has no principal, so there is no claim and
nothing is scoped, which is what a migration, a seed and a cross-tenant admin
tier are. The rule is *no permission rules, not no scope* (`FJS-519`).

**It has to name a column.** A field `@allow` on a RELATION field is refused at
parse, naming the foreign key that would have worked — a relation is not stored,
so the write half has no `col` to put in its `CASE WHEN` and the read half strips
a key the row never carried. Both were once accepted and both did nothing. Put it
on the FK, which guards the direct write *and* the `{ team: { connect: … } }`
spelling with one declaration. An implicit many-to-many keeps its keys in a join
table this model has no column for at all; declare the join as a model to guard it.

**Conflicts with `@guarded` and `@secret`, and the conflict is the point.**
`@guarded` answers both halves at once — a system-context column, stripped from
every read and refused on every write — so a field cannot carry both a lock that
says *nobody but the system* and a predicate that says *some callers*. Pick the
one that describes the column: `@allow(write, …)` for a column an admin may
set, `@guarded` for one only `asSystem()` touches. The two also fail
differently, which is deliberate: a field `@allow` DROPS the key, because the
same form body is legitimate for the caller one level up, while `@guarded`
REFUSES the write by name, because no caller was ever meant to send it.

**What it refuses is what the CALLER sent, which is not the same set as the
payload.** By the time the write is assembled the engine has put its own columns
into it — `@default(uuid())`, `@createdBy`, `@version`, `@sequence`,
`@default(auth().x)`. Grading the assembled payload made a guarded column refuse
its own stamp, so the one pairing the two attributes exist for could not be
spelled at all:

```lite
model ApiKey {
  id      Int    @id @default(autoincrement())
  token   String @guarded @default(nanoid())   // minted here; only asSystem() reads or writes it
  label   String
  @@gate(4)
}
```

That creates. Naming `token` on the write still refuses, and so does sending it
as `null` — an explicit null is naming the column, not omitting it. The same
holds for `@system`, where a generated default is the application writing the
column in the most literal sense (`FJS-565`).

## Gates — level-based access control

A gate is a floor: a level 0–7 for the caller, and the minimum level this model
requires for each of read, create, update and delete.

**What it buys is a bound that holds over a query nobody read.** A row policy is
a predicate about a row, so it can only be decided once there is a row to decide
about — which is why it arrives as a `WHERE` injection, a correlated `EXISTS`
under `check(field)`, and a set of interactions that gets intricate exactly
where a query gets interesting. A gate is answered from the session alone,
before any SQL runs, so it composes with the query object model for free:
`findMany` with four levels of `include` reaching a `@@gate(7)` model refuses
the whole query and names the model it refused (§ Reaching a model through
`include`), whatever the shape of the query that got there.

Three guarantees fall out of that, and each is one line in a schema rather than
a predicate somebody has to get right:

- a model that is not public gets a caller who signed in at all
- a model that is administrative is not pulled by somebody who is not
- a model at `9` is not pulled by anything, `asSystem()` included

**Neither axis replaces the other.** A gate cannot say *not this record* — that
is the whole of what a policy is for — and a policy cannot be verified by
reading it, because whether it holds depends on the rows it will meet. Being
wrong about a policy costs a screen. The gate is what stops being wrong about a
policy costing the table.

**Gates are enforced by default.** If any model declares `@@gate`, Litestone
installs the standard resolver (`FrontierGateGetLevel` — reads `verifiedAt`,
`activatedAt`, `role`, `isAdmin`, `isOwner`, `isSystemAdmin` off the auth
object) automatically. A declared gate is never silently inert. Once a schema declares
any access rule, a model with no `@@gate` and no `@@allow`/`@@deny` is
system-only on every operation, reads included; `@@gate(0)` says a model is
public. A schema with no access rule at all is a plain ORM.

```js
// Nothing to install — @@gate in the schema is enough:
const db = await createClient({ path: './schema.lite', db: './app.db' })
```

To map identity to levels yourself, install your own `GatePlugin` — it replaces
the default resolver entirely:

```js
import { GatePlugin, LEVELS } from '@frontierjs/litestone'

const gate = new GatePlugin({
  getLevel(user, model) {
    if (!user)                return LEVELS.STRANGER       // 0 — unauthenticated
    if (user.isSysAdmin)      return LEVELS.SYSADMIN       // 7
    if (user.role === 'admin') return LEVELS.ADMINISTRATOR  // 5
    if (user.isOwner)         return LEVELS.OWNER          // 6
    return LEVELS.USER                                     // 4
  }
})

const db = await createClient({ path: './schema.lite', db: ':memory:', plugins: [gate] })
```

`getLevel` answers **synchronously**, and a Promise is refused by name at the
first grade. The same answer is what a row policy reads as `auth().level`, so
*the owner or an administrator* is one rule in the app's own terms, and a
broadcast grades it exactly as a query does:

```
@@allow(read, ownerId == auth().id || auth().level >= 5)
```

The level is the grade for the model whose policy is being asked, which is not
the model a `check()` delegated from. It is carried by no principal — a session
stating `level: 7` grades at whatever `getLevel` says — and a level that depends
on something looked up belongs on the principal where the session is resolved.

### Levels

| Level | Name | Typical use |
|---|---|---|
| 0 | `STRANGER` | Unauthenticated |
| 1 | `VISITOR` | Authenticated but unverified |
| 2 | `READER` | Verified, read-only |
| 3 | `CREATOR` | Can submit/create, can't manage (public forms, free tier) |
| 4 | `USER` | Full member, standard CRUD |
| 5 | `ADMINISTRATOR` | App admin |
| 6 | `OWNER` | Account/tenant owner |
| 7 | `SYSADMIN` | Global system admin (revocable) |
| 8 | `SYSTEM` | `asSystem()` only — never returned by `getLevel` |
| 9 | `LOCKED` | Impassable — not even `asSystem()` passes |

### The default resolver, and `undefined` vs `null`

A schema declaring any `@@gate` auto-installs `GatePlugin({ getLevel: FrontierGateGetLevel })`
when the app supplies no GatePlugin — a declared gate that silently does nothing
is a fail-open default. Supplying your own replaces it; supplying none does not
disable it.

That resolver reads `verifiedAt` / `activatedAt` / `role` / `isAdmin` /
`isOwner` / `isSystemAdmin`, and the distinction between an absent field and a
`null` one is the whole design:

| value | meaning | effect |
|---|---|---|
| `undefined` (absent) | the app does not model this stage | **not an objection** |
| `null` | modeled, and this user has not reached it | grades down |

An app with no verification flow leaves `verifiedAt` unset and its sessions
grade on `role` — `USER` with one, `CREATOR` without (`FJS-D197`'s ruling that
`role` is read for presence); an app that has one sets it to `null` until the user verifies, and
those sessions grade `VISITOR`. Absence never means "not yet" — otherwise every
app would have to restate a lifecycle it does not have just to make `@@gate`
usable.

Explicit standing outranks the lifecycle: `isSystemAdmin` / `isOwner` /
`isAdmin` are checked first, so an owner who never completed activation is still
the owner.

Junction's `sessionGateLevel()` is the same BINDING, not a copy of it: both are
`gradeStanding` from `@frontierjs/toolbelt/gate`, which is substrate below the
dependency graph and so importable from either side (`FJS-D197`). They were a
hand copy, each carrying a comment saying *change one, change both*, and they
drifted — a signed-in caller with no `role` graded CREATOR(3) here and USER(4)
there, so one `@@gate(4)` read was a 403 or a 200 depending on which resolver
the app had installed.

### @@gate syntax

A gate is a digit string: four positions, `Read.Create.Update.Delete`, each one
the level that operation requires.

```lite fragment
@@gate(R.C.U.D)      // four positions — required level for each op
@@gate(4)            // one position: every op requires USER (level 4+)
@@gate(2.4.4.6)      // READER to read, USER to write, OWNER to delete
@@gate(1.8.8.9)      // anyone signed in reads, SYSTEM writes, LOCKED deletes
```

**A position not written takes the one before it**, so `"4"` is `"4.4.4.4"` and
`"2.4"` is `"2.4.4.4"`. Read defaults to `0` (`STRANGER`) when nothing is
written at all.

**There is one spelling** (`FJS-D239`). A named form —
`@@gate(read: READER, write: USER)` — was canonical here for five weeks and was
written in five declarations, all of them in this package's own example, against
320 written as digits; it is now a parse error, and the error names the digit
string you meant. Two spellings of one thing cost every reader the translation
and cost `fli check` a second parser of the same grammar, which had invented a
key (`all:`) the language never had.

## The identity models — the one recipe worth copying

`8` is not a strong `5`. It means *nothing outside `asSystem()` has anything to
say to this model*, which is true of a table holding credential material and
false of the table your own screens list. `@frontierjs/auth` ships the
distinction:

```lite
model User {
  id             Int      @id
  isEmailVerified  Boolean  @default(false) @allow(write, auth().isAdmin)
  role           String   @default("user") @allow(write, auth().isAdmin)

  @@gate(4.4.4.5)
  @@allow(update, id == auth().id || auth().isAdmin)
  @@auth
}

model Credential   { id Int @id  userId Int  hash  String @guarded @@gate(8) }   // the bcrypt digest, read back to verify it
model Session      { id Int @id  userId Int  token String @hashed  @@gate(8) }   // the bearer token
model Verification { id Int @id  userId Int  token String @hashed  @@gate(8) }   // the reset token
```

Three declarations answering three different questions, and **you need all
three**:

| Declaration | Question | What it does when it refuses |
|---|---|---|
| `@@gate` | what KIND of caller | throws, naming the model and the level |
| `@@allow` | WHOSE row | filters — the write matches nothing and answers |
| field `@allow(write, …)` | WHICH columns | drops the field, keeps the rest of the write |

A gate is per model, never per row, so `@@gate(4.4.4.5)` on its own says *any
signed-in caller may write any user row*. That is not an argument for raising
the level — at `8` an app cannot list its own people, and every screen that
needs to ends up in `asSystem()`, where nothing is enforced at all. It is an
argument for declaring the other two.

**The field policies are the part people leave out, and they are the security
half.** Whatever your `getLevel` reads — `role`, `isAdmin`, a `status` column, a
tenant's membership — is a column that must not be writable by the caller being
graded, or the ladder grades a caller on a value the caller chose. Write the
policy against the same standing the level is graded from (`auth().isAdmin`
here) so the two cannot disagree about who an administrator is.

Because a policy filters rather than throws, **the refused write returns
normally**. Test it by reading the row back through `asSystem()`; the return
value cannot tell you.

## Capabilities — the grid a ladder cannot express

**Enforced, and the affordance is built.** `x-capabilities` is emitted in the JSON
Schema, `access.snapshot.md` carries a *Capabilities* section, and
`db.$capabilitiesFor(principal)` answers what a caller holds. What a browser does
with it is not: `resource.transitions(row, level)` does not grade by the grid
(`FJS-1508`), so a screen offers a move the server will then refuse.

A `@@gate` is a ladder and answers *how far up is this caller*. A business
application mostly asks a grid — *which nouns, and which verbs on them* — and a
billing clerk and a production planner are both level 4 with neither above the other.

```lite
enum InvoiceStatus { draft  issued  voided }

model Invoice {
  id     Int           @id
  number String
  note   String        @capability
  status InvoiceStatus @default(draft)

  @@gate(2)
  @@capabilities(all)
  @@transitions(status, issue: draft -> issued, void: issued -> voided @gate(5))
}
```

**A capability is a REFERENCE to something this schema already declares**, never a
name in a list — so there is no enum to keep in step, and a typo refers to nothing
and is caught rather than sitting in a role row granting silence. The model above
declares seven: `Invoice.read`, `.create`, `.update`, `.delete`, `.issue`, `.void`
and `.note`.

- **`@@capabilities`** is a switch, not a list. Bare covers create, update, delete
  and every named move. **`(all)` adds read**, which is opt-in. A missing capability
  refuses a read by name, as it does a write, and unlike a row policy, which
  answers an empty list and a 200.
- **`@capability` on a column** says writing that column is its own capability. Opt-in
  per column and never derived wholesale: every writable column on a real application
  is hundreds, which is not a list anybody picks from. It needs the model's own switch
  and is refused by name without it.
- **A named move is a capability automatically** — `@@transitions` already names it,
  which is what gives it a referent. **A move the ENGINE makes is not**: `@system`, or
  a gate of 8 or 9. No caller asks for one, so offering it in a role editor offers
  something no role can use.
- **A finer grant REPLACES the coarse one for the action it names.** Writing a
  `@capability` column asks for that column's grant and NOT for `Model.update`;
  making a move asks for the move's grant and not for `Model.update` either. That is
  the whole of what the fine tiers are for — if both applied, `Invoice.note` could
  only be handed to somebody who already held every other edit to an invoice, which
  is the grant it was written to withhold. An update naming anything else still needs
  `Model.update`, because the rest of the payload is what that grant is about; both
  spellings of a move agree, since `update({ data: { status: 'void' } })` and
  `transition(id, 'void')` are one move — they part company at one row state, the one
  the move was taking it to, where the first is a no-op and the second is a conflict
  (`FJS-611`); and a bare update with no keys is an ordinary update. A column the call
  names in `system: [...]` is charged to no grant, even when it is the whole payload
  (`FJS-D1263`), so who may reach a service method that stamps one is that method's to
  decide. **CREATE keeps both**: `Model.create` is the grant for the row existing at
  all, which is not what a column grant withholds.
- **The gate still applies, ANDed.** A model that opts in usually wants its gate flat
  at the read floor, or a billing clerk at READER(2) is refused by the ladder before
  the grid is consulted. Steep is defensible where the grants are bounded by the gate
  anyway and you want the ladder to catch a mis-stamped one — `fli check`'s
  `capability-ladder` is a warning for exactly that reason.
- **A test that grades another rule has to hold the grants.** The grid throws the same
  `AccessDeniedError` a gate does, so a synthetic caller holding none reports every
  write on an opted-in model as a refusal that rule never issued. `createTestEnv`'s
  `atLevel`, `verifyRowPolicies` and `verifyTenantIsolation` hand their caller every
  declared capability for that reason; one you build yourself is left as you wrote it.

**Who holds one is data; that the column holds capabilities is schema.**

```lite
model Invoice { id Int @id  note String @capability  @@gate(2)  @@capabilities(all) }

model Role {
  id           String       @id @default(cuid())
  workspaceId  String
  name         String       @label("Role")
  capabilities Capability[]

  @@gate(2.5.5.6)
  @@unique([workspaceId, name])
}
```

**`Capability` is a type litestone synthesizes from this schema's own surface** — the
set is derived, so the type IS that set. It is a real enum, which is the whole of the
implementation: an enum array is already a JSON column, already validated member by
member at the write, already emitted into `$defs` with its values. So one declaration
buys three things — a value naming nothing is refused at the write with a suggestion,
`db.$enums.Capability` and the JSON Schema `$ref` give a role editor its multiselect,
and the escalation guard below comes with the column rather than being a predicate
every model restates. Declaring `enum Capability` by hand is refused; so is a
`Capability[]` in a schema where no model declares `@@capabilities`, because that
column could never be written and could not say why.

**You may only grant what you hold.** A write to a grant column is refused unless every
value is in the writer's own effective set. A **subset**, never a rank — this repo's own
hand-written version compares role levels ordinally, so a developer (2) may hand out
billing (1), two sets neither of which contains the other, and a sideways move is
invisible to any comparison of two numbers (`FJS-529`). Seeding roles is therefore
`asSystem()`'s job: a caller holding nothing can grant nothing.

**A key to a row holding the list is the grant too**, so assigning a role checks the
role's list. The check is one row deep, and the parser refuses a key that reaches a list
through a second row: with `GroupMember.groupId` → `Group.roleId` → `Role`, joining a
group would hand out the role's list unchecked (`FJS-D1674`). Put the list on `Group`
instead. A key to the `@@auth` model names a person, not a grant, and is exempt.

Separation of duties — *the person who administers access must not use it* — is the
real exception this forbids. It is squarely in the 20%, and the hatch is a service
method that writes its own rule; a blunt off-switch on the guard would turn an
administrator who cannot delegate payroll into one who can mint everything.

**A capability name written by hand is checked too.** The read tier has no attribute of
its own — a column read must strip rather than refuse — so it is spelled as a
predicate, and the literal in it is resolved against the same derived set:

```lite
model User { id Int @id  @@auth }

model Employee {
  id     Int   @id
  salary Float @capability @allow(read, 'Employee.salary' in auth().capabilities)
  @@gate(2)
  @@capabilities(all)
}
```

The literal has to name a capability the schema declares — here the `@capability` on
the same column. A misspelling there makes the predicate permanently false, so the column disappears for
everybody including the holders, with nothing anywhere saying why. It is a parse error
naming the nearest legal capability.

**Where it sits in the reading order** is the section below: the gate first, because
it reads nothing; then capabilities, which read a flat list and no rows and may
therefore refuse without disclosing anything; then the policies, which read the row
and must filter rather than refuse.

## Combining them — what refuses, what goes quiet, and why

GatePlugin runs before row-level policies. A caller below the `@@gate` threshold is
rejected before any SQL runs; a caller who clears it then meets the policies as
`WHERE` injections.

```lite
model User { id Int @id  @@auth }

model Post {
  id      Int @id
  ownerId Int @default(auth().id)

  @@gate(1.2.4.6)                           // level check first
  @@allow(update, ownerId == auth().id)     // row check second
}
```

**The layers disagree about how they fail, and the disagreement is deliberate.**
Measured, on one model carrying all of them:

| Declaration | Scope | Read | Create | Update | Delete |
| --- | --- | --- | --- | --- | --- |
| `@@gate` | model | throws | throws | throws | throws |
| `@@capabilities` | model | throws under `(all)`, else — | throws | throws | throws |
| `@@allow` / `@@deny` | row | filters — empty list, 200 | **throws** | filters — returns `null` | filters — 0 deleted |
| field `@allow` | column | strips silently | drops silently | drops silently | — |
| `@guarded` · `@system` | column | strips / readable | throws | throws | — |
| `@capability` | column | — | throws | throws | — |
| `@@transitions` | move | — | — | throws | — |

### Rule one — a refusal must never confirm a row exists

This is the whole of why a policy filters. *You may not update document 42* tells the
caller document 42 is there, which is exactly what a row policy is keeping from them.
So read, update and delete narrow the `WHERE` and answer nothing, and a wrong policy
is an empty screen rather than an error.

**A state machine throws, and only at a caller who can already see the row.** A move's
refusals — the update policy, the move's `@gate`, `@system`, a wrong from-state — each
name the row, so the move looks its row up through the caller's READ scope first (the
global filter, the plugins' read filters, the read policy). A row outside it answers
`null`, exactly as an id that does not exist; only a readable row reaches a refusal.
The other refusals `update` makes about the stored row — a stale `@version`, a `@monotonic`
column going back, a `@@sync(field)` conflict, a seal — are asked the same question first.

**Create is the exception and it proves the rule.** There is no stored row to protect:
the payload IS the row and the caller wrote it, so a refusal leaks nothing they did not
already know. It throws.

### Rule two — whose mistake is it?

If the payload is wrong for **everybody**, refuse. If it is right and this caller is
merely narrower, drop the key and let the rest land.

- `@guarded` and `@system` throw, because no caller was ever meant to send that column.
- A field `@allow(write, …)` drops, because the same form body is legitimate for the
  caller one level up, and failing the whole write would punish a form rather than a
  request.

That second one is an ergonomics decision rather than a secrecy one, and it is the cell
that bites: a person toggles a control they may not write, gets a 200, and watches it
spring back. `reportInvalid` on the UI side exists for this class.

### Reading order

```
1. @@gate        model    ─ throws ─┐  answered from the session alone, no query
2. @@allow       row      ─ filters ─┤  costs the query; refusing here would leak
3. field @allow  column   ─ strips  ─┘
```

Each layer only narrows what the one above it allowed, and nothing below re-opens
anything. **The line worth holding is between 1 and 2**: above it a refusal is safe and
loud, because it discloses only the shape of the schema; below it a refusal would
disclose the contents of the database, so it has to be silent.

## A caller acting for another — `delegated()`

A bot a person asks is two callers, and a call goes through only when both may
make it (`FJS-D2589`). `delegated(person, bot)` puts the bot on the person's
principal, and every scoped client built from it grades both:

```js
import { createClient } from '@frontierjs/litestone'
import { delegated } from '@frontierjs/toolbelt/gate'

const db  = await createClient({ db: ':memory:', schema: `
  model User   { id Int @id  isOffice Boolean?  @@auth  @@gate(3) }
  model Ticket {
    id Int @id  title String  ownerId Int
    @@gate(3)
    @@allow(all, auth().isOffice || ownerId == auth().id)
  }
` })
const ada = { id: 1, role: 'member', isOffice: true }
const bot = { id: 9, role: 'member', type: 'bot' }

const both = db.$setAuth(delegated(ada, bot))
await both.ticket.findMany()          // ada's own tickets: the bot is not office
```

The bot is graded on its own fields under the **person's id**, so
`ownerId == auth().id` means the person's rows for both.

| Asked | Answer for the pair |
| --- | --- |
| `@@gate`, a move's `@gate`, `$levelOf` | the lower of the two levels |
| `@@allow` / `@@deny`, a field `@allow`, `while:`, `@@scope` | asked whole of each, and both must pass |
| `@@capabilities` | held when both hold it |
| the tenant | the one both name; two different ones read nothing |
| `@createdBy`, `@updatedBy`, `@default(auth().x)`, `@scoped` edges | the person |
| the trail | `actorId` and `actorType` the bot, `subjectId` the person |

The two are not merged into one set of claims, because a claim can narrow: with
`@@deny(read, auth().isField == true)` a merge that dropped the bot's `isField`
would let it read.

`asSystem()` skips policy for a pair as it does for anyone, and the trail still
names the bot. The pair survives `{ ...principal, ...claims }`, and the claims
added that way are the person's alone, so a claim the bot needs goes on the bot
before the two are paired. It does not survive `JSON` or `structuredClone`,
which leave the person by themselves: never send a principal that way. A
delegate that is present and malformed is refused, never ignored.

## @default(auth().id)

Stamp a field from `ctx.auth` at create time — no SQL DEFAULT emitted:

```lite
model User { id Int @id  type String  @@auth }   // the claims a default may read come from here

model Post {
  id        Int     @id
  ownerId   Int     @default(auth().id)
  ownerType String  @default(auth().type)
}
```

Filled only through a scoped client (`db.$setAuth(user)`).

A value in the payload wins, so a create with no principal may still name the
column. An explicit `null` is a value: it writes a row with no owner, and on a
required column it is refused by name. The one exception is the claim column
`tenancy { strategy row }` generates, where a null is still stamped — left
standing it would be a row in no tenant. One that does not, on a REQUIRED column, is refused by name before
SQLite sees it: an anonymous caller gets `AccessDeniedError` with `status: 401`,
since a signed-in caller would have succeeded, and `asSystem()` or a principal
missing the claim gets a `ValidationError` on the field. An optional column is
left `null`. A create gate of `0` over a required `@default(auth().id)` is
therefore a model a visitor creates only by naming its owner.
