# Modeling decisions

Reference tells you what an attribute does. This tells you which one to reach for.

Each entry is a question that comes up on most models, the test that settles it,
and what the wrong answer costs. Where the answer is decided by something in
Litestone's own emitter or client rather than by taste, the function is named —
those are the ones that cannot be reasoned out from the schema language alone.

## Which feature makes this field?

Eight attributes and a plain declaration put a value on a model, and choosing
between them is not a question about what the value *means*. It is two
mechanical questions — **is there a column**, and **who computes it, and
when** — and everything downstream falls out of those two: whether a filter may
name it, whether a generated form offers a control for it, whether a migration
ever touches it.

|                       | column | caller may write | filter | sort  | `groupBy` | computed by |
| --------------------- | ------ | ---------------- | ------ | ----- | --------- | ----------- |
| plain field           | yes    | yes              | yes    | yes   | yes       | the caller |
| `@default(…)`         | yes    | yes — a stated value wins | yes | yes | yes  | SQLite, on insert |
| `@system`             | yes    | no — the app names it on the write | yes | yes | yes | the application |
| `@immutable`          | yes    | **at create only** — every later write is refused, `asSystem()` included | yes | yes | yes | the caller, once |
| `@guarded`            | yes    | `asSystem()` only | `asSystem()` only | `asSystem()` only | no | the application |
| `@guarded @system`    | yes    | no — the app names it on the write | `asSystem()` only | `asSystem()` only | no | the application, on the caller's write |
| `@generated("…")` / ``@generated(`…`)`` | yes | no        | yes    | yes   | yes       | SQLite — per read (`VIRTUAL`) or per write (`STORED`) |
| `@derived(expr)`      | no     | no               | yes    | yes   | yes       | SQLite, in the SELECT |
| `@from(Model, op)`    | no     | no               | yes    | yes   | **no**    | SQLite, a correlated subquery |
| `@computed`           | no     | no               | **no** | **no** | **no**   | JS, after the row is read |
| `@transient`          | no     | yes — and nothing stores it | **no** | **no** | **no** | nobody; it is input |

