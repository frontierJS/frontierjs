# Schema

Schemas live in `.lite` files. Syntax is close to Prisma's SDL with SQLite-native extensions.

## Types

| Schema type | SQLite storage | JS type |
|---|---|---|
| `Int` | `INTEGER` | `number` |
| `Float` | `REAL` | `number` |
| `String` | `TEXT` | `string` |
| `Boolean` | `INTEGER` 0/1 | `boolean` (auto-coerced) |
| `DateTime` | `TEXT` ISO-8601 | `string` |
| `Json` | `TEXT` | `object` (auto-parsed) |
| `Bytes` | `BLOB` | `Uint8Array` |
| `File` | `TEXT` JSON ref | bytes in S3/R2/local (FileStorage plugin) |
| `File[]` | `TEXT` JSON array | multiple files |
| `EnumName` | `TEXT` + CHECK | `string` |
| `EnumName[]` | `TEXT` JSON, no CHECK | `string[]` — a set of declared values |
| `Capability[]` | `TEXT` JSON, no CHECK | `string[]` — synthesized from the models declaring `@@capabilities`; see `access-control.md` |
| `Type[]` | `TEXT` JSON | `Array` (auto-parsed) |
| `Type[]?` | nullable `TEXT` JSON | `Array`, or `null` when absent |
| `Type?` | nullable | `null` when absent |

An array column is JSON text with a `json_type = 'array'` CHECK. A list with no
`?` is `NOT NULL DEFAULT '[]'`: an absent one reads back as `[]` and a write of
`null` is refused. That holds with no attribute at all, which is why
`@default([])` says out loud what the column already does; declare it if the
schema reads better for saying so. A list with `?` is nullable and has no
default: an absent one reads back as `null`, a write of `null` clears it, and
`[]` stays a different answer — "no list" against "an empty list"
(`FJS-D2114`).

A non-empty default is an array literal — `@default(["a", "b"])`, `@default([1, 2])`,
`@default([Active, Pending])` for enum members, written bare exactly as a scalar
enum default is. Every element is graded against the column's own base type, so
`String[] @default([1])` is a schema error rather than a number sitting in a text
column. `@default("[…]")`, the JSON-string spelling, still parses and is graded
by the same rules; it is normalized into the literal, so everything downstream —
the DDL, the JSON Schema, `release:check` — reads one shape. A `Json` column
takes the literal too, since it can hold a list; a column that holds one value
refuses it by name.

## Field attributes

### Identity & constraints
```
@id                              primary key (auto-increment for Int @id)
@unique                          UNIQUE constraint
@map("column_name")              custom DB column name
```

### Default values
```
@default(now())                  current UTC timestamp
@default(uuid())                 UUID v4
@default(ulid())                 ULID
@default(cuid())                 CUID
@default(nanoid())               21-char URL-safe ID
@default(true)                   boolean / number / string literal
@default(auth().id)              stamped from ctx.auth at write time (runtime only, no SQL DEFAULT)
@default(fieldName)              copy sibling field value on create (compose with @slug)
@default([])                     an array column's empty list — what it does anyway
@default(["a", "b"])             an array literal; elements typed against the column
@default([Active])               enum members, bare — the scalar enum spelling, in a list
```

### Lifecycle
```
@updatedAt                       auto-set to now() on every UPDATE
@updatedBy                       stamp ctx.auth.id on every UPDATE
@updatedBy(auth().field)         stamp custom auth field on every UPDATE
@createdBy                       stamp ctx.auth.id on CREATE
@createdBy(auth().field)         stamp custom auth field on CREATE
@version                         optimistic concurrency — Int, bumped on every write
@sequence(scope: field | [a, b])  per-scope auto-increment — see sequences.md
```

`@createdBy` is a **stamp, not a default** — that is the whole difference from
`@default(auth().id)`. A default loses to a value in the payload, so an
authenticated caller could forge authorship by sending the column; a stamp
overwrites it. With no `ctx.auth` — `asSystem()`, a seeder, an anonymous write —
nothing is stamped and an explicit value is honored, which is how backfills and
imports carry authorship in. It never re-stamps on update; that is `@updatedBy`.

