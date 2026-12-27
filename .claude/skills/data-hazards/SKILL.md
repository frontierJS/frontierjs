---
name: data-hazards
description: Litestone — a `.lite` schema, a gate or row policy, a migration, tenancy, encryption, a `@`-attribute, the audit trail. Correct-but-surprising behavior at the Data boundary; use when touching any of them.
---

# Data-realm live hazards

**Correct behavior you have to know about.** Things that are *wrong* live in `ISSUES.md`, one id each; things that are *fixed* live in git. If a rule here is pinned by a test that cannot be deleted quietly, it does not need to be here.

**The index below is each hazard's rule; its section's reference file holds the rest** — the mechanism, the measurement, and what it refuses. Read that file before changing code the rule is about. A term the rules use without defining (`asSystem()`, `@system`, `callService`) is one line in `references/glossary.md` under `bridge-index`.

## Schema and parse
Detail: `references/schema-and-parse.md`

- **Two owners decide whether a schema is legal, and the line between them is what CAN be expressed.**
- **A composite `@@unique` naming a NULLABLE column is a parse error, and single-column `@unique` over one is not** (`FJS-D130`)
- **`litestone introspect` output must PARSE, and the property that holds it is a FIXED POINT** (`FJS-594`)
- **A Litestone client THROWS on an unknown property, and `createClient` refuses an unknown OPTION by name**
- **A relative `database { path }` resolves against the process CWD, and a schema can be told otherwise.**
- **`@map` renames the COLUMN and nothing a caller touches**
- **`createClient({ db })` names MAIN's path and nothing else.**
- **A scaled column is bounded at 2^53 and a plain `Int` is not.**

## Soft delete and `@unique`
Detail: `references/soft-delete-and-unique.md`

- **A drive that cleans up through the API cannot free a `@unique` on a soft-deleting model, so a fixed fixture key makes it single-use** (`FJS-530`, `FJS-546`, `FJS-547`)
- **`@email @unique` without `@lower` holds `Pat@x.test` and `pat@x.test` as two rows, through a service as well** (`FJS-4684`)
- **A soft-deleted row keeps its `@unique` values, and `restore()` is why.**
- **A soft-deleted parent's children have THREE fates and each has a spelling.**
- **A per-call flag the model cannot SATISFY is refused by name, and so is a method.**
- **On a `@@softDelete` model in a database with `retention`, the index on `createdAt` is FULL, not partial** (`FJS-D849`, `FJS-2291`)

## Gates, policies and claims
Detail: `references/gates-policies-and-claims.md`

- **`auth().x` is graded against a DECLARED set, and only where there is one** (`FJS-666`, `FJS-667`, `FJS-668`)
- **A `@@gate` refuses, a `@@allow` filters — so a wrong policy is an empty screen, not an error.**
- **A freeze that depends on STATE is not expressible, and `@@gate` is where you notice.**
- **A write that must cover a COMPLETE set is not expressible, and `$transaction` plus a count is THE spelling** (`FJS-D1284`, `FJS-3066`)
- **`asSystem()` grades at 8, and `9` is LOCKED — not reachable through the ORM by any client.**
- **A cache keyed on the ctx OBJECT is shared across principals** (`FJS-722`)
- **You cannot run without gates.**
- **`$setAuth(user)` RETURNS a scoped client, it does not mutate.**
- **A CAPABILITY is a grid beside the ladder, and a finer grant REPLACES the coarse one rather than adding to it** (`FJS-D146`)
- **A `CHECK` fails only on FALSE, so a NULL passes it**
- **A field `@check` reaches the client only where its SQL and the policy language answer alike**
- **A bare `check(rel)` over an optional parent is TRUE for a row naming no parent — beside another scope, that row is the other scope's** (`FJS-3130`)
- **`asSystem()` does not bypass a `@check`, a `@@check` or an `@@arc`, and it bypasses everything else.**
- **`@gt` `@gte` `@lt` `@lte` are column CHECKs as well as validators, so adding one is a rebuild a stored row can stop** (`FJS-D506`)
- **Raw SQL requires `asSystem()` once a schema declares access rules.**
- **The ops writes (`$backup`, `$rotateKey`, `$attach`, `$detach`, `$retain`) run on `asSystem()` alone, root included, and root `$db` follows raw SQL's rule** (`FJS-D2363`)
- **A field `@allow` is a PREDICATE and it is compiled into SQL, both ways** (`FJS-D129`)
- **`@guarded` is not a level**
- **A column your `getLevel` reads must not be writable by the caller being graded.**
- **A foreign key is a read: a parent the caller cannot read once the row exists answers as missing** (`FJS-D576`)
- **A `where` or an `orderBy` through a relation is a read of the related model: its policy narrows and its gate refuses** (`FJS-4919`)
- **A `9`-gated table cannot be tidied up, by anything**
- **A policy reading a `@from` aggregate counts every child row that exists, and the read shows the caller's count** (`FJS-D2240`)
- **A `@@rate` key that is NULL is nobody's count, so a quota over `@createdBy` admits every visitor** (`FJS-3027`)
- **`rel.every(…)` is TRUE over no children, on `create` included, and a child whose condition is NULL fails it** (`FJS-D566`)

## `@@transitions`
Detail: `references/transitions.md`