Measured against a real client on one model carrying every kind at once, not
read off the emitter. Every *no* in the write column is a refusal that names the
attribute and says why — `@from` was the one exception, accepted and silently
dropped, until [FJS-395](../../../ISSUES_ARCHIVE.md#fjs-395).

**`@system` and `@guarded` close the schema.** Each is an access rule, like
`@encrypted`, `@secret`, `@scoped`, a field `@allow`, `@@gate`, `@@allow` and
`@@deny`. A schema declaring any of them refuses every model that declares
neither a `@@gate` nor an `@@allow`/`@@deny` to every caller below `asSystem()`
(`FJS-D1212`), and that includes the model carrying the column. One
`@system` field added to a plain schema therefore turns every unscoped call on
every ungated model into `AccessDeniedError: … requires SYSTEM access`. A
model's `@@gate(0)` declares it public:

```lite
model Ticket {
  id   Int     @id @default(autoincrement())
  code String? @system
}
```

```js throws
await db.ticket.create({ data: {} })
// AccessDeniedError: "Ticket.create" requires SYSTEM access: Ticket declares no @@gate and no @@allow/@@deny …
```

```lite
model Ticket {
  id   Int     @id @default(autoincrement())
  code String? @system
  @@gate(0)
}
```

```js
const t = await db.ticket.create({ data: {} })
if (t.code !== null) throw new Error('unexpected row')
```

**`@guarded` refuses the NAME as well as the value**, which is what the two
`asSystem()` cells in the filter and sort columns mean. Until
[FJS-393](../../../ISSUES_ARCHIVE.md#fjs-393) a caller who could not read the column
could still compare it, which recovers it one `startsWith` at a time, and could
sort by it, which leaks the ordering of every row at once. The refusal follows
the grammar across relations, so a relation filter, a relation `orderBy` and a
nested `include` are refused too. **A field-level `@allow(read, …)` still has
this hole** ([FJS-442](../../../ISSUES_ARCHIVE.md#fjs-442)) — a predicate is not a set,
and the two do not have the same fix — so a value that must not be recoverable
is `@guarded`.

### The path

**Does the caller supply the value?** Then it is a plain field, and the only
follow-up is whether the API also accepts a key that is *not* stored — a
password to hash, a coupon to redeem, a confirmation checkbox. That is
`@transient`: validated with the model's own rules, lifted off the payload
before the write, and refused by name in a `where` because there is no column
to bind.

**Does the application supply it?** Then the question is who may read it back.
`@system` is readable by anyone and written only by the app naming the column
(`db.order.update({ …, system: ['trackingCode'] })`); `@guarded` is readable
and writable only through `asSystem()`. They are not tiers of the same thing —
`@system` is for a value a screen must show and a caller must not forge, and
`@guarded` is for one nothing outside the app has any business seeing. A value
nobody may read that the app writes on the CALLER's own create — a grant's
digest — is both, `@guarded @system`: a MINTED column, named on the write so
the gate and the row policies still grade it. Naming a plain `@guarded` column
is refused, so the schema alone says which ones the app fills (`FJS-D1133`).

**Does it stop being writable once it exists?** Then it is `@immutable`, and it
is the only entry in the table above whose answer changes with the row's age
rather than with who is asking. A document is the case — an invoice's number,
the instant it was issued, the total it was issued for — where a correction is a
new row that supersedes the old one and never an edit.

Three things about it are worth knowing before reaching for it, and each is a
consequence of the same fact, that **nothing in this language can see the stored
row beside the incoming one**:

- **It refuses the KEY, not the value.** An update naming the column is refused
  whether or not the number differs, so a form that fetches a row and sends it
  back whole must drop the column rather than round-trip it. Sierra's write
  pipeline already does — `@immutable` reaches the client as `readOnly` **in the
  update schema alone**, so a generated create form still offers the box.
- **`asSystem()` does not drop it.** It sits with `@check`, `@@check` and
  `@@arc` rather than with the gate, the row policies and `@guarded`. That is
  the point of it: a renewal job and a payment settler both run as system, so a
  rule they may drop is a rule absent from every caller that actually writes an
  invoice. A raw `UPDATE` still bypasses it, exactly as it bypasses a `@check`.
- **It says nothing about DELETE**, and nothing about the row as a whole. To
  freeze a row when it reaches a state, freeze its columns and let
  `@@transitions` own the state column — which is the shape the ruling took
  rather than a row-level attribute, because a document that may not move is not
  a document, it is a log line.

Refused at parse beside `@version` and `@updatedAt`, which the engine writes on
every update: a column cannot be both. See [`FJS-D162`](../../../DECISIONS.md#fjs-d162).

### `@seals` — the moment a row becomes a document

`@immutable` freezes at CREATE, and that is the wrong moment for most real
documents: an invoice is assembled line by line and becomes a statement when it
is issued. Written with `@immutable` alone the only way to build one is to write
it whole, which is why the shape kept appearing without a `draft` state at all.

`@seals` on a move says the row becomes a document there, and `@sealed` on a
hasMany relation says which children it is made of:

```lite
enum DocState { draft  issued  paid  void }

model Payment     { id Int @id  invoiceId Int  invoice Invoice @relation(fields: [invoiceId], references: [id]) }
model InvoiceLine { id Int @id  invoiceId Int  invoice Invoice @relation(fields: [invoiceId], references: [id]) }

model Invoice {
  id     Int      @id
  state  DocState @default(draft)
  number String   @immutable
  total  Int      @immutable
  lines  InvoiceLine[] @sealed      // ← which children the document is made of
  payments Payment[]                // ← and which go on arriving after it

  @@transitions(state,
    issue:  draft  -> issued @seals @gate(5),   // ← when it seals
    settle: issued -> paid @system,
    void:   issued -> void)
}
```

Four things follow, and each of them is the reason it is spelled this way:

- **The sealed set is COMPUTED, never listed.** It is everything reachable from
  a `@seals` move's target, so `paid` and `void` are sealed without anything
  restating them, and a move added later to the tail of the machine is sealed by
  arriving. A machine that comes back OUT of a sealed state is refused at parse:
  a document that unseals is not a document.
- **`@immutable` on a sealing model means *frozen at the seal*.** Its columns are
  ordinary while the row is a draft and refused afterwards. Scoped by the
  declaration — a model with no `@seals` move keeps the create-time meaning
  exactly — and the refusal moves out of the payload into the WHERE, because the
  answer is now in the ROW. So it reaches the client as
  `x-litestone-kind: 'immutable-until-seal'` with the state column and the sealed
  set beside it, rather than as `readOnly`: no schema can answer it, and a form
  resolves it off the record it is editing.
- **`@sealed` is explicit and is never inferred.** Every child relation on a
  sealing model looks sealable and they are not — a payment against an issued
  invoice is exactly the row that must keep arriving.
- **`asSystem()` does not lift it**, exactly as it does not lift `@immutable`
  or a `@@transitions` move: a gate is about who is asking and a seal is about
  what the row IS.
- **It says nothing about deleting the document itself**, for the reason
  `@immutable` says nothing about DELETE: whether an issued invoice may be
  removed is a question about who may remove it, which is `@@gate`'s. `@sealed`
  governs the children a document is MADE of, and the sealing row's own
  existence is the gate's — `@@gate(1.8.8.8)` on the model is what says *and
  nobody deletes one*.

A column that is written AT a later move and frozen from then — a signature,
written by the accept after the terms were sealed at approve — takes
`@immutable(after: <move>)`:

```lite
enum OfferState { draft  approved  sent  accepted  declined }

model Offer {
  id         Int        @id
  status     OfferState @default(draft)
  terms      String     @immutable                 // ← frozen at the seal
  signedName String?    @immutable(after: accept)  // ← writable until accepted
  @@transitions(status,
    approve: draft    -> approved @seals,
    send:    approved -> sent,
    accept:  sent     -> accepted,
    decline: sent     -> declined)
}
```

It is writable until the named move's target and refused from there and from
every state reachable from it, by the same closure the seal uses. The accept may
carry the column in the same write. A model with no `@seals` move may use it
too. Bare `@immutable` keeps its two meanings. It reaches the client as
`x-litestone-kind: 'immutable-after'` with the state column, the frozen set and
the move in `x-litestone-frozen`.

A refused write raises `SealedDocumentError` — a 409, `retryable: false` — which
names the document, the state it was found at and the relation or the columns.
The guard rides the WHERE like the transition compare-and-swap and the `@version`
check, so a refusal is zero rows changed; the sentence comes from a follow-up
read that runs only on that path, and only after the move and the revision have
each had their say.

Both halves are in `db/access.snapshot.md` (a **Seals** column beside **Made
by**, and the relation list under it) and in the release surface, where gaining
either is a **contract**: an N-1 release that writes a line onto an issued
invoice stops working the moment the deploy lands.

**Does it only ever move one way?** Then it is `@monotonic` — `@immutable`'s
*may move one way* form (`FJS-D1291`). A resume offset is the case: a replayed or
stale chunk must never move it backwards.

```lite
model Upload {
  id       Int @id @default(autoincrement())
  received Int @default(0) @monotonic
  budget   Int @default(100) @monotonic(down)
}
```

- **The compare rides the UPDATE's own WHERE**, as the `@version` check does, so
  two chunks racing cannot both pass. A write the wrong way changes nothing and
  raises `MonotonicError` — a 409, `retryable: false`, naming the model, the
  column and the direction — because the same write would be refused again.
- **Equal is legal**, so the same chunk sent twice is idempotent. An operator is
  held to the direction too: `{ increment: 5 }` lands, `{ decrement: 1 }` does not.
- **A NULL column takes any first value**, and a value is never written back to NULL.
- **`updateMany` refuses the whole batch** when one row it reaches would go
  backwards. `upsertMany` naming the column in its conflict half is refused by
  name, since SQLite's `DO UPDATE … WHERE` would skip that row silently.
- **`asSystem()` does not drop it**, as it does not drop `@immutable`.

`Int` (with or without `@big`) and `DateTime`; refused at parse beside
`@immutable`, `@version` and `@updatedAt`, which already own the column's direction.

**Must every value it ever held stay a row someone reads?** Then it is
`@history(into: Model)` (`FJS-D1294`). Every slug a post ever had is the case:
the router reads them to send an old address to the current one.

```lite
model Post {
  id   Int    @id @default(autoincrement())
  slug String @unique @history(into: Slug)
}
model Slug {
  value     String   @id
  postId    Int
  post      Post     @relation(fields: [postId], references: [id], onDelete: Cascade)
  createdAt DateTime @default(now())
}
```

- **The create, and every update that sets the column, appends the new value**
  to the target in the write's own transaction, at the system grade. A seed, an
  `asSystem()` script and a caller whose gate refuses the target all record,
  and a write that rolls back takes the row with it.
- **The target is an ordinary model** with its own gate and `@@allow`, so a
  router reads it at the level the schema gives it. It holds exactly one
  `@relation` back to the owner and one `@id` or `@unique` field of the column's
  type for the value. Each row points at the owner, not at the next value, so a
  chain of renames resolves to the current one in one hop.
- **A former value stays reserved.** Another row setting it is refused with
  `UniqueConflictError` (409) on this column. The same row may set it again,
  and nothing is appended twice.
- **`upsertMany` naming the column is refused by name**, because its statements
  do not reach the append.

`String` or `Int`; refused at parse beside `@encrypted`, `@hashed`, `@secret`
and `@guarded`, whose past values would be copied out as readable rows.
`@@trail` is not this: its rows are another file, and a reader below system
cannot read them.

**Is it derived from other values?** Then the deciding question is **where
SQLite has to be able to see it**, and the answers are genuinely different
tools rather than tastes:

- **`@computed`** — a JS function over the fetched row. SQLite has never heard
  of it, so it **cannot be filtered, sorted, grouped or aggregated by**, and
  `orderBy` says so rather than answering the right rows in the wrong order
  ([sorting.md](sorting.md)). Reach for it when the derivation needs JavaScript:
  formatting, a lookup table, anything with a branch SQL would make unreadable.
- **`@derived(expr)`** — a *predicate, a bucket or a sum*, in the `@@allow`
  expression language, emitted into the SELECT. Filterable and sortable, because
  it is SQL. The language is comparisons, `and`/`or`/`not`, a ternary, `+ - *`
  over `Int` and `Float` operands, `round()`, `now()` and literals, and that is
  all: there is no `/` (a constant divisor is a decimal multiplier,
  `round(price * qty * 0.01)`), no other SQL function and no string
  concatenation (`compileDerived` in `src/core/policy.js`, `FJS-D1107`). A null
  operand makes the sum null. It may name this row's `@from` fields —
  `underRatio Boolean @derived(adults * ratio < enrolled)` — and then takes
  their limits: not aggregatable, and under the target's read policy it is read
  from the recount while a `where` or an `orderBy` naming it is refused, as one
  naming the `@from` is (`FJS-D1364`).
- **`@generated("sql expr")`** — a real column, `GENERATED ALWAYS AS`, so it
  takes arbitrary SQL and is the answer whenever the derivation is a **value**
  rather than a question: `@generated("{qty} * {price}")`. `{field}` expands to
  `"field"`, so no quote-escaping. `VIRTUAL` by default, `@generated("…",
  stored)` to materialize it; a `@@index` on either works.
  **In backticks it is a template rather than SQL** —
  ``@generated(`{firstName} {lastName}`)`` — which is the form to reach for
  whenever the value is a **string joined out of columns**, because the SQL
  version of that one is not merely longer but wrong: `coalesce(a,'') || ' ' ||
  coalesce(b,'')` leaves `Ada  Lovelace` where a middle name is missing. A
  template compiles to `concat_ws`, which drops a NULL and its separator
  together ([schema.md](schema.md)).
- **`@from(Model, count: true)`** — the derivation crosses a relation, which
  none of the other three can do. Filterable and sortable, and **not
  groupable**: it is a correlated subquery aliased into the SELECT, not a
  column, so aggregate the target model instead.

The two that get confused are `@derived` and `@generated`. Both are filterable,
and the test is what the expression needs: **the clock, or nothing beyond
`+ - *` and `round()`, is `@derived`; a division, a string or any other SQL is
`@generated`.** `overdue Boolean @derived(dueAt < now() && completedAt ==
null)` and `total Int @derived(qty * price)` are the first, because neither
needs more than the language has and the first reads the clock, which a
generated column may not. `fullName` and `slugBase` are the second, and the ones
that are **joined strings** take `@generated`'s backtick form.

### What the parser refuses, and what `advise` merely reports

Two owners, and the line between them is whether the schema can be built at all.

The **parser** refuses what cannot be expressed. Three of these are derived from
one question — *what does the column physically hold* — rather than ruled
attribute by attribute:

| written | what happens without the rule |
| --- | --- |
| `@unique` / `@@unique` / `@@index` over `@computed`, `@derived` or `@from` | the constraint vanishes, or `@@unique` emits `UNIQUE ("c")` over a column that is not emitted and SQLite refuses the whole table at boot |
| `@default(12.99)` on `@scale(2)` or `@money` | the column is an INTEGER of minor units, so `DEFAULT 12.99` is written into the DDL and the first row that takes it is refused |
| `@relation` between models in two `database` blocks | a foreign key names a table and a table lives in one file, so every create throws `no such table` |
| `@minItems`/`@maxItems` on a to-one relation, or on an implicit many-to-many | the count is of child ROWS and is reached through the child's foreign key — one side holds a single row, the other holds no key at all |

`@generated` is deliberately not in the first row: it is a real column and takes
a constraint like any other.

**`litestone advise`** is the other half — what is legal and *wrong*. Its own
contract is that every rule in it parses, so `@@fts` over an `@encrypted` column
(the index holds ciphertext; `search()` can never match a word) is reported
there and not refused here.

### Where the matrix runs out

**`@computed` is the only one that costs a runtime argument.** It needs a
`computed:` map passed to `createClient`, so it is the one derivation that can
be missing at the call site — a client built without the map answers rows with
the field absent and nothing says so.

**A `@computed` field the `select` did not name is not computed at all**, and a
bare function widens the SELECT to `*` for every field beside it. Declaring
`needs: ['first', 'last']` narrows the fetch and hands the function a row
carrying only those names, which throws on any other read — that guard is what
makes the narrow fetch safe.

**`@updatedAt` is stamped twice over, and that is the design.** The attribute
decides which fields are stamped — any name, however many of them
([FJS-394](../../../ISSUES_ARCHIVE.md#fjs-394)); a field called `updatedAt` is stamped
with no attribute at all, which is a fallback for the schemas written before
that and not a second way to ask. The client names those columns in its own
`UPDATE`, so the row a write hands back is the row in the database. The DDL
trigger is the floor beneath it, for the writes that never come through the
client — raw SQL and a migration — and it stands down for a statement that
already named the column. Both spellings write the same expression, so a row
stamped either way sorts with the other. Before this the trigger was the only
half, and `RETURNING` is evaluated before an `AFTER` trigger fires, so every
write answered the previous timestamp
([FJS-396](../../../ISSUES_ARCHIVE.md#fjs-396)).

**An `@@external` model stamps nothing.** Litestone emits no DDL for that
table, so there is no trigger, and the client will not write a column it does
not own. `@updatedAt` there is declared and inert.

**A `@default(…)` is not a lock.** A caller naming the column wins, `now()`
included, which is what separates it from `@system` — if the point is that
nobody outside the app sets this value, the default is the wrong attribute.

**Nothing in this table is a substitute for `@@allow`.** `@guarded` and
`@system` decide *which columns* a context may touch; who may see a *row* is a
policy, and a field attribute cannot express it.

## Is this row the app's, or a Provider's?

A Provider's row is one a third party holds the truth for — a chat post, an
invoice in the accounting system — and the app keeps a copy to list, search and
gate on its own terms. `@@mirror(key: <field>)` says so once, and the model's
attributes are derived from it (`FJS-D843`):

| derived | on | why |
| --- | --- | --- |
| `@system` | every stored column but the `@id` and a `@local` one | a caller's write to the Provider's data is what the next sync overwrites in silence, so it is refused by name instead |
| `@immutable` | the key | a row re-keyed here no longer matches the Provider's object |
| `@unique` | the key, unless a `@@unique` already names it | two Provider objects must not land on one row; a key unique per account stays a `@@unique([accountId, externalId])` |
| `missingSince DateTime? @system` | the model | the sync stamps a row the Provider stopped answering and never deletes it, since a history cap and a deletion look the same from here |
| no foreign key | a relation keyed by the Provider's ids | the Provider sends a post before its author and a reply whose root is past a history cap; a dangling reference reads as no row, and as a refusal under `check()`. A `@local` key is the app's and keeps its constraint, and `onDelete` on a Provider's relation is refused |

A column the app owns beside the Provider's says `@local`:

```lite
model Post {
  id         Int     @id
  externalId String
  message    String
  starred    Boolean @default(false) @local
  @@mirror(key: externalId)

  @@gate(0)
}
```

```js
const post = await db.asSystem().post.create({ data: { externalId: 'p1', message: 'hello' } })
await db.post.update({ where: { id: post.id }, data: { starred: true } })
```

```js throws
const post = await db.asSystem().post.create({ data: { externalId: 'p2', message: 'hello' } })
await db.post.update({ where: { id: post.id }, data: { message: 'edited' } })
// AccessDeniedError: Post: "message" is @system — written by the application rather than by its caller.
```

**No gate is derived.** The key is `@system` and required, so a caller's own
create is refused at the column already. A connector's claim, bound with
`app.conduit.mirror(claim)`, is what lets a caller post a message: junction's
generated `create` runs the caller's gate, sends the write to the Provider as
that caller, and lands the answered row as the system (`FJS-D1125`). A
`@@gate` a mirror declares is graded the way it is on any model.

**The sync writes as the system and leaves the key out of an update.** It is
`@immutable`, which `asSystem()` does not lift, so an upsert matching by the key
puts it in `create` and not in `update`.

**Leaving the Provider is `litestone mirror exit`** (`FJS-D1178`). Deleting the
word deletes what it derived: the key's `@unique`, which every relation over it
needs, and `missingSince` with its values. The command rewrites the schema in
place with the derivation written out, and the tables do not change, so
`litestone migrate dry-run` lists nothing:

```lite
model Post {
  id         Int     @id
  externalId String  @unique
  rootId     String?
  root       Post?   @relation("replies", fields: [rootId], references: [externalId], enforced: false)
  replies    Post[]  @relation("replies")
  message    String
  missingSince DateTime?
}
```

`enforced: false` is a relation with no foreign key, which a mirror leaves
behind: a reply whose root was past the history cap still names it (`FJS-D1177`).
`@system` and the key's `@immutable` are not written out, since they say who
may write the Provider's rows and after the exit the rows are the app's.

## Should this id be a uuid or an `Int`?

**`Int @id` with no default is SQLite's rowid alias** (an `INTEGER PRIMARY KEY`) —
that column is not stored as a column at all, it is the table's own b-tree key.
A `String @id @default(uuid())` costs 36 bytes of TEXT per row *and* a second
index, because a non-INTEGER primary key cannot be the rowid, so SQLite keeps a
hidden rowid alongside a unique index on the uuid.

A uuid earns that back in three cases, and only these:

- **The id appears in a URL.** Sequential ids leak row counts and invite
  enumeration of rows a policy would otherwise have to refuse one at a time.
- **The id is generated before the insert.** A client that builds a record
  offline, or a caller that needs the id to write a second row in the same
  batch, cannot wait for the database to choose.
- **The id crosses a database boundary.** Merge, sync, sharding, or a
  `strategy database` tenant whose rows may one day be pooled — two tables
  that both counted from 1 collide.

None of those is about how important the model is, which is the intuition to
distrust. A join table nothing addresses by id takes the free one even when it
sits between two models that both hold uuids.

The test that decides it: **does anything outside this table ever hold this
value?** If every read is by some other key, the id is bookkeeping.

One consequence to remember either way: **SQLite reuses a rowid after a delete.**
Never build an idempotency key, an external reference, or an occurrence key from
one — `@frontierjs/toolbelt/history` exists for that.

## Can a row's key change?

**No.** `update`, `upsert` and a nested write refuse a different value for an
`@id`, or for any member of an `@@id`, and `asSystem()` does not lift it. The
value already stored is accepted, since a client sends the row's id back in its
patch body. `updateMany` refuses the key outright, and `upsertMany` matching on
another column keeps the stored one.

A changed key orphans every reference no foreign key covers — a plain `userId`
column, the audit trail — and reports success. To move a row to another key,
create the new row, repoint what refers to it, and delete the old one. A value
that people do change, such as an email or a product code, belongs in `@unique`
beside a key that never moves.

## Who chooses a row's key at create?

**Whoever the declaration says makes it**, and nothing extra is written.

| The key | Who states it |
| --- | --- |
| `@default(uuid())` and its kin, or a lone `Int @id` | the application — an ordinary caller who states one is refused |
| the same, on a model a device writes under `@@sync` | the caller may, since an offline row is named by its children before any insert |
| no default: a slug, a code, a member of `@@id` | the caller must, since nobody else can |

An import or a seed that brings its own keys passes `system: ['id']`, or runs as
`asSystem()`. `upsertMany` may name the key of a row that exists, and is refused
where it would insert one. The rule holds once the schema declares any access
rule, which is when it starts telling callers apart — raw SQL's own threshold.
A chosen key matters because a removed row's id may still be named by a plain
column elsewhere, and whoever takes the id takes what is filed under it.

## Can the natural key be the primary key?

**It works, and it is still usually not what you want.**

Two fields carrying `@id` produce a correct composite `PRIMARY KEY (a, b)` in the
DDL (`tableConstraints` in `src/core/ddl.js`), and the client addresses it properly: `findUnique`
with the full key answers one row, `findUnique` with a partial key **throws**
`returned more than one row` rather than answering the first match, and
`update`, `upsert`, `remove` and `delete` refuse a partial key by name. `transition()`
takes the whole key as `transition(null, 'close', { where: { a, b } })`, and
`@@commitment` on such a model is a schema error.

What it costs is narrower than the shape suggests, and sharper. A `@from`
derived field across a relation into a composite key correlates on the FIRST key
column and drops the rest, so the aggregate counts every row sharing that column
— a plausible number, no error, a count of real rows, answering a question
nobody asked (`FJS-377`).

So the rule is not *composite keys are unsupported*. It is:

- A model nothing aggregates over and nothing relates into may key on its
  natural columns.
- The moment a `@from` points at it, or is likely to, take the surrogate and put
  the natural key in `@@unique`.

The surrogate costs one rowid-alias column, which is free (above). The composite
key costs a class of silently wrong reads. That asymmetry is the whole argument,
and it will survive `FJS-377` being fixed — a key that every future relation has
to carry in two columns is a tax on every model that points at it.

## Should this be a `Json` array of ids, or a join table?

A `Json` column holding ids is a foreign key with no constraint: nothing can
tell a live id from a typo, and deleting the target leaves every holder silently
pointing at nothing. `model AlertRuleChannel` in `packages/basecamp/db/schema.lite` records one that
had to be reversed — `AlertRule.channels` became `AlertRuleChannel`, because a
dead channel id meant an alert was never delivered and nobody was told.

The test is not *is this a foreign key* — it is: **does a dangling id cause
silence in something that matters?**

- If a stale id means work does not happen, a message is not sent, a permission
  is not applied — join table. The constraint is the point.
- If a stale id degrades to slightly worse output that the reader filters out,
  the blob is honest and cheaper. A learned ordering, a list of dismissed hints,
  a cache of recent picks.

Where the blob wins, the filter at the read site is not defensive noise. It is
standing in for the constraint that was declined, and it belongs in the same
commit.

The blob has a second cost worth pricing before choosing it: it is written
whole, so two writers touching different keys clobber each other, and it cannot
be queried into — no aggregate over it, no join, no index. If either of those
is wanted later, that is the migration.