Most models want the pair on the model instead — see
[`@@createdBy` / `@@updatedBy`](#authorship) below.

### `@version` — optimistic concurrency

Without it, two people editing the same row both `PATCH`, both succeed, and the
second silently erases the first. Declare the column and that becomes a 409:

```lite
model Order {
  id      Int    @id
  status  String
  version Int    @version
}
```

```js throws
await db.order.create({ data: { id: 1, status: 'new' } })               // version 1

const alice = await db.order.findUnique({ where: { id: 1 } })   // version 1
const bob   = await db.order.findUnique({ where: { id: 1 } })   // version 1

await db.order.update({ where: { id: 1 }, data: { status: 'paid',  version: alice.version } })
// → { status: 'paid', version: 2 }

await db.order.update({ where: { id: 1 }, data: { status: 'void',  version: bob.version } })
// → throws VersionConflictError — expected version 1, row is at 2
```

Mechanically it is the compare-and-swap `@@transitions` already runs, with the
column unfrozen: the update narrows its `WHERE` by the version you read, so a row
that moved does not match, and the bump rides the `SET`.

**The version travels in `data`**, not `where` — a row fetched through a Resource
carries every column, so it round-trips through a form with no extra plumbing.
It is a precondition, never a value: the column is bumped by SQL and never set to
what arrived.

Per path:

| Path | Requires a version | Bumps |
| --- | --- | --- |
| `create` / `createMany` | — | starts at **1**, whatever the payload says |
| `update` | **yes** | ✓ |
| `updateMany` | no | ✓ |
| `upsert` / `upsertMany` | no | ✓ (insert starts at 1) |

`update` is the concurrent-editor path, so it is the one that insists. A bulk
`where` matches many rows and therefore many versions — there is no single value
to compare — and an upsert is reached by natural key from a sync or an import,
which cannot have read a version. Both still **bump**, which is what keeps an
open editor correctly stale after one lands.

- **Escape hatch:** `asSystem()` writes skip the check and still bump — a
  migration or a job is not a second editor. Same reason `asSystem()` skips gates.
- **A named move needs no version:** `transition(id, name)` is already a
  compare-and-swap on the from-state, so a person, a served method and a
  `@@commitment`'s fire all make it without one on a model that declares both.
  A version it does carry is checked, and the move still bumps it.
- Errors: `VersionRequiredError` (400, not retryable — you left out an input) and
  `VersionConflictError` (409, **retryable** — re-read and re-apply). Both carry
  `status`, so Junction maps them with no registration.
- Not-found stays `null`. A 409 means the row is there and moved.
- Reaches the client as `readOnly` in the update schema plus **`x-version`** on
  the model naming the column; absent from the create schema. Typegen drops it
  from `*Create` and makes it **required** in `*Update`.
- One per model, `Int`, not optional, not the `@id` — all schema errors.

### Visibility & security
```
@omit                            excluded from findMany/findFirst (still in findUnique)
@omit(all)                       excluded from all reads
@guarded                         system-context column: stripped from every read, refused on
                                 every write, and refused in a where/orderBy/cursor
                                 — naming it recovers it — unless asSystem(). An explicit
                                 select cannot unlock the read
@encrypted                       AES-256-GCM at rest — hidden from a non-system read, and
                                 writable by a non-system caller
@encrypted(deterministic: true)  IV derived from the value — equality WHERE works, and it reads back
@hashed                          HMAC-SHA256, one-way — matchable in a WHERE, never readable
@secret                          @encrypted + @guarded + @trail(auditDb)
@secret(rotate: false)           same but excluded from $rotateKey — and therefore
                                 unreadable after one, since the key swap is global.
                                 $rotateKey refuses while one exists
```

### Field-level policy
```
@allow(read|'write'|'all', expr)
```
See [access-control.md](./access-control.md).

### Derived & generated
```
@computed                        app-layer derived field (implement in computed.js)
@generated(a * b)                UNQUOTED: + - * and round() over this row's numeric
                                 columns — the expression language, so a screen previews it
@generated(`{a} {b}`)            BACKTICKS: a template — the string it produces, rather
                                 than SQL. A NULL column takes the separator beside it
@generated("sql expr")           DOUBLE QUOTES: SQL with {field} → "field"; server-only
@values(SetName)                 the column's legal values come from a declared `valueset`.
@values(SetName, strength: open)
@values(SetName, strength: suggested)
                                 A second declaration BESIDE @relation, never instead of it —
                                 storage is a foreign key, this is resolution. Strength is on
                                 the BINDING because one list is legitimately enforced on one
                                 column and merely offered on another: `required` (unstated)
                                 refuses a value outside the set, `open` accepts it AND creates
                                 the row, `suggested` enforces nothing. Checked at the Data
                                 boundary through the CALLER'S OWN accessor, so a caller may
                                 only pick what they can read and the source model's own
                                 @@gate/@@allow decide who may grow an `open` set
@from(Model, count: true)        derived count from relation (not stored) — field must be Int
@from(Model, sum: field)         derived sum/avg/max/min — take a field name
@from(Model, first|last: true)   the whole related ROW — field must be typed Model?
@from(Model, exists: true)       field must be Boolean
@from(relField, column)          a column of the parent a to-one relation points at — field must match its type
@from(Model, count: true, where: expr, orderBy: field)  filtered / ordered
@from(Model, count: true, withDeleted: true)     include the target's soft-deleted rows
@from(Model, count: true, withTemplates: true)   include the target's @@hasTemplates rows
```

A `@from` reads the target model the way the target model is read: if it declares
`@@softDelete`, deleted rows are out; if it declares `@@hasTemplates`, template
rows are out. That matches `include: { _count: true }` over the same relation.
The two flags opt back in independently, and an explicit `where:` composes on
top of whichever filters remain.

A bare name in `where:` is a column of the target row being counted. **`this.col`
is a column of the row the `@from` is declared on** (`FJS-D1027`), so *approvals
on the current head* is
`approvals Int @from(Review, count: true, where: commitSha == this.headCommitSha && approved)`.
A null parent column counts nothing, as every comparison with null does. The
policy recount, a `@@require` reading the field, and a screen previewing a draft
all read the same parent column. Refused by name: a field the declaring model
lacks, a relation (name its foreign key), a `@from`, an `@encrypted`, `@hashed`
or `@secret` column on either side, and `x in this.col`.

The target may join through an implicit many-to-many: `Task { messages Message[] }`
with `@from(Message, count: true)` counts the messages on the task, through the
join table. Only the aggregate forms read across one — `first`/`last` is refused,
since a row pick has no key to repick on. A foreign key and a many-to-many
between the same two models, or two many-to-many fields, are ambiguous; say which
with `via:` (the list field's name or its `@relation` label).

A `@from` field is a correlated subquery in the SELECT list, so it can be
filtered (`where: { orderCount: { gt: 5 } }`) and sorted
(`orderBy: { orderCount: 'desc' }`). A `@computed` field is a JS function over an
already-fetched row, so it can be neither — see
[sorting.md](./sorting.md#what-can-be-sorted).

**None of them can be written.** Passing a `@computed` or `@generated` field in a
`create` or `update` is refused naming the field and saying which it is; the value
comes from its expression or its function, and a write that appeared to succeed
would be a write that never landed. An *unknown* key is still stripped silently —
that is the mass-assignment protection, and it is a different thing.

### Computed fields may declare what they read

A computed function written bare resolves its own dependencies, and pays for it:
naming the field in a `select` widens the SQL to every column of the row, plus
every `@from` subquery on the model, and the result is trimmed back afterwards.

```lite
model Client {
  id         Int    @id
  name       String
  notes      Note[]
  noteCount  Int    @from(Note, count: true)
  chattiness Int    @computed
}

model Note {
  id       Int    @id
  clientId Int
  client   Client @relation(fields: [clientId], references: [id])
}
```

```js
// computed.js — passed as createClient({ computed })
export default {
  Client: {
    chattiness: row => row.noteCount * 2,                       // → SELECT *
  },
}
```

Declaring the inputs narrows the fetch to exactly them:

```js
const computed = {
  Client: {
    chattiness: {
      needs:   ['noteCount'],                                   // stored columns and @from fields
      compute: row => row.noteCount * 2,
    },
  },
}
const db = await createClient({ path: './schema.lite', db: ':memory:', computed })
await db.client.create({ data: { name: 'Acme', notes: { create: [{}, {}] } } })

await db.client.findMany({ select: { chattiness: true } })
// SELECT (SELECT COUNT(*) …) AS "noteCount" FROM "client"   → [{ chattiness: 4 }]
```

The dependency is fetched and then trimmed — asking for a computed field never
smuggles its inputs into the result.

**A declared fn is handed only what it declared, and reading anything else
throws** naming the field and the list. Without that the declaration would be a
footgun: add a line to the fn, forget the list, and the value goes quietly wrong
instead of failing. `'x' in row` is left alone, so feature-detection still works.
A `needs` naming something that is not a readable field of the model is refused
at `createClient`.

Undeclared has to mean *fetch everything*, since nothing can know what a bare fn
will touch — so **one bare fn in a `select` widens it for the declared ones too.**

`@from` values are resolved before computed functions run, so a computed field
may read one, declared or not.

**A computed field the `select` did not ask for is not computed at all.** With no
`select`, every computed field runs over the whole row.

All of it holds on every read path — `findMany`, `findFirst`, `findUnique`,
`findManyAndCount`, `findManyCursor`, `search`, and a model reached through
`include`.

### File storage
```
@keepVersions                    skip S3 object cleanup on File? update
@accept("mime/type")             validate MIME before upload (wildcards + comma-list OK)
@digest(column)                  String column beside the File that follows the SHA-256 of its bytes
```

### Validators (run on every create + update)
```
@email                           valid email address
@url                             valid URL
@phone                           E.164 + common formats
@date                            YYYY-MM-DD date string
@datetime                        ISO-8601 datetime string
@time                            HH:MM, 24-hour, leading zeros required
@time(seconds: true)             HH:MM:SS accepted as well — named args only
@zone                            an IANA zone name (America/Denver, UTC), never an offset or EST
@zoned(timeZone)                 this @date/@time is read in that @zone column's zone
@zoned(customer.timeZone)        …or one to-one relation away, never further
@zoned(takenOffsetMin)           …or at the fixed offset an Int @unit(min) holds
@cron                            a five-field cron expression, ranges checked (30 1 * * 0)
@regex("pattern")                regex validation
@length(min, max)                string length (either bound optional)
@gt(n)  @gte(n)  @lt(n)  @lte(n)
@startsWith(s)  @endsWith(s)  @contains(s)
@minItems(n)  @maxItems(n)                       an array, or a relation's child rows
@uniqueItems                                     an array; object members compare by value
```

`@time` is a wall clock and not an instant: no date, no zone. It reaches a form
as `<input type="time">` — carried by a `pattern` rather than by JSON Schema's
`format: 'time'`, which means RFC 3339 full-time and would demand seconds and an
offset this rule does not accept. The seconds flag WIDENS what may be stored; it
does not make a finer value mandatory.

`@zoned(path)` names the zone a `@date` or `@time` is read in (`FJS-D512`); the
column at the path must be `@zone`, so a value no zone resolves is refused at
its own write rather than inside every read that resolves it. Litestone
describes the pairing (`x-zoned`, the path as written) and reads it in one place,
a `@@commitment` on a zoned day.

A wall clock recorded with a fixed offset (EXIF, ISO `+02:00`) names an
`Int @unit(min)` column instead (`FJS-D1290`), and is read at that offset: an
offset names a zone only where a zone the app knows has it at that instant, so
a Paris photo with a New York owner has no `@zone` to name. A write outside
-720..840 minutes is refused. `@zone` keeps refusing an offset, because a
moment still to come needs the zone's daylight rules and an offset only
records one already observed.

```lite
model Photo {
  id             Int      @id
  takenOn        String   @date @zoned(takenOffsetMin)
  takenOffsetMin Int?     @unit(min)
}
```

`@cron` is how a RECURRING wall-clock rule is stored: one row per rule, the
expression beside a `@zone` column (`FJS-D1285`). It is graded by the grammar
Caravan's clock runs (`@frontierjs/toolbelt/cron`), so `61 * * * *` is refused
at write with `minute value is 61` rather than at bind. Litestone knows nothing
of the clock: a job file binds one schedule per row from the column, and each
occurrence firing once across a daylight gap or overlap is Caravan's rule.

On a `DateTime` the same word takes a day and a time first, and the column is
the instant they resolve to, which litestone alone writes (`FJS-D963`,
`FJS-D1434`): `startsAt DateTime @zoned(onDate, startLocal, site.timeZone)`.
An end that may fall on the next day names its start, and is read on the day
after when it resolves at or before it (`FJS-D2294`) — `22:00`–`06:00` ends
the next morning, and an end equal to its start is 24 hours:

```
endsAt DateTime @zoned(onDate, endLocal, site.timeZone, after: startsAt)
```

An array column also carries two rules that come from its TYPE rather than an
attribute: the value must be an array, and on `Int[]` / `String[]` the elements
must be of that type. SQLite stores the column as a JSON document whichever they
are, so nothing below this boundary would notice.

**Every validator here takes an optional trailing message** —
`@length(3, 20, "A reference is 3 to 20 characters")`,
`@minItems(2, "Pick at least two tags")`, `@uniqueItems("No duplicate codes")`.
It is enforced by the server AND emitted to the client in `x-messages`, so one
authored string is what every realm says. The wording when there is none comes
from `DEFAULT_MESSAGES` in `core/validate.js`, which is the single definition of
it — a rule enforced anywhere else, with its wording built at the throw site, is
how the two realms end up refusing the same write in different words.

### Constraints the database enforces (`@check`, `@@check`)

```
@check("qty > 0")                          on a field — a SQLite CHECK on that column
@check("qty > 0", "must be at least one")  with the sentence a form shows
@@check("startsAt < endsAt")               on the model — spans columns. Repeatable
@@check("startsAt < endsAt", "an end must come after its start")
```

**These are the rules the database refuses, not the ones the client checks.** A
validator above runs in this package and is emitted to the client, so a form can
refuse a value before sending it; a CHECK is in the table, so it holds against a
job writing through `db.`, a migration, `asSystem()`, a seed and `fli db:repl` —
every writer that does not pass through a service. The cost of that reach is
that most of them arrive in a browser as a refusal rather than as an affordance.

**A type column that selects its columns is two attributes on each of them**
(`FJS-D1046`): `@required(where:)` says which rows need the column, and a
`@check` ending in `OR <column> IS NULL` says which may hold it.

```
checked Boolean? @required(where: type == 'todo')
                 @check("type = 'todo' OR checked IS NULL", "Only a to-do is checked")
```

Both cross to the client, so `<Form>` draws `checked` for a to-do alone and
`litestone types` emits the row as a union that narrows on `type`. The row type
only: `Create` stays flat, and so does a column whose two conditions name
different types. A `@@check` does not cross.

**`@gt` `@gte` `@lt` `@lte` are both** (`FJS-D506`). A form reads them as its
`min` and `max`, and each is also a CHECK on its `Int` or `Float` column, so
`stock Int @gte(0)` needs no `@check` beside it. Adding or changing one rebuilds
the table, and a stored row outside the bound stops that migration. An array, a
`@generated` column and an encrypted one get no CHECK.

**`@@check` is the half that spans columns**, which nothing else can say: a
validator sees one field, `@@unique` is about rows in a table rather than values
in a row, `@@allow` is who rather than what is valid, and `@@transitions` is one
column's moves. `startsAt < endsAt`, `discount <= subtotal` and
`status != 'shipped' OR trackingCode IS NOT NULL` have no other home in the schema.

**A violation is a `ValidationError`** — 400, with `errors` — so it lands under
the control like any other refused value. A field `@check` names its column; a
`@@check` spans them, so its message is on the record rather than on a box.

**Write the message.** Without one the person sees `is not valid` and the
expression goes to the developer on `err.constraint`, because `qty > 0` under a
form control is SQL reaching somebody who did not write it. The message is the
last argument, where every validator above carries one.

**Editing an expression rebuilds the table.** SQLite cannot alter a CHECK in
place, so the migrator compares the constraint text and rebuilds when it moves.
Adding one to a populated table is also a **contract** for `fli release:check`:
the release still serving can write rows the new constraint forbids.

### What a `@@check` cannot say

**It sees one ROW.** *The lines sum to `subtotal`*, *the journal balances*, *the
counting lines add up to net* each read a child table, and there is no attribute
for them — deliberately, and the reason is worth knowing before you look for one
(`FJS-D168`).

The obstacle is not that the rule is hard to write down. It is **when it would be
evaluated**. A declared check reads the child table, so it can only fire once
those rows exist; the child carries the parent's id, so the parent is written
first and the last statement is always a child insert. After every child insert
the invariant is legitimately false until the final one, and nothing in SQL knows
which one is final:

| statement | rows in the child table | a declared `sum(lines) = net` |
| --- | --- | --- |
| `payslip.create({ net: 45000 })` | 0 | `0 != 45000` → refuse |
| `payslipLine.createMany([…])` | 7 | would pass — never reached |

**Write it in the function that writes the document, against the values you are
about to insert.** That runs before the first INSERT rather than after it, names
the two figures that disagree, and is the shape all three of `example`'s take.
The one place something else can say *now* is a `@seals` move, which is why a
sealing model can afford to check at the seal — and a model with no state machine
has no equivalent moment to borrow.

**What the schema does owe a document is the MOMENT and the FREEZE**, and those
are declarable: `@seals` on the transition and `@immutable` on the columns, so
nothing can restate a figure after the assertion passed.

**A child column held equal to its parent's is a relation, not a check**
(`FJS-3026`). *A posting's currency is its account's* reads one row across one
hop, which a `@@check` cannot reach and a create + `post-update` policy would
grade for callers only. Make the column part of the key:

```lite
model Account {
  id       String @id
  currency String
  postings Posting[]
  @@unique([id, currency])
}
model Posting {
  id        String @id
  accountId String
  currency  String
  account   Account @relation(fields: [accountId, currency], references: [id, currency])
}
```

SQLite refuses a posting whose pair names no account, on a create, on an update
of either side, and under `asSystem()`, which cannot drop a foreign key. Two
edges: the child column must be required, because a NULL in any column of a
composite key skips the check; and the parent's column is then frozen while a
child points at it, the default `onUpdate` being a refusal.

### A check written in code (`@validate`, `@@validate`)

**A rule SQL cannot state is a `$validate` entry in `computed.js`, and the
schema marks what it grades** (`FJS-D2241`). A stored template must compile, a
document must parse: no `@check` says either. The rule runs in the Data
boundary's validation pass beside `@email` and `@length`, so a principal's
client, `asSystem()`, a job and a seed are all graded, where a service hook
guards only the callers that pass through that service.

```js
import { createClient } from '@frontierjs/litestone'

const schema = `model Template {
  id     String @id
  name   String
  source String @validate

  @@validate
}`

const db = await createClient({ schema, db: ':memory:', computed: {
  Template: {
    $validate: [
      // path names the field, which carries @validate
      { check: d => !String(d.source ?? '').includes('{{'), message: 'must not hold {{', path: ['source'] },
      // no path: a rule about the row, which needs @@validate
      { check: d => d.name !== 'reserved', message: 'that name is reserved' },
    ],
  },
} })

await db.template.create({ data: { id: 'a', name: 'ok', source: 'plain' } })
const refused = await db.asSystem().template.create({ data: { id: 'b', name: 'ok', source: '{{' } }).catch(e => e)
if (refused.name !== 'ValidationError') throw new Error('expected a refusal')
```

**Boot refuses each half without the other**: a `@validate` field no rule's
`path` names, a rule naming a field without `@validate`, a path-less rule on a
model without `@@validate`, and `@@validate` with no path-less rule. `check`
receives the write's data, so an update is graded on the fields it sends — a
rule that compares two fields reads the one it was not sent as `undefined`.

### Exclusive foreign keys (`@@arc`)

```
@@arc([orderId, productId])                                  exactly one is set
@@arc([orderId, productId], optional: true)                  at most one — the row may point at nothing
@@arc([orderId, productId], message: "an order or a product")  the sentence a form shows
```

**The question it answers is *this row points at an Order or a Product*.** The
reach for that is usually a polymorphic pair — a `subjectType` naming a model and
a `subjectId` holding a key — and the pair keeps none of what a relation is for:
no foreign key, so nothing refuses an id that was deleted; no `onDelete`, so
something has to sweep the orphans and that something is a job, because the
database will not; and no `include`, so reading the subject is a second query per
type.

**An arc keeps all three, because the members are ordinary relations.** Each is a
real `@relation` with a real `onDelete`, and the only thing the attribute adds is
the rule that exactly one of them is set — emitted as a table CHECK counting the
non-null members. So it holds where every constraint in this section holds:
against a job on `db.`, a migration, a seed, an atomic operator, and against
`asSystem()`, which drops the gate and every row policy and cannot drop a
CHECK.

```lite
model Tag     { id Int @id  attachments Attachment[] }
model Order   { id Int @id  attachments Attachment[] }
model Product { id Int @id  attachments Attachment[] }

model Attachment {
  id        Int      @id
  tagId     Int
  tag       Tag      @relation(fields: [tagId], references: [id], onDelete: Cascade)

  orderId   Int?
  order     Order?   @relation(fields: [orderId],   references: [id], onDelete: Cascade)
  productId Int?
  product   Product? @relation(fields: [productId], references: [id], onDelete: Cascade)

  @@arc([orderId, productId])
}
```

**Members must exist and must be optional.** A required member is refused at
parse, because a column that is always set is always the answer — with two of
them the arc can never be satisfied, and with one among optionals it is not a
choice. An unknown member is refused by the same check that covers every
`@@`-attribute naming a field, so a renamed column fails at parse rather than at
migration time against a table you are no longer looking at.

**The message is derived when you do not write one** — `exactly one of orderId,
productId must be set`, or `at most one … may be set` under `optional: true`.
That is better than the generic sentence and worse than domain language, so write
`message:` where a person will read it. As with `@@check`, the expression stays
on `err.constraint` for the developer and out of the message: a rule spanning
columns marks no single box, so it is a record-level error.

**One column per member, and it does not scale far.** Six is uncomfortable and
ten is a mistake. That ceiling is the useful part of the design: reaching it
means the set of things this row can point at is *open*, and an open set is the
one case no relation can serve — there, the polymorphic pair is the honest
answer, along with the sweep job and the absence of integrity it comes with. See
`references/Tag.lite`, which argues both sides at the file somebody copies.

**When you do take the pair, make the discriminator an `enum`.** There is no
foreign key on it by construction, so the type column is the one thing left that
can carry a rule — and an enum emits a table CHECK, which holds where every
constraint in this section holds: against a migration, a seed, an atomic
operator and `asSystem()`. It also reaches the browser as a set, so a generated
form offers a picker instead of a text box for a model name.

```lite
enum NoteSubject { Order Product }

model Note {
  id          Int         @id
  subjectType NoteSubject
  subjectId   Int
  @@index([subjectType, subjectId])
}
```

`@@check("subjectType IN ('Order', 'Product')")` is the same enforcement where
the values are not identifiers. Neither buys integrity — the *id* is still
unenforced and the sweep is still owed — but it is the difference between *this
points at something* and *this points at nothing and nobody noticed*.

**Leave it a `String` only where the set grows with every model you add**: an
audit trail naming the service that wrote the row is that case, and an enum
there refuses the first row a new service writes. `fli check`'s
`polymorphic-subject` asks the question and takes a baseline entry for the
answer. Measured across seven published schemas, the genuine case is rare —
ERPNext declares the target set for 17 of its 78 polymorphic fields and leaves
61 unconstrained, and the split is not the domain: `party_type` is declared
closed twice and left open sixteen times in the same codebase.

### Transforms (applied before validation + write)
```
@trim    @lower    @upper    @slug
```

### Annotations
```
@syntax(sql)                     semantic — the text is in this syntax: md, sql, js, html… (no validation)
@hardDelete                      on relation field: hard-delete children in @@softDelete(cascade)
@trail(dbName)                     field-level audit trail to a trail database
```

## `@minItems` / `@maxItems` on a relation — how many children

The same two words that bound a `Json` array bound a relation's child rows:

```lite
model Order {
  id    Int         @id
  total Int
  lines OrderLine[] @minItems(1) @maxItems(50)
}

model OrderLine {
  id      Int   @id
  orderId Int
  order   Order @relation(fields: [orderId], references: [id], onDelete: Cascade)
  amount  Int
}
```

**The count is graded once, when the outermost write unit commits.** It cannot
be graded at the statement that creates the parent, because the children do not
exist yet, and it cannot be graded at the one that inserts the last child,
because nothing says it was the last. A parent made from the child's side,
`orderLine.create({ data: { amount: 1, order: { create: { … } } } })`, has its
child by then. Outside `$transaction` a single call is
that unit, so the rule reads the same everywhere — and the practical
consequence is worth knowing before you meet it:

```js throws
// Refused. An Order with no lines cannot exist, so this create cannot either —
// refused before the INSERT, naming the spelling that works.
await db.order.create({ data: { total: 10 } })
```

```js
// Accepted. The children are in the same call.
await db.order.create({ data: { total: 10, lines: { create: [{ amount: 10 }] } } })
```

```js throws
const { id: orderId } = await db.order.create({ data: { total: 10, lines: { create: [{ amount: 10 }] } } })

// Refused: the order is left with none.
await db.orderLine.deleteMany({ where: { orderId } })
```

```js
const { id: orderId } = await db.order.create({ data: { total: 10, lines: { create: [{ amount: 10 }] } } })

// Accepted: the unit is the transaction, and by the end the order has one.
await db.$transaction(async tx => {
  await tx.orderLine.deleteMany({ where: { orderId } })
  await tx.orderLine.createMany({ data: [{ orderId, amount: 20 }] })
})
```

**What is counted is what a read would answer.** A soft-deleted child is not a
child and a template is not an order, so `remove()` on the last line is refused
and `restore()` can push a parent over its maximum. A cascade takes the parent
with the children, so a parent that no longer exists is held to nothing.

**`asSystem()` is graded**, because a bound is a statement about the data — the
line `@@check` and `@@arc` already sit on. `asSystem().sql` is not: a COUNT over
another table cannot be a SQLite CHECK, so this is litestone's rule rather than
the table's.

**A bound with no key to count through is a parse error.** A to-one relation
holds a single row, and an implicit many-to-many keeps its rows in a join table
the schema does not name — declare that model and put the bound on its list
field. Two relations to the same model resolve through the relation's own name.

**Only parents a write unit TOUCHED are counted.** Adding a bound to a relation
whose rows already break it changes nothing until the next write reaches one of
them, which makes it a contract for `fli release:check` rather than an expand.

## Naming conventions

**Model names** are `PascalCase` singular:

```lite
model User             { id Int @id }
model ServiceAgreement { id Int @id }
model BlogPost         { id Int @id  title String }
```

**Client accessors** are `camelCase` singular — always, regardless of config:

```js
await db.user.findMany()
await db.serviceAgreement.findFirst()
await db.blogPost.create({ data: { title: 'Hello' } })
```

**Table names** are `snake_case` of the model name by default:

| Model | Table | Accessor |
|---|---|---|
| `User` | `user` | `db.user` |
| `ServiceAgreement` | `service_agreement` | `db.serviceAgreement` |
| `BlogPost` | `blog_post` | `db.blogPost` |

With `pluralize: true` passed to `createClient`, table names are pluralized. The CLI reads the same key from `litestone.config.js`, so a client built without it disagrees with the tables `migrate` made:

| Model | Table | Accessor |
|---|---|---|
| `User` | `users` | `db.user` |
| `ServiceAgreement` | `service_agreements` | `db.serviceAgreement` |
| `Category` | `categories` | `db.category` |

`@@map("custom_name")` always wins over any derivation — use it for irregular plurals or legacy table names:

```lite
model Person {
  id Int @id
  @@map("people")    // table: people, accessor: db.person
}
```

## Model attributes

### Database routing
```
@@db(dbName)                     assign to a named database block
@@external                       table managed outside Litestone — queryable, no DDL/migrations
```

### Table structure
```
@@index([col1, col2])            composite index (partial on soft-delete tables automatically)
@@index([a, b(sort: Desc)])      a per-column DIRECTION. SQLite walks a b-tree either way,
                                 so one column never needs it; a COMPOSITE index whose
                                 columns disagree does, and that is the only shape it is
                                 for. Prisma's spelling, and ZenStack v2 and v3 declare
                                 @@index byte-identically and mark it @@@prisma — inherited
                                 unchanged — so an imported schema carries it through.
                                 `Asc`/`Desc`; lowercase is the client's own orderBy word
                                 for the same thing and is accepted. The index NAME is
                                 derived from the columns and not from the directions, so
                                 adding one does not rename an existing index — the
                                 migrator sees the change, drops and recreates
@@index([col], where: <expr>)    a PARTIAL index — it holds only the rows the predicate
                                 admits, so it is smaller, cheaper to maintain, and can
                                 express what a full index cannot. The predicate is the
                                 @@scope expression language, narrowed to what a partial
                                 index can actually be REACHED by: SQLite proves that a
                                 query implies the index when it PREPARES the query, and
                                 litestone binds every value in a `where` except a null
                                 test — so a predicate comparing against a value would be
                                 matched by nothing and maintained on every write. Refused
                                 at parse, therefore, along with auth() (one index, every
                                 caller), now() (SQLite refuses a non-deterministic index
                                 predicate) and anything compiling to a subquery. What is
                                 left is `col == null`, `col != null`, `col == true`,
                                 `col == false`, and those joined with && or ||. On a
                                 soft-delete model the declared
                                 predicate is ANDed with `deletedAt IS NULL` rather than
                                 replacing it. Two @@index over the same columns derive one
                                 index name whatever their predicates, and the second is
                                 refused. See docs/performance.md § Partial indexes
@@id([col1, col2])               the row's identity IS the tuple — see § A key that is a
                                 tuple below
@@unique([col1, col2])           composite unique constraint. A NULLABLE member is
                                 refused at parse: two NULLs never compare equal, so rows
                                 that leave it unset are all distinct to the index and the
                                 constraint holds only where it was never in doubt. Give
                                 the column a @default, or say the shape is deliberate —
@@unique([a, b], nullsDistinct: true)
                                 SQL's own word for what SQLite does, and it changes no
                                 emitted SQL. Single-column @unique over an optional column
                                 is untouched: unique-when-present has one reading
@@unique([a], where: expr)       …or the other answer to the same question: the constraint
                                 holds over the rows the predicate admits and says nothing
                                 about the rest. *At most one OPEN row per parent* is
                                 `where: effectiveTo == null`, and the nullable column moves
                                 OUT of the tuple to get there. Not combinable with
                                 nullsDistinct — a predicate already says which rows are
                                 constrained. See § Conditional uniqueness below
@@unique([a], "sentence")        any form takes a trailing message: the 409's sentence
                                 in place of "a is already taken"
@@map("table_name")              custom DB table name
@@label(fullName)                which column identifies a row to a person — what a
                                 (a list, `@@label([group.name, label])`, is joined with " · "
                                 a null part dropped; an entry may be ONE hop through a
                                 to-one relation, its far column held to the same rules)
                                 picker SHOWS for a foreign key. FHIR calls it `display`.
                                 A field NAME, not a caption (that is @label on the field).
                                 Must be a String column the database can order and match:
                                 a relation, an array, an enum, a non-String, @computed,
                                 @transient, @guarded, @encrypted, @hashed and @omit(all)
                                 are each refused BY NAME at parse. A @generated one is the
                                 case it exists for. Undeclared, the client guesses from
                                 eight conventional column names and says that it guessed
@@noStrict                       opt out of STRICT mode (strict is the default)
```

### Conditional uniqueness (`@@unique(where:)`)

*At most one open window per employee.* *One current price per plan.* *One
active membership per person.* Every one of those is uniqueness over SOME rows,
and it is what effective dating is built on.

```lite
model PayWindow {
  id            Int       @id
  employeeId    Int
  effectiveFrom DateTime
  effectiveTo   DateTime?

  @@unique([employeeId], where: effectiveTo == null)
}
```

**The nullable column moves out of the tuple.** The near miss is
`@@unique([employeeId, effectiveTo])`, which is refused: `effectiveTo` is null on
exactly the row that matters and two NULLs never compare equal, so the tuple
constrains the CLOSED rows and nothing else. `nullsDistinct: true` declares that
on purpose; `where:` is the other answer, and the two cannot both be given.

**One word, two mechanisms.** A plain `@@unique` is emitted inside `CREATE TABLE`
as a table constraint. No SQL dialect takes a predicate on one, so this form is a
standalone `CREATE UNIQUE INDEX … WHERE` — which is worth knowing three times
over: it migrates by one DROP and one CREATE where a table constraint rebuilds the
table, it does **not** make a relation one-to-one (a constraint holding over some
rows does not say *at most one row per parent, always*), and it is read back as an
index rather than as declared uniqueness.

**It may compare against a value, where `@@index(where:)` may not.** A partial
index earns its place by being matched, and SQLite has to prove a query implies it
at PREPARE time; enforcement on INSERT never consults the planner. So
`where: status == "active"` is a correct constraint that happens to be a useless
read path, and the same predicate on `@@index` is nothing but a useless read path.
The literals are inlined into the emitted DDL, because SQLite prohibits a bound
parameter in a partial index predicate. `now()` and `auth()` are refused by name —
SQLite accepts a clock there, and a constraint whose coverage moves under a row
that never moved is a duplicate.

**`@@softDelete`'s clause is not ANDed in.** On an `@@index` it is, because that
clause is what makes the index reachable on such a model. Here the predicate IS
the constraint, and ANDing it would free the `@unique` slot a soft-deleted row
holds — which is the derivation `FJS-204` refused. Uniqueness among live rows is
`where: deletedAt == null`, written by you.

**A trailing string is the refusal's sentence.** A second active bet otherwise
answers `Bet: productId is already taken` — true of the column and silent about
the slot, which is the whole meaning of the predicate:

```lite
model Bet {
  id        Int    @id
  productId Int
  status    String

  @@unique([productId], where: status == "active", "this product already has an active bet")
}
```

The message replaces the per-field sentence in `errors[]` and the summary's
tail; the predicate goes on `err.constraint`, for the developer, as a CHECK's
expression does. Every `@@unique` takes one, plain or partial. Two declarations
over one column set carrying different messages are refused at parse: SQLite's
refusal names the columns and not the index, so it could not say which fired.

**Adding one is a contract for `release:check`**, like any row invariant: the
release still serving knows nothing about it and writes rows the new one forbids.
Removing one is an expand. A predicate ADDED where there was none is an expand
(the constraint now covers fewer rows); one REMOVED is a contract; a move between
two predicates is `unknown`, because whether one implies the other is implication
between two SQL expressions.

### A key that is a tuple (`@@id`)

Where a row is identified by several columns together — a membership, a join
table with its own columns, a partitioned table, a reading keyed by
`(key, action)` — the key is declared once at the model level:

```lite
model Membership {
  orgId  String
  userId String
  role   String

  @@id([orgId, userId])
}
```

**It is sugar over `@id` on each named field**, and that is what makes it cheap:
several `@id` fields is a shape the rest of the package already handles, so a
composite key works through `findUnique({ where: { orgId, userId } })`, a
relation, an `include`, `@@softDelete` and the migrator with nothing taught to
any of them. Litestone's own implicit many-to-many join table has been one of
these since it was written.

**What it adds over marking the fields is the key's column ORDER.** A primary key
builds an implicit index, and an implicit index is prefix-matched like any other:
`PRIMARY KEY (orgId, userId)` answers `WHERE orgId = ?` and the swap does not.
With `@id` on the fields the key order is the *field declaration* order, which is
a different fact about the model — so there was nowhere to say it, and
`litestone introspect` read `PRIMARY KEY ("userId","orgId")` off a real table and
wrote a schema that builds it the other way round, silently
([FJS-561](../../../ISSUES_ARCHIVE.md#fjs-561)).

It is also the spelling Prisma, Rails and raw DDL all use, so `litestone import`
carries the key across instead of inventing `id String @id @default(cuid())`
plus a `@@unique` — which is a *different* statement, because it admits a second
identity for the same tuple.

Five things are refused at parse, each because it would be a key that does not
identify a row:

| Written | Why |
| --- | --- |
| `@@id([a, b])` beside `@id` on a field | two answers to *what identifies a row* |
| `@@id` twice | a row has one identity — name every column in one |
| a nullable member | SQLite permits a NULL in a primary key on a rowid table, and there is no `nullsDistinct` reading of one. `@@unique([...], nullsDistinct: true)` is the spelling for *unique when present* |
| a relation field | a primary key is over columns — name the foreign key beside it |
| an array, or a `@computed` / `@transient` / `@from` / `@derived` field | an array is stored as JSON text, so the key would be over a serialization; a virtual field is not a stored column at all |

**Changing one is a table rebuild**, order included — there is no `ALTER` that
reaches a table constraint. See [migrations.md](migrations.md) § *Uniqueness the
table declares itself*.

A model whose key is a tuple cannot yet be served as a REST resource: junction
and sierra each carry a single `idField`, and `/{service}/{id}` has one slot. The
Data realm is complete; the API and UI realms are not.

### Soft delete
```
@@softDelete                     requires deletedAt DateTime? field
@@softDelete(cascade)            cascade remove/restore through FK children
```
See [soft-delete.md](./soft-delete.md).

**It indexes the column itself**, partially, over live rows — so
`@@index([deletedAt])` beside it is refused at parse rather than emitted: both
derive `idx_<table>_deletedAt` and the second `CREATE INDEX` fails inside
SQLite, on a schema nothing objected to (`FJS-480`). A composite leading with
the column (`@@index([deletedAt, status])`) derives a different name and is an
ordinary index. Every index on a soft-delete table gets the same
`WHERE "deletedAt" IS NULL` clause.

### Templates
```
@@hasTemplates                   adds isTemplate Boolean @default(false)
@@hasTemplates(field: "isPreset")  same, under a name you choose
```

The categorical *definition vs instance* pattern. A quote template and a quote
are the same shape, so they are the same table, and the marker column says which
one a row is. **Every read and every write excludes templates by default** —
reporting, list screens and operational queries see only real rows without
saying so — and both take the same two flags to opt out:

```lite
model Quote {
  id    Int @id
  total Int @default(0)

  @@hasTemplates
}
```

```js
const { id } = await db.quote.create({ data: { total: 1, isTemplate: true } })
const data   = { total: 2 }

await db.quote.findMany()                            // instances
await db.quote.findMany({ withTemplates: true })     // instances + templates
await db.quote.findMany({ onlyTemplates: true })     // templates

await db.quote.update({ where: { id }, data, withTemplates: true })   // edit a template
await db.quote.updateMany({ where: {}, data, onlyTemplates: true })   // edit all templates
await db.quote.delete({ where: { id }, withTemplates: true })         // destroy one
```

**Writes take the flags because a template is a live row, not an end state.**
That is the difference from `@@softDelete`, which the flags otherwise mirror
exactly: a deleted row is out of play and `restore()` is its way back, so
"cannot be edited" is coherent there. A template is a parallel category you
maintain — the thing every instance was cloned from — and the marker is
writable, so an instance can be promoted and a template demoted:

```js
const { id } = await db.quote.create({ data: { total: 1 } })

await db.quote.update({ where: { id }, data: { isTemplate: true } })                        // promote
await db.quote.update({ where: { id }, data: { isTemplate: false }, withTemplates: true })  // demote
```

`asSystem()` does **not** lift the filter. It lifts the access rules —
`@@gate`, `@@allow`/`@@deny`, `@guarded` — and this is not one; it shapes which
rows a statement is about. The flags are the only way past it, for every client.

A `@from(Target, …)` reads its target the way the target reads: templates are
out unless the `@from` declares `withTemplates: true`.

### The window

```
@@expires(expiresAt)                               dead from a moment on — IMPOSED
@@effective(from: effectiveFrom, to: effectiveTo)  in force inside a window — ASKED
```

**Two words for one predicate with two defaults** (`FJS-D352`). The predicate is
the same — `from <= at AND (to IS NULL OR to > at)`, half-open, so a row opening
on the instant another closes belongs to exactly one of them. What differs is
what a read that states nothing gets, and only the author knows which a model is:
whether a row outside its window is **dead** or **history**.

**`@@expires` is imposed.** A hold, a session, a reset token: nothing points at
an expired row, and the read that forgot the filter would hand out a dead
credential. Every read AND write filters to the rows not yet expired, at `asOf`
— unstated, the client's own clock, which is what makes expiry testable:
`env.clock.advance()` moves it, where a `new Date()` written into a service
moves nothing. **Mint the deadline from the same clock**: `db.$now()` is the
client's clock as a `Date`, and a deadline written as `Date.now() + ttl` lapses
on the host's clock while the window reads the client's — they agree
everywhere but the test that moves one.

```lite
model Hold {
  id        Int      @id
  expiresAt DateTime

  @@expires(expiresAt)
}
```

```js
await db.hold.create({ data: { expiresAt: new Date(db.$now().getTime() + 15 * 60_000) } })
await db.hold.findMany()                                      // not yet expired
await db.hold.findMany({ asOf: '2026-06-01T09:00:00.000Z' })  // … as of then
await db.hold.findMany({ withExpired: true })                 // every row
await db.hold.deleteMany({ onlyExpired: true })               // the sweep
```

**A hard `delete` applies it** — the one place this parts company with
`@@softDelete`, which `delete` bypasses by design: soft delete's bypass is the
contract of `delete` against `remove`, and this declares no verb for one to be
the counterpart of. So a delete keyed on a person means their unexpired rows,
and a purge — *sign out everywhere* — says `withExpired`. A delete that removes
no rows still answers a count, so a forgotten flag is silent.

**`@@effective` is asked.** A price, a pay window, a tax band: a row outside its
window is the price a subscriber is still paying, the terms a payslip was
computed under — pointed at and listed far more often than filtered. Imposed,
the pointer answers null and nothing says so. So a read that states `asOf` gets
the rows in force at that moment, and a read that states nothing gets them all:

```lite
model PayWindow {
  id            Int       @id
  employeeId    Int
  effectiveFrom DateTime
  effectiveTo   DateTime?

  @@effective(from: effectiveFrom, to: effectiveTo)
}
```

```js
const employeeId = 1

await db.payWindow.findMany({ where: { employeeId } })                    // the history
await db.payWindow.findFirst({ where: { employeeId }, asOf: '2026-03-31' })  // in force then
await db.payWindow.findMany({ asOf: '2026-03-31', onlyExpired: true })    // … and not
```

`onlyExpired` is the **complement**, not *past its end*: it holds the rows whose
window has not opened yet as well as the ones whose window has closed. On an
`@@effective` model it needs `asOf` and is refused without one — there is no
moment to be out of force at until the read states it. An include and a `_count`
never filter an `@@effective` target, since neither takes `asOf`.

`from:` is required. `@@effective(to: expiresAt)` is refused at parse and names
`@@expires`, because the line reads as an expiry and would otherwise behave as a
window nobody asks — an expired session read back as live. A model declares one
of the two.

**Both edges are the same KIND**, and a pair that disagrees is refused at parse.
A `DateTime` window is read at an instant and a `String @date` window at a plain
date, so `asOf` carries whichever the model is — a price changes at a moment, a
salary changes on a day. No zone is spent on a stated `asOf`: the caller is
already on the side the column is on. The one default that owes a zone is an
`@@expires` over days, where *today* is derived from an instant; it reads UTC.
An `@@effective` window has no default to owe one. A model with no window answers
every row at either kind, and refuses an `asOf` that is neither.

`asSystem()` does **not** lift either, for the reason it lifts neither
`@@softDelete` nor `@@hasTemplates`: it lifts the access rules, and a window
shapes which rows a statement is about.

**They imply nothing else.** *At most one open row per parent* is
`@@unique([parentId], where: effectiveTo == null)`, ordering the pair is
`@@check`, and nothing here schedules anything — Caravan owns the clock.

**A `@from` over an `@@expires` model is refused** unless it states its own
`where:`. A `@from` compiles once at startup into SQL with no binds, so it cannot
read the client's clock; filtering it with SQLite's would give one model two
clocks that agree in production and disagree under exactly the frozen clock a
test stages expiry with. The refusal names the `where:` to write. An
`@@effective` target is not refused — nothing filters it without a stated
moment, so a `@from` over every row reads it the way it is read.

**What neither reaches is a broadcast that nothing triggers.** `$inWindow` is
asked at the fan-out, so a frame about an expired row is not sent — except a
removal, which is sent anyway, because suppressing it strands the row in every
tether already holding it. A row that expires with no write behind it announces
nothing at all, and no tether learns it fell out ([`FJS-1274`](../../../ISSUES_ARCHIVE.md#fjs-1274)).

### The commitment

```
@@commitment(abandon,            on: createdAt + 14d)
@@commitment(lapse,              on: dueOn + graceDays, while: held == false)
@@commitment(subscription.lapse, on: dueOn + graceDays, while: status == 'issued')
```

**A transition the system owes a row at a time** (`FJS-D353`). The window
changes what a read COUNTS and writes nothing; a commitment is the clock causing
a WRITE. The first argument names a transition on this model's `@@transitions`,
so the from-state is the guard — a paid order owes no `abandon` however old —
and the optimistic lock on the transition is the once-ness. A row may carry
both on one date: the window is the truth for reads, the transition is the
record that catches up.

**The move may be on the row a to-one relation reaches** (`FJS-D362`):
`subscription.lapse` on an `Invoice` is the invoice's deadline and the
subscription's transition. Only the target crosses — `on:` and `while:` still
read the declaring row — and the TARGET's from-state is what guards it, so
with two unpaid invoices the oldest fires the lapse and the later one then owes
nothing. A null relation owes nothing, and a to-many relation is refused
because it names no one row.

`on:` is a time column of the row, optionally moved by a duration literal or by
a column of the SAME row (`FJS-D355`). The column is a required `Int` carrying a
duration `@unit` and `@immutable`, stamped when the terms are agreed — the grace
on an invoice is a receipt, so editing the plan does not move a deadline
somebody was already given. Never a hop: the read is one table.

```lite
enum OrderStatus { pending  paid  abandoned }

model Order {
  id        Int         @id
  status    OrderStatus @default(pending)
  createdAt DateTime    @default(now())

  @@transitions(status, pay: pending -> paid, abandon: pending -> abandoned)
  @@commitment(abandon, on: createdAt + 14d)
}

enum InvoiceStatus { issued  lapsed }

model Invoice {
  id        Int           @id
  status    InvoiceStatus @default(issued)
  dueOn     String        @date
  graceDays Int           @unit(d) @immutable

  @@transitions(status, lapse: issued -> lapsed)
  @@commitment(lapse, on: dueOn + graceDays, while: status == 'issued')
}
```

```js
const { id } = await db.order.create({ data: { createdAt: '2026-09-01T00:00:00.000Z' } })

await db.order.due()                                             // owed by now
await db.order.due({ by: '2026-10-05T00:00:00.000Z' })           // … by then
await db.invoice.due({ timeZone: 'Pacific/Auckland' })           // a day kind, read there
await db.order.due({ where: { id } })                            // this row, asked again
// → [{ transition: 'abandon', id: 1, dueAt: '2026-09-15T00:00:00.000Z',
//      target: { model: 'Order', accessor: 'order', transition: 'abandon', id: 1 } }]
```

`due()` answers oldest `dueAt` first, ties by transition then id, so a backlog
fires in the order it fell due. It makes no transition. It is a read through `findMany`, so the caller's
gate and policies apply and the sweep asks it of a system client; a row it
returns may have moved before anybody acts, which is why a fire asks again with
`where`. **Units follow the anchor's kind**: `mo`/`yr` are refused on a
`DateTime` (a month needs a zone the expression does not have) and the sub-day
units on a `String @date`. A month lands on the same day or the month's last,
as `addToDate` does — SQLite's own `+1 months` overflows January 31st into March,
so the SQL spells the clamp out. **A day is owed at midnight in a zone**:
`due({ timeZone })` for every row, or the row's own where the anchor is
`@zoned` — `on: periodEnd + graceDays` over `periodEnd String @date
@zoned(customer.timeZone)` closes a Tokyo customer's invoice at Tokyo's midnight
and a Los Angeles one's at its own, from one sweep, and a row whose zone is null
is read in the call's. `while:` reads this row alone; `auth()`, `now()`
and a relation are refused by name. It emits no DDL, and nothing in the schema
names a job: the sweep is the API realm's, and Caravan owns the clock.

### Full-text search
```
@@fts([field1, field2])          FTS5 virtual table + sync triggers
```
See [full-text-search.md](./full-text-search.md).

### Authorship
```
@@createdBy                      adds createdById + createdBy, stamped on create
@@updatedBy                      adds updatedById + updatedBy, restamped on every update
@@createdBy(owner)               same pair, named ownerId + owner
@@updatedBy(as: "editor")        same, long form
```

Sugar. Each one expands at parse time into the two fields you would otherwise
hand-write — a nullable FK carrying the stamp, and a named relation to the
`@@auth` model:

```lite
model User { id Int @id  name String  @@auth }

model Doc {
  id    Int    @id
  title String
  @@createdBy
  @@updatedBy
}
```

…is exactly:

```lite
model User { id Int @id  name String  @@auth }

model Doc {
  id          Int    @id
  title       String
  createdById Int?   @createdBy
  createdBy   User?  @relation("Doc_createdBy", fields: [createdById], references: [id])
  updatedById Int?   @updatedBy
  updatedBy   User?  @relation("Doc_updatedBy", fields: [updatedById], references: [id])
}
```

Nothing downstream knows the attribute existed — DDL emits both foreign keys,
`include: { createdBy: true }` resolves the row, typegen and JSON Schema see
ordinary fields.

- The FK type is copied from the `@@auth` model's `@id`, so an `Int` id and a
  `String @default(uuid())` id both land right.
- Both columns are **nullable**. `asSystem()` writes and anonymous creates have
  no author, and a `NOT NULL` here would break every seeder and backfill.
- The relations are **named** (`"<Model>_<base>"`) because a model carrying both
  attributes has two relations to the same model, which is otherwise ambiguous.
  A model marked `@@auth` may author itself.
- A field you declare yourself under either name **wins and is left alone** —
  write `createdById String? @createdBy @omit` and you still get the relation
  for free.
- Without a model marked `@@auth`, both are a schema error.

Every write path runs the stamps — `create`, `createMany`, `update`,
`updateMany`, `upsert` and `upsertMany`. In `upsertMany` an insert is stamped
and a conflict is treated as what it is: `@updatedBy` moves, and the create-time
columns (`@createdBy`, `@default(auth().field)`) are held out of the
`ON CONFLICT … SET` list so the author survives. Name one in an explicit
`update: [...]` and it moves anyway — that is a deliberate request.

### Access control
```
@@gate(R.C.U.D)                level-based access (read.create.update.delete)
@@auth                           marks model as auth subject for auth() expressions
@@allow(read|'create'|'update'|'delete'|'all', expr)
@@allow(op, expr, "custom error message")
@@deny(read|..., expr)
@@deny(op, expr, "custom error message")
```
See [access-control.md](./access-control.md).

### Audit trail
```
@@trail(dbName)                    log all writes to a trail database
```
See [trail.md](./trail.md).

## Enums

```lite
enum Plan { starter  pro  enterprise }
enum Role { admin  member  viewer }

model User {
  plan Plan @default(starter)
  role Role @default(member)
}
```

### A member that is not an identifier

A closed set in the wild is usually written for a person to read, and a space is
all it takes to put it out of reach. So a member may be a quoted string:

```lite
enum PurchaseStatus {
  Draft
  "On Hold"
  "To Receive and Bill"
  Completed
}

model Order {
  status PurchaseStatus @default("To Receive and Bill")
  @@transitions(status, complete: "To Receive and Bill" -> Completed)
}
```

**The stored value IS the string.** There is no second name and nothing
translates: the CHECK constrains it, the JSON Schema enumerates it, a picker
renders it and the generated type is `'Draft' | 'On Hold' | …`. Postgres's own
enums work this way. Prisma answers the same problem with `@map` on the member,
which buys a separate code-name at the price of a bidirectional layer on every
read and write — and `@label` below already covers display, so the code-name
would be a third thing rather than a missing one.

Three rules, each of which exists because the alternative is quietly wrong:

- **A quoted member that IS a legal identifier is the same member.** `"Draft"`
  beside `Draft` is a duplicate, not two values — so an importer may quote
  everything and still emit a canonical schema.
- **The empty string is not a member.**
- **A move onto a quoted member must be named.** An unnamed move takes the name
  of its target, which reads on a bare member (`-> refunded` is `refund`) and
  says nothing as a sentence: write `complete: … -> "To Receive and Bill"`.

### Labeling a member

A member's own name is what a picker shows, which is fine while the code reads
as the words and useless the moment it does not. `@label` — the same attribute
a field takes — gives one member its human text:

```lite
enum Plan {
  starter     @label("Starter")
  pro         @label("Professional")
  enterprise  @label("Enterprise")
}
```

It is the only attribute a member may carry, and anything else is refused by
name. Labeling is per member and partial is normal: label the codes whose
spelling is not already the words and leave the rest, since a member with no
label falls back to its own name.

**A label is not a doc comment.** A doc comment above a member is its
*definition* — what the code means, for someone reading the schema — and travels
as documentation. A label is the short string a person sees in a picker. Both
can sit on one member:

```lite
enum Plan {
  /// Five seats, no SSO, monthly billing only.
  starter  @label("Starter")
}
```

The label reaches the browser as `x-labels` on the enum definition, keyed by
code, holding only the members that stated one — see `jsonschema.md`.

### A set of enum values

A field can hold *several* of the declared values. It is one declaration, and it
feeds the column, the API validation and the picker the same way a single-valued
enum does:

```lite
enum ReclaimTarget { logs  cache  artifacts }

model ReclaimRule {
  id      Int @id
  targets ReclaimTarget[]
}
```

Stored as a JSON TEXT column, typed `ReclaimTarget[]`, and published as
`{"type":"array","items":{"$ref":"#/$defs/ReclaimTarget"}}` — the `$ref` on the
items, so a picker reading the field's schema offers the whole vocabulary rather
than one choice. Membership is checked on every create and update, naming every
value that is not in the enum.

**There is no membership CHECK, and there cannot be.** Reading the elements of a
JSON array needs `json_each`, which is a table-valued function, and SQLite
forbids a subquery inside a CHECK. So the client is the boundary here — the same
tier `@minItems`, `@uniqueItems` and `Int[]` element typing already sit at. Raw
SQL (`db.asSystem().sql`) can write anything into the column.

Filter it like any other array column — see
[filtering.md](./filtering.md#array-fields):

```js
db.reclaimRule.findMany({ where: { targets: { has: 'logs' } } })          // holds this one
db.reclaimRule.findMany({ where: { targets: ['logs', 'cache'] } })        // holds either
db.reclaimRule.findMany({ where: { targets: { equals: ['logs'] } } })     // is exactly this
```

### State machines

An `Order` can go `pending → paid → shipped` but never `shipped → pending`, and only an admin can refund. Declare that once on the model and Litestone enforces it at the Data boundary:

```lite
enum OrderStatus { pending  paid  shipped  refunded  cancelled }

model Order {
  id     Int @id
  status OrderStatus @default(pending)

  @@transitions(status,
    pay:    pending         -> paid,
    ship:   paid            -> shipped,
    refund: paid            -> refunded @gate(5),
    cancel: [pending, paid] -> cancelled)

  @@gate(0)
}
```

- **The name is optional on an enum** — `pending -> paid` names itself after the target state. Name it when you want to call it: `db.order.transition(id, 'pay')`.
- **A `Boolean` column is a state machine too**, and it is the one every schema has. `@@transitions(isPrimary, promote: false -> true, demote: true -> false @gate(5))` — the two directions are routinely different authorities (suspend and unsuspend, publish and unpublish), which a single field `@allow(write, …)` answers with one predicate and this answers with two. A boolean move **must be named**: `-> true` says which value is written, not what a person did.
- **`from` takes a list** — `[pending, paid] -> cancelled`.
- **`@gate(N)`** is the minimum level allowed to make that particular move, on Litestone's 0–9 scale, written as a digit — `@gate(ADMINISTRATOR)` is refused with the `@gate(5)` it means (`FJS-D239`). It is a floor *on top of* `@@gate`'s update level, which had to pass to reach the write at all — shipping an order and refunding one are not the same authority.
- **`@gate(8)` on a move means the engine makes it through `asSystem()` and nothing else.** `getLevel` is clamped to 7, so SYSADMIN is refused by name — `TransitionGateError: 'build' … requires level 8, user has 7` — and a system context passes it, as it passes every gate on a move. `transitions(row)` reports `allowed: false` for one, so a screen offers the right buttons with nothing written. `@gate(9)` refuses everything, `asSystem()` included, which is a move declared for its from-state and never made.
- **`@system` on a move is the other way of saying *the engine decides this*, and it is usually the one you want.** It means what `@system` means on a column: the application makes the move, its caller does not, and the application says so on the call — `transition(id, name, { system: true })`, which becomes `system: [field]` on the update underneath, so writing the column directly is refused and permitted by exactly the same rule. The difference from `@gate(8)` is the whole point: the move runs on the CALLER's own client, so the model gate, the row policies and the audit actor all still apply, where `asSystem()` drops all three to make one move. Refused with `TransitionSystemError` (403), which is a separate class from the gate's 403 because no caller at any level can answer it. `transitions(row)` reports `refusedBy: 'system'`, and `x-transitions` carries the flag, so a browser renders no button rather than a disabled one — the one verdict on that side that is not permissive-when-unknown.
- **The two compose, and they answer different questions.** `@gate(N)` is *how senior must a caller be*; `@system` is *whose decision is this*. `@system @gate(5)` is the person-REQUESTED engine move — somebody presses *sync*, a provider's answer picks the move — which is the shape `@gate(8)` cannot express at all. Declaring `@system` with `@gate(8)` or `@gate(9)` is refused at parse: those admit no caller, which contradicts it. So the filter that separates the two halves of a machine is **every move carrying neither `@gate(8)` nor `@system`** (`FJS-D150`, `IDEAS/shipped/permission-sets.md`).
- **`@stamps(sentAt)` on a move records WHEN it was made** (`FJS-D975`). The named `DateTime` columns get the clock in the move's own `UPDATE`, as `@updatedAt` does, whether the move came from `transition(id, name)` or from an `update()` that lands it, so a direct `transition()` cannot leave the column null and a `@@check` requiring it holds in the same statement. The column is the engine's: a payload naming it is refused by name (`ValidationError`). Move-keyed, so two moves into one state can stamp different columns, and `@@allow(update, … status == 'draft')` does not hide the row from the stamp because there is no second write.
- **`@stamps(…, by: submittedById)` records WHO** (`FJS-D1699`, `FJS-3693`). The same `UPDATE` writes `ctx.auth.id` into the named column, so a four-eyes policy compares `approvedBy1Id` to `auth().id` over a column no hook writes. The column must be `@system` or `@guarded`, else a caller could name the actor, and a payload naming it is refused as a stamped clock column is. No principal leaves it as it was (a bare `asSystem()`, a `service` principal); `db.$setAuth(user).asSystem()` still names `user`.
- **`lastMover: lastMovedById` keeps who made the machine's LAST move** (`FJS-D1731`, `FJS-3694`). Declared once among the moves — `@@transitions(status, lastMover: lastMovedById, submit: draft -> submitted, …)` — and every move writes `ctx.auth.id` into it in the same `UPDATE`, with `by:`'s column rules, payload refusal and no-principal case. A non-move edit leaves it, which is what `@updatedBy` cannot do, so under `@@deny(update, status == 'submitted' && lastMovedById == auth().id)` a manager's edit does not make the manager the mover, and the submitter cannot approve (or otherwise update) the claim until somebody else moves it. A rule keyed to one move rather than a state is `FJS-3692`. A `declaredBy:` machine does not keep one.
- **`while: <predicate>` refuses a move while the predicate fails, and `unless:` while it holds** (`FJS-D1286`). `merge: open -> merged while: isChecksGreen == true` and `resolve: open -> resolved while: component.lastCheckOk == true` read the stored row and one to-one hop, in the predicate grammar `@@allow` uses, and NULL refuses in both spellings. It is graded only on the write that makes the move, so a later write to the merged row is not graded by it — a `@@require(postUpdate, …)` in its place grades every write after. It is the move's last clause, after its attributes. It is integrity, so `asSystem()` is held to it as to the machine; it refuses with `TransitionGuardError` (409, not retryable), and the compare-and-swap carries it, so a guard that fails between the read and the write leaves the row where it was.

- **`@allow(<predicate>)` says who may make the move, asked of the row** (`FJS-D1025`). It is the policy language graded on the row as it stands BEFORE the move, beside the move's `@gate`, so `finalize: open -> final @allow(organization.memberships.some(userId == auth().id && role == 'finance'))` limits the move to finance members of the row's own organization and limits no other write — `@@allow(update, …)` is a WHERE over every write and cannot tell a move from an edit. It holds only on TRUE, so no `auth()` refuses. A refusal is the gate's: `TransitionGateError` with `allow: true` and `required: null`, and the message does not echo the predicate. `asSystem()` lifts it as it lifts `@gate`; with both declared, the level is asked first. `transitions(row)` grades it on the stored row and reports a refusal as `refusedBy: 'policy'`: it asks about this record, not the caller's level.

```js
import { createClient } from '@frontierjs/litestone'

const db = await createClient({ db: ':memory:', schema: `
enum InvoiceState { open  final }
model Organization {
  id          String       @id
  memberships Membership[]
  invoices    Invoice[]
}
model Membership {
  id             String       @id
  organizationId String
  organization   Organization @relation(fields: [organizationId], references: [id])
  userId         String
  role           String
  @@index([organizationId])
}
model Invoice {
  id             String       @id
  organizationId String
  organization   Organization @relation(fields: [organizationId], references: [id])
  state          InvoiceState @default(open)
  @@index([organizationId])
  @@transitions(state,
    finalize: open -> final @allow(organization.memberships.some(userId == auth().id && role == 'finance'))
  )
}
` })
const sys = db.asSystem()
await sys.organization.create({ data: { id: 'acme' } })
await sys.membership.create({ data: { id: 'm1', organizationId: 'acme', userId: 'ann', role: 'finance' } })
await sys.membership.create({ data: { id: 'm2', organizationId: 'acme', userId: 'bob', role: 'support' } })
await sys.invoice.create({ data: { id: 'i1', organizationId: 'acme' } })

const refused = await db.$setAuth({ id: 'bob' }).invoice.transition('i1', 'finalize').catch(e => e)
if (refused.name !== 'TransitionGateError' || refused.allow !== true) throw new Error('support should be refused')
const moved = await db.$setAuth({ id: 'ann' }).invoice.transition('i1', 'finalize')
if (moved.state !== 'final') throw new Error('finance should make the move')
```

Any move that isn't declared throws `TransitionViolationError`; a declared one the caller can't make throws `TransitionGateError` (which carries `status: 403`). The `WHERE` clause is narrowed to the from-state, so two concurrent writers can't both win — the loser gets a `TransitionConflictError`.

**A row starts at its column's `@default`, whoever creates it** (`FJS-D470`). `create`, `createMany`, `upsert`'s create half and `upsertMany` naming any other state throw `TransitionViolationError`, and the message names the entry. Without it a gated destination was reachable by starting there: a caller refused `approve` could create the row `approved`, and nothing on it said which path it took. A row that belongs further along is created at the entry and walked there by its moves. A machine whose column has no `@default` does not parse.

**`asSystem()` holds the machine and lifts only who may make a move** (`FJS-D502`). A system write is still a declared move from the row's current state, under the same compare-and-swap, and it fires the transition event and records the move's name in the audit trail like any other. What it lifts is a move's `@gate` and its `@system` marker — both statements about the caller. A row put where no move leads, such as a fixture reset or a repair, goes through `db.asSystem().sql`, the bypass that says it is one.

**`transition(id, name)` and an update carrying the column are the same write and not the same question.** The difference is one row state — the one the move was taking it to. Carrying the value a row already holds is legitimate on an update, because a form round-trips the whole row, so it is a silent no-op; asked for by NAME it means the move did not happen here, and the answer is a `TransitionConflictError`. Two opposite races arrive under that one class and `retryable` separates them, because `isStaleWrite()` reads it: `actual === to` means the move you asked for has already been made, so re-applying can never succeed (`retryable: false`), and any other value means the row simply moved and you should re-read and decide (`retryable: true`). The error carries `expected` (the move's from-states), `actual` (where the row is) and `move`.

**A named move is graded on its caller before its row.** A gate, a capability and `@system` are statements about the caller and the declared move — true whatever the row is doing — so `transition(id, 'refund')` from a caller below the level answers `TransitionGateError` rather than telling them the row is in the wrong state, which would be a refusal confirming state to somebody with no authority over the move. It applies to a named move alone: an ordinary update matching no `(from, to)` pair has identified no move, so there is no gate to consult (`FJS-611`).

> **`@gate` needs a level resolver.** A schema with any gated transition auto-installs `GatePlugin({ getLevel: FrontierGateGetLevel })` if you configure none — a declared gate that silently did nothing would be a fail-open default. The shipped resolver grades a signed-in caller with no `role` at `CREATOR(3)` and one with any `role` at `USER(4)`; `isAdmin`, `isOwner` and `isSystemAdmin` reach 5–7, and a `null` `verifiedAt` or `activatedAt` grades down to 1 or 2 (§ Levels in [access-control.md](access-control.md)). Pass your own `getLevel` to `GatePlugin` where standing is not those fields.

`updateMany` **refuses** a transitions-typed column rather than writing it ungraded — `BulkTransitionError`, 400. A bulk write matches rows without reading them, so there is no from-state to grade, and the skip took the per-move `@gate` and the `@system` marking with it: a level-4 caller could make a `@gate(5)` move, a `@system` move and an undeclared move by asking `updateMany` instead of `update` (`FJS-671`). 400 rather than 403, because the verb is wrong rather than the caller — no level and no grant answers it. `upsertMany`'s `update:` half refuses with it; its insert half is a create, graded against the entry. **Every other column stays bulk-writable in the same call**, which is the power tool kept rather than removed. `asSystem()` is refused the column as well.

#### Asking what's legal

```js
const row = await db.order.create({ data: {} })
await db.order.transition(row.id, 'pay')

await db.order.transitions(row)   // or transitions(row.id)
// → [{ name: 'ship',   field: 'status', from: 'paid', to: 'shipped',   gate: null, system: false, allowed: true,  refusedBy: null },
//    { name: 'refund', field: 'status', from: 'paid', to: 'refunded',  gate: 5,    system: false, allowed: false, refusedBy: 'gate' },
//    { name: 'cancel', field: 'status', from: 'paid', to: 'cancelled', gate: null, system: false, allowed: true,  refusedBy: null }]
```

The legal next states for *this* record, for *this* caller. A move the caller can't make is returned with `allowed: false` rather than dropped — a disabled button is usually better UI than a missing one.

**Both halves of *may I* are graded, and `refusedBy` says which said no.** A move is an update, so a row policy refuses one exactly as a gate does: `@@allow(update, ownerId == auth().id)` on the model means somebody else's order offers no moves at all, and `refusedBy` is `'policy'` rather than `'gate'`. The two are different sentences on a screen — *you are not senior enough* and *not this record* — and a status code cannot carry the difference. A move the model's `@@capabilities` grid names, made by a caller whose `auth().capabilities` lacks `Model.move`, is `'capability'`, graded after the gate as the write grades it. `'gate'` covers two levels, the move's own `@gate` and the model's `update` gate under it, so a move with `gate: null` can still be refused by it. A move whose `while:` guard fails on the stored row is `'guard'`, asked last: it lifts when the record changes, not the caller.

The `update` policy is graded against the stored row, a column hidden from the caller included, so it is one evaluation per call. A `post-update` policy is graded against the row as it *would be* — the current row with that one column moved — so it is one per distinct target state, and it is the half that genuinely varies between moves.

> A policy this cannot evaluate in JS — a `check()` over a relation that isn't to-one — is treated as permissive, like every other affordance. The Data boundary refuses regardless.

The same list reaches the browser: `generateJsonSchema` emits `x-transitions` on the model, and Sierra's `resource.transitions(row, level)` returns the same shape — but it is the **gate half only**. `x-transitions` carries a gate and not a predicate — neither a row policy nor a move's `@allow` or `while:` — and a browser has no policy engine, so a move a policy refuses reads `allowed: true` there and 403s when pressed. That's a UI affordance either way — the server enforces regardless, and a screen that needs the graded list asks the server for it.

#### Declaring it on the enum instead

When one enum means the same thing everywhere it's used, declare the machine once and every model with a field of that type picks it up:

```lite
enum OrderStatus {
  pending  paid  shipped

  transitions {
    pay:  pending -> paid
    ship: paid    -> shipped
  }
}
```

This is shorthand: it desugars into a `@@transitions` on each model using the enum, so everything above applies unchanged. A model that declares its own `@@transitions` for that field overrides the enum's outright rather than merging.

**The two spellings differ in exactly one thing: a gate needs the model form**, because the same enum on two models would otherwise force them to share one authority level. Writing `@gate` inside the enum block is refused at parse and the message names the model form to write instead. Everything else — a from-list, an optional name, the compare-and-swap — is the same feature.

#### Moves a tenant declares

When every team edits its own workflow, the states and the moves are rows, and `declaredBy:` names the model holding the moves (`FJS-D365`). The declarer's shape is fixed: `fromId?` (null is an **entry**, where a new row may start), `toId`, an optional `gate Int?`, and the `scope:` column's twin.

```lite
model WorkflowTransition {
  id     Int     @id @default(autoincrement())
  teamId String
  fromId String?
  toId   String
  gate   Int?
}

model Issue {
  id      Int    @id @default(autoincrement())
  teamId  String
  stateId String
  @@transitions(stateId, declaredBy: WorkflowTransition, scope: teamId)
}
```

A write moving `stateId` must match a row of the issue's own team, checked inside the UPDATE's `WHERE`, so a move a team deletes mid-flight is not made and `asSystem()` is bound by it as by an enum machine. A create names one of the team's entries, or names none and takes the team's only one; with two entries it must name one. A move has no name in the file, so `transition(id, 'done')` and `transitions(row)` name it for its target. The field takes no `@default` — the entries are where a row starts — and it is not in the create schema's `required`. `x-transitions` does not describe a declared machine yet.

## Schema functions

Reusable named SQL expressions — define once, reference on any model:

```lite
function slug(text: String): String {
  @@expr("lower(trim(replace({text}, ' ', '-')))")
}

function fullName(first: String, last: String): String {
  @@expr("COALESCE({first}, '') || ' ' || COALESCE({last}, '')")
}

model User {
  firstName   String?
  lastName    String?
  displayName String  @fullName(firstName, lastName)  // → STORED generated column
}

model Post {
  title String
  slug  String  @slug(title)   // same function, different model
}
```

Generated columns are `STORED` in SQLite and indexable.

## Multi-file schemas

```lite
// schema.lite
import "./functions.lite"
import "./enums.lite"
import "./models/users.lite"
import "./models/posts.lite"
```

Paths resolve relative to the importing file. Circular imports are deduplicated. Use `parseFile()` when your schema uses imports so paths resolve correctly from the file's location.

## Doc comments

`///` triple-slash comments become JSDoc on generated TypeScript types and `description` in JSON Schema output:

```lite
enum Role { admin  member }

/// A registered user account.
model User {
  id    Int @id
  email String    /// The user's primary email address.
  role  Role      @default(member)
}
```

A `///` on the same line as a field documents that field, the last one in the model included; a `///` on its own line documents the field below it:

```lite
model User {
  id   Int @id
  role String    /// Access level — affects what the user can see and do.
}
```

## `@generated(a * b)` — arithmetic a screen can preview

`@generated` takes three languages, and **the quote says which** (`FJS-D1112`):
no quote is the expression language, backticks are a template, double quotes
are SQL. The first two reach the client as `x-litestone-generated`, so a form
can show a line's amount while it is typed — `resource.preview(draft)` in
Sierra — by the server's own rule rather than a copy of it. SQL text reaches
no client, because no client can run it.

```lite
model QuoteLine {
  id        Int @id
  unitPrice Int @money(USD)
  quantity  Int @scale(2)

  amount    Int @money(USD) @generated(round(unitPrice * quantity * 0.01))
}
```

The unquoted form is `+ - *` and `round()` over this row's numeric columns —
the arithmetic `@derived` and `@@allow` read (`FJS-D1107`), with a null operand
making the value null and `round` half away from zero, as SQLite rounds. There
is no `/`: a constant divisor is a decimal multiplier. Refused by name at
parse:

- **an Int column over a REAL value** — `unitPrice * quantity * 0.01` is REAL,
  which a STRICT Int column refuses at INSERT rather than at build; the
  refusal says to wrap it in `round()`
- **a String, Boolean, array or encrypted operand**, and a non-numeric column
- **anything wider** — a comparison, a ternary, `now()`, `auth()`. Those are
  SQL in double quotes, which stays legal and stays server-only

## ``@generated(`{a} {b}`)`` — a template, not SQL

Backticks are a template — the string the column produces. `{field}` means
this row's column here and in the quoted SQL form, so the delimiter changes
only what the text *around* the braces is.

The commonest `@generated` by a distance is a string joined out of two or three
columns, and the reason that shape earns a second language is not length. It is
the null rule:

```lite
model Person {
  id        Int     @id
  firstName String
  middle    String?
  lastName  String?

  fullName  String? @generated(`{firstName} {middle} {lastName}`)
}
```

`{field}` is a column and everything outside the braces is literal text. **A
NULL column takes the separator beside it**, so a person with no middle name
reads `Ada Lovelace` and one with only a first name reads `Cher`.

The hand-spelled version is what makes the point:

```
fullName String? @generated("trim(coalesce({firstName},'') || ' ' || coalesce({middle},'') || ' ' || coalesce({lastName},''))")
```

That is longer, and it is also **wrong** — a missing middle name leaves
`Ada  Lovelace` with two spaces, a plausible string with nothing to say it
happened. The template compiles to `concat_ws`, which drops a NULL
argument and its separator together.

### What it compiles to

Two shapes, both visible in `db/ddl.snapshot.sql`:

| template | SQL |
| --- | --- |
| `"{firstName} {lastName}"` | `concat_ws(' ', "firstName", "lastName")` |
| `"{code}-{year}"` | `concat_ws('-', "code", "year")` |
| `"[{code}-{year}]"` | `trim(coalesce('[' \|\| "code", '') \|\| coalesce('-' \|\| "year", '') \|\| ']')` |

Where every gap between fields is the same text and nothing sits outside them,
that is exactly `concat_ws`. A template with mixed or outer literals has no
single separator, so each field carries the text in front of it and the pair
vanishes together — `coalesce('-' || "year", '')` is empty when `year` is NULL,
taking the dash with it.

### It is a generated column, because it is one

The template compiles at parse and nothing below that point knows it happened:
a `GENERATED ALWAYS AS` column, `VIRTUAL` by default and
``@generated(`…`, stored)`` to materialize it, filterable and sortable and
indexable, refused on write, `readOnly` at the client. The unknown-field,
self-reference and cycle checks are the ones `@generated` already ran.

**One attribute rather than two**, so the field reads as what it is. A write
refused on one says which language it was in — *its value comes from its
template* against *from its expression*.

**When backticks are not the answer:** a derivation that is not a joined string.
Arithmetic is the unquoted form; the double-quoted form takes arbitrary SQL and
is how to write a `coalesce(…)` or a `lower(replace(…))` slug.


## `@derived(expr)` — computed in SQL, so it can be queried

`@computed` is a JS function over a fetched row: SQLite has never heard of it,
so it cannot be filtered or sorted by. `@derived` is the same idea one layer
down — an expression over the row's own columns, emitted into the SELECT:

```lite
model Task {
  id          Int       @id
  priority    Int
  dueAt       DateTime?
  completedAt DateTime?

  overdue Boolean @derived(dueAt < now() && completedAt == null)
  urgency Int     @derived(priority > 8 ? 3 : priority > 5 ? 2 : 1)
  dueSoon Boolean @derived(dueAt >= now() && dueAt < now() + 2d && completedAt == null)
}
```

`now()` takes a duration offset, `+` or `-`, in the literal `@@commitment` reads:
a whole number and a unit — `ms`, `s`, `min`, `h`, `d`, `wk`, `mo`, `yr`. Only
`now()` takes one. It works in `@derived`, `@@allow`, `@@scope` and a field
`@allow` alike — `@@scope(soon, dueAt < now() + 2d)` is a per-caller "due
within 2 days". `mo` and `yr` are calendar months, so Jan 31 + 1mo is Mar 3 in
all of them.

```js
await db.task.findMany({ where: { overdue: true }, orderBy: { urgency: 'desc' } })
await db.task.groupBy({ by: ['urgency'], _count: true })
```

It is not a column: no DDL, no migration, and a write naming it is refused by
name. A non-optional derived field is never "required" on create.

**A null is false, never unknown.** A task with no `dueAt` is not `overdue`,
and `!(dueAt < now())` is true for it: an ordering or `in` over a null answers
false, `==` and `!=` treat null as a value, and a nullable Boolean column under
`&&`, `||` or `!` is false. So `where: { overdue: false }` finds every row that
reads false. A policy is the other way — there a null comparison stays
unknown, which is what makes `@@deny` fire on it.

**It is not `@generated`.** That creates a real stored column and must stay
deterministic; the point here is a value that changes on its own because the
clock moved.

### What the client is told

A **flag**, not the expression:

```json
"overdue": {
  "type": "boolean",
  "readOnly": true,
  "x-litestone-kind": "derived",
  "x-litestone-volatile": "clock"
}
```

`x-litestone-volatile` is the one thing a consumer cannot work out for itself —
this value goes stale with **no write, no event and nothing to announce it**, so
a cached copy has a shelf life. Shipping the expression instead would mean a
third implementation of the language in the browser, beside the SQL compiler and
the JS evaluator; the server's answer is the only one.

### What it may contain

The `@@allow` expression language, and it must be **static** — one value for the
row, not one per reader:

| | |
| --- | --- |
| `now()` | allowed — emits SQLite's clock, one instant per statement |
| `auth()`, `check()` | refused, naming `@@scope` as the per-caller tier |
| another `@derived` field | refused — not yet |
| a `@computed` field | refused — SQLite cannot see it |

The declared type is checked against the branches at startup, so
`Level @derived(p > 8 ? 'hgih' : 'low')` is a schema error rather than a row
that reads back a string no enum member matches.