- **A BULK write may not name a transitions field** (`FJS-D502`)
- **A move asked for BY NAME is not the same question as an update carrying the column** (`FJS-611`)
- **A row that stops counting at a date and is also MOVED at that date has two answers until the move fires, and the date is the one to read** (`FJS-D353`)
- **`asSystem()` holds the machine, and a row starts at its `@default`** (`FJS-D502`, `FJS-D470`)
- **A machine only some rows enter needs a state that means "none", not a nullable column** (`FJS-3047`)
- **A `@@commitment`'s fire is graded as `createApp({ system })`, so the model's read policy must admit that principal by name** (`FJS-2231`)
- **A `@zoned` day is read in its row's zone by `due()` and by a window, and a stated day is one day for every row** (`FJS-2170`, `FJS-D1053`)
- **What a `@seals` commitment's move owes is written in `before`; a write its from-state contends with, in `after`** (`FJS-2163`)
- **A move's `while:` guard refuses on NULL, and `asSystem()` is held to it** (`FJS-D1286`)

## `@immutable` and encryption
Detail: `references/immutable-and-encryption.md`

- **`@immutable` is a column written once, and `asSystem()` cannot drop it either.**
- **A stored value names the KEY that wrote it** (`FJS-D183`)

## Tenancy
Detail: `references/tenancy.md`

- **Under `strategy database` four seams belong to the tenant path rather than the single-client path.**
- **Tenancy is declared in the schema and there are two strategies.**
- **A row scoped through a parent that names NO parent is `asSystem()`'s alone** (`FJS-D141`)
- **A tenant read of a `@@tenant` view runs `@@sql` over the reader's rows only** (`FJS-D1149`)
- **A default `backup` or `replicate` leaves out every place that declares no destination** (`FJS-D1743`)
- **Under `strategy row` every copy of the database carries every tenant** (`FJS-D2293`)

## Migrations and release
Detail: `references/migrations-and-release.md`

- **A schema change is a deploy question before it is a migration**
- **The migration differ compares an ENUMERATED list of dimensions, so *in sync* means *in sync on every dimension it reads*.**
- **A rename is a statement, never an inference** (`FJS-D603`)
- **A table in the database and not in the schema is a loss, not a leftover** (`FJS-2758`)
- **A generated rebuild runs only over the table it was planned from, and a hand-written one is not checked** (`FJS-4951`)
- **A new column with an EXPRESSION default costs a table rebuild, and one with no default at all is refused.**
- **A record kept as a directory of files lives under `db/`, and the same directory beside `db/` is in neither the backup nor the release volume, without a word** (`FJS-D493`, `FJS-D2297`)

## Columns and clocks
Detail: `references/columns-and-clocks.md`

- **Litestone emits columns verbatim camelCase and `DateTime` as ISO-8601 TEXT.**
- **Every timestamp litestone writes comes from the CLIENT's clock, and a raw `UPDATE` therefore stamps nothing.**
- **A `DateTime @zoned(date, time, zone)` is a stored column nobody but litestone writes** (`FJS-D963`, `FJS-D1434`)
- **A `File` column's stored object is its row's own, so the same bytes on two rows are two objects** (`FJS-D1293`, `FJS-3050`)
- **A folding `@@retention(…, into:)` writes its rollup in raw SQL, so the rollup's trail, write events and plugins never hear the fold** (`FJS-D1297`, `FJS-3030`)
- **A `@stale` flag is set by a trigger, so the mark is in no audit trail, stamps no clock, and climbs one level per write** (`FJS-D2307`, `FJS-3023`)

## The audit trail and the log
Detail: `references/the-audit-trail-and-the-log.md`

- **An audit row says WHERE the write came from, and junction is what tells it.**
- **A parked `driver trail` trail is written by every process, and the index database's write transaction is what serializes them** (`FJS-D180`, `FJS-D936`)
- **An audit row names the MODEL, not the table** (`FJS-2380`)
- **An effective-dated write BACKWARDS overwrites the prior belief, and only the log holds it.**
- **`@@trail(audit)` records a WRITE; `db.$audit()` records an EVENT — and the second one throws.**
- **"Does this app have a trail" is `$databases[name].trailModel`, never `driver === 'trail'`.**
- **An entry names ONE row, so a read of a page files an entry per row** (`FJS-D1744`)
- **`history(id)` starts at the row's latest `create`, and a purged row's history is the system's** (`FJS-D1055`)
- **The trail records reads only at the READER's grain; a count of use is an `@@anonymous` model the app writes** (`FJS-D1104`)
- **A `@history(into: Slug)` append is not trailed and not announced** (`FJS-D1294`, `FJS-3036`)

## Reads and windows
Detail: `references/reads-and-windows.md`

- **A `where` refusal is a `ValidationError` — including an operator that does not exist** (`FJS-892`)
- **A modelless service's filters cannot be graded and do not need to be.**
- **An `include` is a SEPARATE statement, and `$tapQuery` reports it as one** (`FJS-891`)
- **A cursor and an offset never combine, and `$after` wins.**
  - **A cursor is caller-supplied text and is GRADED against the ordering using it** (`FJS-779`)
  - **A sort key carries WHERE ITS NULLS SIT, and a cursor compares against that** (`FJS-780`)
  - **`buildCursorWhere` never answers `''` when it was given a cursor.**
