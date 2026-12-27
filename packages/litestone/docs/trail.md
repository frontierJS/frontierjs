# Audit Trail

Litestone provides a field-level and model-level audit trail. Every write produces a structured log entry with before/after images, actor attribution, and optional custom metadata. The trail is an ordinary SQLite database holding one ordinary model, so it takes a gate, an index and a migration like any other table.

## Setup

Declare a database for the trail, name the model that holds its entries, and declare that model:

```lite
database audit {
  path      "./audit.db"
  retention 90d          // delete entries older than 90 days
  model     AuditTrail   // the model each entry is written to
}

model AuditTrail {
  id        Int      @id @default(autoincrement())
  operation String
  model     String
  field     String?
  recordId  String?
  before    Json?
  after     Json?
  actorId   String?
  meta      Json?
  createdAt DateTime @default(now())
  @@db(audit)
  @@gate(8)
}
```

- **`model` on the database names the entry table.** The model must carry `@@db(audit)` and the three columns `operation`, `model` and `createdAt`. Any other column of the [entry shape](#log-entry-shape) is kept only if the model declares it.
- **An app imports the reference trait** `@frontierjs/litestone/references/AuditTrail.lite` and writes `@@trait(AuditTrail)` on the model, which carries every column the trail can keep. The examples on this page spell out the columns they read, because an inline schema cannot import.
- **Name the model `AuditTrail`** and the accessor is `db.asSystem().auditTrail`, which every example below reads.
- **`@@gate(8)` makes the trail system-only**, because an entry holds the before and after image of every audited write. [Reading the trail as a reader](#reading-the-trail-as-a-reader-not-as-system) states who else may read it.

## Model-level logging — @@trail

Log every write (create, update, delete) on a model:

```lite
database audit { path "./audit.db"  model AuditTrail }
model AuditTrail { id Int @id @default(autoincrement()); operation String; model String; createdAt DateTime @default(now()); @@db(audit); @@gate(8) }

model User {
  id    Int @id
  email String
  name  String?
  @@trail(audit)
}
```

Every `create`, `update`, and `delete` on `User` produces an entry in the audit trail database. Reads do not, unless the model says `@@trail(audit, reads: true)`.

**Inside a support episode every `@@trail` model logs reads**, whatever its `reads` setting, `reads: false` included (`FJS-D834`). An episode is a call whose `$logContext` answers an `episodeId`; Junction answers one while an operator acts as somebody else. Each entry names the operator in `actorId` and the person in `subjectId`, so *who looked at my record* has an answer. A read made `asSystem()` in that call files too: taken off a caller's client it keeps that person as the subject, and off the root client it names none. A field's own `@trail` keeps its setting, and a model with no `@@trail` files nothing.

A read entry names a row, so `count`, `exists`, `aggregate` and `groupBy` file none. `search`, `$search` and `findManyCursor` file one per row they return.

## Field-level logging — @trail

Log reads and writes of a specific sensitive field:

```lite
database audit { path "./audit.db"  model AuditTrail }
model AuditTrail { id Int @id @default(autoincrement()); operation String; model String; field String?; recordId String?; before Json?; after Json?; actorId String?; meta Json?; createdAt DateTime @default(now()); @@db(audit); @@gate(8) }

model User {
  id     Int     @id
  salary Float?  @trail(audit)                // reads and writes
  apiKey String? @secret                      // implies @trail(audit, reads: false) — writes only
  note   String? @trail(audit, writes: false) // reads only
}
```

A field-level `@trail(audit)` logs reads AND writes by default — the field was singled out, so a read of it is the point. A model-level `@@trail` and the one `@secret` implies log writes only.

## Log entry shape

```js
const sys = db.asSystem()
await sys.user.create({ data: { id: 1, salary: 50000 } })
await sys.user.update({ where: { id: 1 }, data: { salary: 75000 } })
await new Promise(r => setTimeout(r, 0))   // an entry lands one event-loop tick after its write

const [entry] = await sys.auditTrail.findMany({ where: { operation: 'update', field: 'salary' } })
// {
//   operation:  'update',             // create | update | delete | read | denied
//   model:      'User',               // the model name, as a $audit event spells it
//   field:      'salary',             // only for @trail field-level entries; null on a model-level one
//   transition: null,                 // the named @@transitions move, where an update was one
//   recordId:   '1',                // the one row this entry names, as text; null where none
//   before:     50000,                // a field entry carries the one value; a model entry the row image
//   after:      75000,
//   actorId:    'user_abc',  actorType: 'user',  subjectId: null,  episodeId: null,
//   correlationId, source, origin, ip, userAgent, tenant,   // where the write came from — see onLog
//   meta:       { requestId: 'req_xyz' },
//   createdAt:  '2026-01-15T10:30:00.000Z',
// }
if (entry?.model !== 'User' || entry.recordId !== '1') throw new Error(`unexpected entry ${JSON.stringify(entry)}`)
```

Every operation files **one entry per row**: a bulk write of three rows is three entries, and a `findMany` read of three rows is three. `recordId` is indexed with `model`, so the history of one record is a plain `where: { model, recordId }`. The entry's `before`, `after` and `meta` are `Json` columns and read back decoded. `onLog` is handed the entry before that, with the four as JSON text.

`before`/`after` images are only included for single-row writes — `update()`, `delete()` and `remove()`. A bulk write files one entry per row it touched, naming **which** row and **what** was done to it, never the contents:

```lite
database audit { path "./audit.db"  model AuditTrail }
model AuditTrail { id Int @id @default(autoincrement()); operation String; model String; field String?; recordId String?; before Json?; after Json?; actorId String?; meta Json?; createdAt DateTime @default(now()); @@db(audit); @@gate(8) }

model Widget {
  id    Int    @id
  state String
  @@trail(audit)
}
```

```js
const sys = db.asSystem()
await sys.widget.createMany({ data: [{ id: 1, state: 'draft' }, { id: 2, state: 'draft' }, { id: 3, state: 'draft' }] })
await sys.widget.updateMany({ where: { state: 'draft' }, data: { state: 'live' } })
await new Promise(r => setTimeout(r, 0))

const entries = await sys.auditTrail.findMany({ where: { model: 'Widget', operation: 'update' } })// three entries, each { operation: 'update', model: 'Widget', recordId: '1' | '2' | '3', before: null, after: null, ... }
if (entries.length !== 3 || entries.some(e => e.before !== null || e.after !== null) || entries.map(e => e.recordId).sort().join() !== '1,2,3') throw new Error('a bulk write logs ids and no images')
```

Every write path reaches the trail: `create`, `createMany`, `update`, `updateMany`, `upsert`, `upsertMany`, `remove`, `removeMany`, `delete`, `deleteMany` and `restore`. A bulk op on a logged model takes a `RETURNING` path so each entry can name its row by id — an autoincrement id does not exist until SQLite assigns one — and `upsertMany` splits its batch into a `create` entry and an `update` entry, because it did both. `restore` logs as `update`: a restored row changed state, it was not created. `remove` and `delete` both log as `delete`, and the entry tells them apart: a trash has an `after` (the row, stamped with `deletedAt`) and a purge has none. A `restore` of one row carries `before` (stamped) and `after` (cleared).

An unlogged model pays none of this — the `RETURNING` path is taken only when the model declares `@trail` / `@@trail`.

### A refused access — `denied`

A row policy is folded into the statement, so a caller it refuses gets a miss: `null` from `findUnique`, `[]` from `findMany`, `null` from `update`, `{ count: 0 }` from `updateMany`. The trail tells that from a real miss by asking the same `where` once more without the policy, on the empty answer only, and files one model-level entry with `operation: 'denied'` and `meta.attempted` naming the policy op (`read`, `create`, `update`, `delete`). A thrown refusal (a create policy, a sealed document, a move's gate or policy) files the same entry. `upsertMany` files `update` when every row it would have written is one the update policy hides, and `create` when its insert half is refused. A refused read is heard by `reads: true` and a refused write by the write log, so `@@trail(audit)` alone records refused writes, and refused reads only inside a support episode. A page past the last row is no refusal, nor is a zero or a null over rows the caller may read. `count`, `exists`, `aggregate`, `groupBy` and `search` file as `findMany` does. `$search` files one entry per model hiding a match, and only when the whole call answers nothing: hits from one model make it a scoped list (`FJS-4999`).

`recordId` holds the id only where the caller named it, as a single-key `where` on the id field, and only when it reads as that field's type and is at most 128 characters: the caller already held it, so it discloses nothing. A list or a filter names none (`FJS-D1707`). The entry stays when the transaction around it rolls back, as a read entry and a `$audit()` event do. On a SQLite trail a refusal or read inside a `$transaction` files when the transaction ends, so the callback cannot read it back. `asSystem()` skips every row policy but `@@require`. An update or delete one refuses files `denied` with `actorType: 'system'` and throws the rule's message, where a scoped caller gets the miss (`FJS-D2218`). A bulk write, `upsertMany` included, throws only when it reaches no row.

## Protected fields are redacted

The audit trail records **that** a protected field was written — by whom, to which rows, when — never what it holds. Any field carrying `@encrypted`, `@guarded`, `@hashed`, or `@secret` (which implies the first two) has its value replaced with `'[redacted]'` (an `@opaque` one with `'[opaque:<digest>]'`, so an edit still shows which sealed column moved, `FJS-D1158`) in every log entry, in both the field-level entry and the model-level `before`/`after` snapshot:

```lite
database audit { path "./audit.db"  model AuditTrail }
model AuditTrail { id Int @id @default(autoincrement()); operation String; model String; field String?; recordId String?; before Json?; after Json?; actorId String?; meta Json?; createdAt DateTime @default(now()); @@db(audit); @@gate(8) }

model Vault {
  id      Int     @id
  name    String
  apiKey  String? @secret
  @@trail(audit)
}
```

```js
const sys = db.asSystem()
await sys.vault.create({ data: { id: 7, name: 'prod', apiKey: 'sk-1' } })
await sys.vault.update({ where: { id: 7 }, data: { apiKey: 'sk-2' } })
await new Promise(r => setTimeout(r, 0))

const entries = await sys.auditTrail.findMany({ where: { model: 'Vault', operation: 'update' } })
// { operation: 'update', model: 'Vault', field: 'apiKey',
//   recordId: '7', before: '[redacted]', after: '[redacted]', actorId: 'user_abc', ... }

// model-level image — name is logged, apiKey is not
// { operation: 'update', model: 'Vault', field: null, recordId: '7',
//   before: { id: 7, name: 'prod', apiKey: '[redacted]' },
//   after:  { id: 7, name: 'prod', apiKey: '[redacted]' }, ... }
const text = JSON.stringify(entries)
if (/sk-[12]/.test(text) || !/\[redacted\]/.test(text) || !/prod/.test(text)) throw new Error('the secret must be redacted and the name kept')
```

This is what makes `@secret`'s expansion safe. `@secret` is `@encrypted + @guarded + @trail(<first trail db>)`, so **declaring a trail database is on its own enough to start logging every `@secret` field in the schema** — without redaction that would write plaintext to a file sitting next to a correctly-encrypted database row, with none of the column's read protections.

Two details worth knowing:

- **`null` is preserved, not redacted.** It holds nothing to leak, and keeping it means a `null → value` transition stays visible: `before: null, after: '[redacted]'` tells you a secret was set without telling you what it is.
- **Unprotected fields on the same model are logged in full.** Redaction is per-field, not per-model, so the trail stays useful.

The value returned to the caller is never affected — redaction happens on the way to the log, on a copy.

## Personal data — @personal and @@person

A column about a person is `@personal`, optionally with a category. A reader the gate admits still sees it; the trail does not keep it, because the trail outlives the row and an erased person's email would otherwise stay in every before- and after-image. It logs as `'[personal]'`, so an entry still says which kind of value was dropped:

```lite
database audit { path "./audit.db"  model AuditTrail }
model AuditTrail { id Int @id @default(autoincrement()); operation String; model String; field String?; recordId String?; before Json?; after Json?; actorId String?; meta Json?; createdAt DateTime @default(now()); @@db(audit); @@gate(8) }

model Candidate {
  id          Int     @id
  email       String  @personal(contact)
  coverLetter String? @personal
  stage       String
  @@person
  @@trail(audit)

  @@gate(0)
}
```

```js
const sys = db.asSystem()
await sys.candidate.create({ data: { id: 3, email: 'c@example.com', coverLetter: 'Dear…', stage: 'new' } })
await sys.candidate.update({ where: { id: 3 }, data: { stage: 'interview' } })
await new Promise(r => setTimeout(r, 0))

const [entry] = await sys.auditTrail.findMany({ where: { model: 'Candidate', operation: 'update' } })
// { operation: 'update', model: 'Candidate', field: null, recordId: '3',
//   after: { id: 3, email: '[personal]', coverLetter: '[personal]', stage: 'interview' }, ... }
const after = JSON.stringify(entry.after)
if (/c@example/.test(after) || !/\[personal\]/.test(after) || !/interview/.test(after)) throw new Error('personal data is dropped, the rest kept')
```

- **The category is a closed list**, refused by name: `contact`, `device`, `location`, `government`, `financial`, `employment`, `communication`, `demographic`, `health`, `genetic`, `biometric`, `characteristic`, `criminal`. It changes no enforcement; it is what a data map groups by, and which categories GDPR Art. 9/10 or the CPRA treat as special is one framework table (`PERSONAL_CATEGORIES`), not something an app restates.
- **`@@person` says every row is a person.** An `@@auth` model is one without saying so. `@@person(child)` says every row is a child in the legal sense — a status, never an age.
- **On a person model, a column named like personal data** (`email`, `phone`, `firstName`, `dob`, …) with no `@personal` is a parse warning naming the category to add. Nothing warns on another model, so `Company.email` stays quiet.
- **A column that is both protected and personal logs as `'[redacted]'`.**
- **`@personal` does not imply `@omit`.** Who may read the column is the gate's question (`FJS-D205`); a recruiter has to see a candidate's email.

## onLog — enrich log entries

`actorId` and `actorType` are filled from the principal already (`ctx.auth.id`,
`ctx.auth.type`, else `user`/`system`/`bearer`). The `onLog` callback on
`createClient` overrides them and adds `meta`; it may return only those three keys.

```js
import { AsyncLocalStorage } from 'node:async_hooks'
const requestStore = new AsyncLocalStorage()   // the app's per-request store

const db = await createClient({
  path:       './schema.lite',
  db:         ':memory:',
  logContext: () => requestStore.getStore() ?? null,
  onLog:      (entry, ctx) => ({ meta: { plan: ctx.auth?.plan } }),
})

const me = db.$setAuth({ id: 'user_abc', plan: 'pro' })
await me.candidate.create({ data: { id: 1, email: 'c@example.com', stage: 'new' } })
await new Promise(r => setTimeout(r, 0))
const [entry] = await db.asSystem().auditTrail.findMany()
if (entry.actorId !== 'user_abc' || !/pro/.test(JSON.stringify(entry.meta))) throw new Error(`expected the actor and the meta, got ${JSON.stringify(entry)}`)
```

**`ctx` is the client's, not the request's** (`FJS-D03`): `ctx.auth` is the
principal that scoped it, and there is no `ctx.requestId` or `ctx.ip`. Where the
write came from — `correlationId`, `ip`, `userAgent`, `origin`, `source`,
`tenant` — is `logContext`'s to supply, and lands in the entry's own columns.
Junction installs one itself; elsewhere, return what your request store holds.

`onLog` runs synchronously inside the write and a throw in it is swallowed; the
entry is then appended one event-loop tick later, never blocking the caller.

## Querying logs

Log entries are queryable through the standard ORM API. The trail model above is `@@gate(8)`, as the auth models are, so only `asSystem()` reads it: a row holds the before- and after-image of a write in any tenant. A caller who may read a row reads its trail with [`history(id)`](#one-rows-history--historyid). A service showing any other slice reads through `asSystem()` and narrows the `where` itself, or the model states a lower gate and an `@@allow` that hides the rest (see below).

```js
const trail = db.asSystem().auditTrail
await db.$setAuth({ id: 'user_abc' }).candidate.create({ data: { id: 1, email: 'c@example.com', stage: 'new' } })
await new Promise(r => setTimeout(r, 0))

// All writes to Candidate — `model` holds the model name, the spelling `$audit({ model })` takes
const writes = await trail.findMany({
  where:   { model: 'Candidate' },
  orderBy: { createdAt: 'desc' },
  limit:   50,
})

// Writes by a specific actor
const actorWrites = await trail.findMany({
  where: { actorId: 'user_abc', operation: { in: ['create', 'update', 'delete'] } }
})
if (writes.length !== 1 || actorWrites.length !== 1) throw new Error('expected the one create')
```

*All changes to a specific record* is a plain `where: { model, recordId }` and needs no SQL: `recordId` is indexed with `model`. The trail is an ordinary table, so a `$raw` predicate works on it as on any model, under the gate its model declares.

### One row's history — `history(id)`

`db.<accessor>.history(id)` answers one row's entries, oldest first, to whoever may read the row (`FJS-D1055`). No policy is written for it: the row is read as the caller, so the model's own gate and row policy decide.

```lite
database audit { path "./audit.db"  model AuditTrail }
model AuditTrail { id Int @id @default(autoincrement()); operation String; model String; field String?; recordId String?; before Json?; after Json?; actorId String?; ip String?; meta Json?; createdAt DateTime @default(now()); @@db(audit); @@gate(8) }

model Invoice {
  id      Int     @id
  ownerId String
  total   Int
  margin  Int?    @allow(read, auth().role == 'finance')
  @@allow(all, ownerId == auth().id)
  @@trail(audit)
}
```

```js
const sys = db.asSystem()
await sys.invoice.create({ data: { id: 1, ownerId: 'ana', total: 100, margin: 40 } })
await db.$setAuth({ id: 'ana', role: 'sales' }).invoice.update({ where: { id: 1 }, data: { total: 120 } })
await new Promise(r => setTimeout(r, 0))

const [created, updated] = await db.$setAuth({ id: 'ana', role: 'sales' }).invoice.history(1)
// updated: { operation: 'update', recordId: '1', actorId: 'ana',
//            before: { id: 1, ownerId: 'ana', total: 100 },   // no margin: ana may not read it
//            after:  { id: 1, ownerId: 'ana', total: 120 }, ... }
const stranger = await db.$setAuth({ id: 'bo', role: 'sales' }).invoice.history(1)   // []
if (updated.after.total !== 120 || 'margin' in created.after || stranger.length) throw new Error('history is cut to the reader')
```

- **A row the caller may not read answers `[]`**, as a missing one does. A gate the caller fails throws, as it does on any read. A row in the trash, a template and an expired row still answer.
- **`before` and `after` hold the columns the caller may read on the row as it is now**, and a field entry for any other column is left out.
- **A caller gets what happened, who did it and when**: `operation`, `model`, `field`, `transition`, `recordId`, `before`, `after`, `actorId`, `actorType`, `subjectId` and `createdAt`. The request columns (`ip`, `userAgent`, `source`, …), `meta` and every `denied` entry stay with `asSystem()`, which gets every entry whole.
- **It starts at the row's latest `create`.** SQLite can give a purged row's id to a new row, whose reader must not see the earlier row's images. A hard delete ends the history as well, for a row inserted with no `create` entry (raw SQL). A bulk soft remove files no image and cannot be told from a hard one, so a caller's history starts after it; `asSystem()` still gets the whole of it. So the model needs a `@@trail` that logs writes, and without one the call is refused by name.
- **A purged row's history is system-only**, because no row is left to read it through. The exception is a model that only a gate protects: with no row policy, tenancy or filter, whoever passes the gate could have read any row, so they still get it, without the columns that carry a field `@allow`.
- **It is a read of the row**, so a trail that logs reads files one, which the next call shows.
- **It waits for this process's trail writes, and is refused inside a `$transaction`**, whose own writes are not filed until it commits. A row another process created a moment ago over a purged id can be read before that process files its entries.

### Reading the trail as a reader, not as SYSTEM

The default `@@gate(8)` admits nobody but `asSystem()`, so a service over it answers nothing to anyone. A reader is stated on the host's own `AuditTrail` model. A level-4 gate admits a signed-in caller, and the row policy then hides every row that is not theirs, so the answer for everyone else is `200` with zero rows, never a `403`:

```text
import "@frontierjs/litestone/references/AuditTrail.lite"

database audit { path env("AUDIT_PATH", "./db/audit.db") retention 90d model AuditTrail }

model AuditTrail {
  id Int @id @default(autoincrement())
  @@trait(AuditTrail)
  @@db(audit)
  @@tenant(none)
  @@gate(4.8.8.8)
  @@allow(read, auth().kindOfStaff == 'privacyOfficer' && tenant == auth().clinicId)
}
```

Then a service over it (`createService({ channel })` in `api/src/services/auditTrails.service.ts`) serves `GET /api/auditTrails`. `@@tenant(none)` is what lets the policy name `tenant` itself: the trail spans tenants, and the `@@allow` is the only thing narrowing it. Three limits of this shape:

- **`tenant` is the caller's tenant, else the tenant of the rows the entry describes** (`FJS-D1745`), so a system write or a seed files under the tenant it touched. Each entry takes its own row's tenant, so a list across clinics files each row under its clinic, whether or not the read's `select` names the tenant column. It stays null on a `distinct: true` read whose `select` leaves that column out, on a `@@tenant(none)` or `@@tenant(via:)` model, where the tenant column is protected, and on a `denied` entry; a review queue built on this policy omits those, so read them as `asSystem()`. A support write across tenants keeps the caller's tenant, so the touched tenant's reader misses it.
- **`recordId` is one text id**, so a policy cannot join it to the row's own table and ask "reads on charts the actor has no row for". That anti-join is done by the service after the read.
- **Invariant:** the gate and the policy are enforced at the Data boundary, so a client `x-gate` is only an affordance.

## @secret — encrypted + guarded + logged

`@secret` is a composite that bundles all three security attributes:

```lite
database audit { path "./audit.db"  model AuditTrail }
model AuditTrail { id Int @id @default(autoincrement()); operation String; model String; createdAt DateTime @default(now()); @@db(audit); @@gate(8) }

model User {
  id     Int     @id
  apiKey String? @secret                 // @encrypted + @guarded + @trail(audit, reads: false)
  token  String? @secret(rotate: false)  // same, but excluded from $rotateKey
}
```

Every write of a `@secret` field is logged automatically, redacted. A read — `asSystem()` is the only caller that gets one — is not, unless the field also says `@trail(audit, reads: true)`.

## @@anonymous — rows nobody may attribute

An anonymous survey answer must have no writer, and an ordinary log can give it
one back from ANOTHER model. The survey writes the answer and flips the
respondent's row on a roster in one transaction. Log the roster, and every flip
is an audit entry naming the person with a millisecond clock, in order. That
order lines up with the answer table's rowid order, which SQLite keeps whether
the schema mentions it or not. So a comment on the answer model protects
nothing. `@@anonymous` is a declaration the parser and client refuse from:

```lite
model SurveyResponse {
  id         String @id @default(uuid())
  rating     Int
  answeredOn String @date     // a day, which everyone answering shares
  @@anonymous
}
```

- **At parse**, the model may not carry `@@trail` or `@trail` (including the one
  `@secret` implies), a column stamped from the writer (`@createdBy`,
  `@updatedBy`, `@@createdBy`, `@default(auth().…)`), or a clock
  (`@updatedAt`, `@default(now())`).
- **At runtime**, a transaction that writes an `@@anonymous` row and a row of a
  model that logs writes is refused, whichever comes first, and both roll back.
- **In `litestone advise`** (`fli advise`; `fli check` runs only its exit
  status, not its warnings), `anonymous-beside-logged` names first the logged
  models that hold a relation to the anonymous model or to its parent, and
  notes the rest, because the pair in a *separate* transaction is the one the
  runtime cannot see.

**What it does not do.** It closes the join by refusing the logged end. It does
not hide insertion order: raw SQL against the file still reads the rowids, and
a log on the roster written in a *separate* transaction still lines up in time.
It also cannot be tightened later. Rows written while the model was
attributable stay attributable, so declare it before the first row (`FJS-D349`).

### Counting use without recording the reader

`reads: true` is the READER's grain: one entry per read, naming the caller, a
clock and the request's correlation id, which every provider the request
called also received. It answers *who read Joe's lens, and when*. It cannot
answer *Joe's lens was used 12 times this month* without also keeping a
timeline of every search for each reader, and `@@anonymous` turns a model's
logging off completely, reads included. The trail has no grain between the two
(`FJS-D1104`). A count at the DATA OWNER's grain is an `@@anonymous` model the
service increments where it reads:

```lite
model LensUse {
  id     String @id @default(uuid())
  lensId String
  month  String              // '2026-11', written by the service: a period, never a clock
  n      Int    @default(0)
  @@unique([lensId, month])
  @@anonymous
}
```

- **Leave `reads: true` off the counted model.** An attributed read entry
  beside the counter gives back the reader and the clock the counter
  leaves out.
- **Nothing refuses the counter beside an attributed read.** The runtime check
  refuses a logged WRITE in the same transaction, and a read entry is not one.
- **One reader means the count is that reader's history.** When a single
  grantee can read the row, the count is how often that grantee searched the
  topic. Choosing a period cannot fix that; only having more readers can.

## Retention

The `retention` value on a trail database prunes old entries on startup:

```lite
database audit {
  path      "./audit.db"
  retention 90d    // prune entries older than 90 days
  model     AuditTrail
}
model AuditTrail { id Int @id @default(autoincrement()); operation String; model String; createdAt DateTime @default(now()); @@db(audit); @@gate(8) }
```

Accepts: `30d`, `24h`, `2w`, `1y`.

**On startup means only on startup**, and a long-lived process is the normal case: the
pass runs inside `createClient` and nothing reschedules it, so a server that boots on
Monday prunes on Monday and not afterwards. **`db.asSystem().$retain()` is the same
pass on demand**, and scheduling it is the app's — the clock belongs to the queue
(`FJS-D36`) and litestone cannot import it, so a Junction app wraps it in a `defineJob`
with a `cron`:

```js
const swept = await db.asSystem().$retain()   // what a job on the app's queue runs, say nightly on a cron
```

`asSystem()` because a sweep is a DELETE against the base table and applies no gate, no
row policy and no `@@softDelete`; every other flavor of client refuses it by name. It
answers one row per model in a retained SQLite database — `{ model, table, removed }`, plus
`error` where a table would not sweep and `skipped` where the model has no `createdAt DateTime`
(a model dated `fetchedAt` keeps every row). Both are worth logging: a declared policy quietly
not applying is the failure the whole declaration exists to prevent.

**A SQLite sweep is batches of a thousand rows, yielding to the event loop between
them**, so requests keep being served while it runs. The startup pass takes ONE batch a
table and drains any backlog after `createClient` resolves — the first boot after a
window is declared over an existing table would otherwise not listen until it finished
(`FJS-2288`); `$retain()` waits for that drain, then sweeps. Rows are read back only
where something hears the delete — a plugin answering `onAfterDelete`, or a cascade
child with one. **Retention indexes `createdAt` itself**: the sweep is
`createdAt < cutoff`, so every swept model with no index leading with `createdAt` gets
a full `@@index([createdAt])` it did not write. On a `@@softDelete` model that index has
no `WHERE deletedAt IS NULL`, since the sweep reads soft-deleted rows too (`FJS-D849`).
The freed pages stay in the file — nothing vacuums.

The cutoff is a **rolling instant** rather than a day boundary — `Date.now()` minus the
duration, with `d` a flat 24 hours and `y` a flat 365 days — so *ninety days* is measured
from the moment the pass runs, in no particular zone. That half is stated rather than
fixed: a calendar-aligned window needs a zone the schema has no way to say yet
(`FJS-D143`).

## A readable value the trail does not keep — @redacted

A value staff must read that is not a person, such as a probe URL carrying a key in its query string, is `@redacted` (`FJS-D1288`). It logs as `'[redacted]'` in field entries and in before- and after-images, as a protected column does, and a reader the gate admits still sees it. `@personal` + `@redacted` logs `'[redacted]'`.

```lite
database audit { path "./audit.db"  model AuditTrail }
model AuditTrail { id Int @id @default(autoincrement()); operation String; model String; field String?; recordId String?; before Json?; after Json?; actorId String?; meta Json?; createdAt DateTime @default(now()); @@db(audit); @@gate(8) }

model Monitor {
  id  Int    @id
  url String @redacted
  @@trail(audit)

  @@gate(0)
}
```

```js
const sys = db.asSystem()
await sys.monitor.create({ data: { id: 1, url: 'https://probe.test/?key=k1' } })
await new Promise(r => setTimeout(r, 0))

const [entry] = await sys.auditTrail.findMany({ where: { model: 'Monitor' } })
const read = await db.monitor.findFirst({ where: { id: 1 } })
if (/k1/.test(JSON.stringify(entry.after)) || read.url !== 'https://probe.test/?key=k1') throw new Error('the trail drops the URL, the reader sees it')
```
