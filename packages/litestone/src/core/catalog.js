// ─── catalog ──────────────────────────────────────────────────────────────────
//
// Every word a person can type in a .lite file, in one table: the nine top-level
// declarations, the fifty-five field attributes, the twenty-two model attributes.
//
// It is keyed by the WRITTEN word, not by the node kind the parser returns —
// `@@unique` parses to `uniqueIndex` and `@secret` expands into three other
// attributes, and what a reader of this table is answering is "what may I type".
//
// The parser's switch arms are the only other complete inventory of the language,
// and a word in one and not the other makes this table a lie about the one thing
// it offers, which is completeness. `test/catalog.test.js` holds the two of them
// together in both directions: every row's `example` is parsed, and every `case`
// arm in parseFieldAttribute/parseModelAttribute plus the nine names parseSchema
// throws about must have a row here.
//
// `example` is one line as typed, and `context` is whatever else has to exist for
// that line to parse — a target model, an enum, the @@auth model. The test builds
// a probe schema out of the two, so an example that does not work is a red suite
// rather than a paragraph someone copies.

// ─── positions ────────────────────────────────────────────────────────────────
//
// `level` says which switch parses a word. It is NOT the same question as where
// the word is LEGAL, and the two came apart on `@label`: an enum member may
// carry one, and the parser gets there by calling parseFieldAttribute and then
// refusing everything that is not a label. So the arm the coverage test scrapes
// is the FIELD arm, and a source scan can never see the third position.
//
// `positions` is that second question, stated per row and checked by driving the
// parser rather than by reading it — every field attribute is tried on an enum
// member, and accepted-there must equal declared-here.

// The one import this table has, and it is the point: an enumerated argument's
// values are the PARSER's set, never a copy of it (`test/catalog.test.ts` binds
// every other one by name).
import { SYNC_POLICIES, VIEW_COLUMN_ATTRS } from './parser.js'

export const POSITIONS = {
  field:      "on a model's field",
  typeField:  "on a type's field",
  traitField: "on a trait's field",
  enumMember: 'on an enum member',
  viewColumn: 'on a view column',
  model:      'in a model',
  traitBlock: 'in a trait',
  transition: 'on a @@transitions transition',
  scalar:     "as a field's type",
}

/**
 * Which words each narrower position refuses.
 *
 * One block rather than a `positions:` key on fifteen rows, because the parser
 * states it the same way — four named Sets, checked in one pass after parse —
 * and a rule scattered across the rows it constrains is a rule nobody can read
 * whole. `test/catalog.test.ts` binds each list below to the parser's own Set,
 * so the two cannot drift.
 *
 * `only` rather than `excludes` where the position admits almost nothing: an
 * enum member takes `@label` and refuses the other fifty-four, and writing that
 * as an exclusion list would be a list that goes stale every time an attribute
 * is added.
 */
export const POSITION_RULES = {
  typeField:  { excludes: ['id', 'unique', 'map', 'relation', 'generated', 'from',
                           'encrypted', 'guarded', 'secret', 'updatedAt', 'version', 'monotonic', 'history', 'allow',
                           'values', 'scale', 'money', 'big', 'override', 'validate'] },
  traitField: { excludes: ['id', 'override'] },
  traitBlock: { excludes: ['id', 'map', 'db', 'fts'] },
  enumMember: { only: ['label'] },
  viewColumn: { only: [...VIEW_COLUMN_ATTRS] },
}

const FIELD_POSITIONS = ['field', 'typeField', 'traitField', 'enumMember', 'viewColumn']
const MODEL_POSITIONS = ['model', 'traitBlock']

// ─── groups ───────────────────────────────────────────────────────────────────
//
// Ordered by the question someone arrives holding, not alphabetically: nobody
// looks for "a column nobody may read" under G.

export const GROUPS = {
  declare:   'Declare',
  identity:  'Identify a row',
  relate:    'Reach another row',
  derive:    'Compute a value',
  protect:   'Hide or lock a value',
  stamp:     'Record who and when',
  transform: 'Clean a value on write',
  validate:  'Refuse a bad value',
  shape:     'Shape the table',
  access:    'Decide who may',
  operate:   'Wire it to the app',
}

/**
 * An argument whose accepted values are a closed set.
 *
 * `arity` is prose and nothing checks prose, so a tokenizer that stops being
 * accepted leaves the catalog confidently wrong with no test to fail. `values`
 * states the set as data and carries a `probe` — one line with `%s` where the
 * value goes — so the check DRIVES the parser: every listed value must parse
 * and an invented one must be refused. That second half is what catches a set
 * that has grown rather than shrunk.
 */
const vals = (arg, of, probe) => ({ arg, of, probe })

/**
 * A value that needs a probe of its own.
 *
 * `@from(last:)` demands the field be typed as the target model while
 * `@from(count:)` demands an Int, and `tenancy strategy database` refuses the
 * `column` key that `strategy row` requires. Those are real properties of the
 * language, not awkwardness in the check — one probe per argument would have to
 * pretend otherwise.
 */
const withProbe = (value, probe) => ({ value, probe })

/**
 * A value the parser still accepts and no new schema should pick (`FJS-D2497`).
 * It stays in the list so the catalog agrees with the schema still declaring it,
 * and every printer labels it through `valueLabel`.
 */
const parked = (value, ruling) => ({ value, parked: ruling })

/** How a printer shows one entry of a `values` list. */
export function valueLabel(entry) {
  if (typeof entry === 'string') return entry
  return entry.parked ? `${entry.value} (parked, ${entry.parked})` : entry.value
}

const t = (word, level, group, arity, blurb, example, extra = {}) =>
  ({ word, level, group, arity, blurb, example, ...extra })

// ─── top level ────────────────────────────────────────────────────────────────

const TOP = [
  t(
    'import',
    'schema',
    'declare',
    '"path" [into <database>]',
    'Pull another .lite file in. `into` names the database everything it brings lands in, and beats a @@db written inside the imported file — a package shipping a fragment cannot know what an app calls its databases.',
    'import "./auth.lite" into auth',
    {
      seeAlso: ['db'],
      note: 'Inlined at parse, so an import does not survive into the parsed schema. Count it off the source text.'
    }
  ),

  t(
    'database',
    'schema',
    'declare',
    '<name> { path · driver · replication · retention · maxSize · model · announce }',
    'A named database. `driver` is sqlite (default). jsonl and trail are parked (FJS-D936): the parser accepts them with a warning, and a new schema uses sqlite. The one schema still on trail waits for a fleet-wide SQLite trail under strategy database (FJS-2912). `model <Name>` makes the database the audit trail: the named model, carrying @@db(<this database>) and the columns operation, model and createdAt, receives every @trail / @@trail entry. `path` takes env("VAR", "./default") or a literal. A second database keeps its declared path even when createClient({ db }) moves main. `announce` is how far a write announcement reaches: inProcess (default) or crossProcess, and writing either one states how many processes the app runs, which silences Junction\'s boot report.',
    'database audit {\n  path      env("AUDIT_PATH", "./audit.db")\n  retention 90d\n  model     AuditTrail\n}\n\nmodel AuditTrail { id Int @id @default(autoincrement()); operation String; model String; createdAt DateTime @default(now()); @@db(audit); @@gate(8) }',
    {
      seeAlso: ['db', 'model:trail'],
      values: [
        vals(
          'driver',
          ['sqlite', parked('jsonl', 'FJS-D936'), parked('trail', 'FJS-D936')],
          'database probe {\n  path   "./probe.db"\n  driver %s\n}'
        ),
        vals(
          'announce',
          ['inProcess', 'crossProcess'],
          'database probe {\n  path     "./probe.db"\n  announce %s\n}'
        )
      ]
    }
  ),

  t(
    'tenancy',
    'schema',
    'declare',
    '{ strategy database | row, … }',
    'How this app separates tenants, declared once. `strategy database` is one SQLite file per tenant plus a registry; `strategy row` is one database and a tenant column, desugared into @@deny plus a @default(auth().<claim>) stamp. Under `strategy database`, `place eu "./data/eu"` is a second directory a tenant is created in by name (`meta.place`); every copy path reads it, and `backup` and `replicate` copy the place only to the dir or url its optional `backup "<dest>"` clause names. One block per schema — a second is refused rather than merged.',
    'tenancy {\n  strategy row\n  column   workspaceId\n  claim    workspaceId\n}',
    {
      seeAlso: ['tenant'],
      values: [
        vals(
          'strategy',
          [
            withProbe('database', 'tenancy {\n  strategy %s\n  dir      "./tenants"\n}'),
            'row'
          ],
          'tenancy {\n  strategy %s\n  column   workspaceId\n}'
        )
      ]
    }
  ),

  t(
    'claim',
    'schema',
    'declare',
    '<name> [bearer | from <Model>(<subject>)[.<column>]]',
    'A claim the principal carries that is not a column of the `@@auth` model, so `auth().<name>` is graded rather than compiling to NULL. Bare, it is a name and the app resolves the value per request — a cart token, a device id. `bearer` says who carries it: a principal the app mints for a link or widget holder, which grades at STRANGER(0), so `litestone advise` can say when a gate refuses the one caller a rule admits; a bare claim may be a signed-in member\'s from a resolver, and is never graded that way. With `from`, the value is read per request off the one row whose `<subject>` points at the caller — the row\'s primary key, or `<column>` — so a role held on another model (an Employee, a Customer) needs no resolver. The subject must be a key to the `@@auth` model and unique; a caller with no row holds null.',
    'claim cartToken\nclaim cartId     bearer\nclaim employeeId from Employee(userId)\nclaim siteId     from Employee(userId).siteId',
    {
      seeAlso: ['auth', 'model:allow'],
      context: 'model User { id Int @id  @@auth }\nmodel Employee {\n  id     Int  @id\n  userId Int  @unique\n  user   User @relation(fields: [userId], references: [id])\n  siteId Int\n}',
      note: 'Declared and never used in a policy is reported by `litestone advise`; used and never declared is a parse-time refusal.'
    }
  ),

  t(
    'model',
    'schema',
    'declare',
    '<PascalCaseSingular> { … }',
    'A table. The name is PascalCase singular and three separate resolvers agree on that — `model Lead` is `db.lead`, service `leads`, resource `Lead.mesa`.',
    'model Product {\n  id   Int    @id\n  name String @length(1, 80)\n}'
  ),

  t(
    'view',
    'schema',
    'declare',
    '<name> { fields… @@sql(…) [@@materialized] [@@refreshOn([…])] [@@db(…)] [@@gate(…)] [@@allow(…)] [@@deny(…)] [@@tenant(…)] }',
    'A SQL view, read-only, with its columns declared so everything downstream of the seed can see them. `@@materialized` makes it a real table, and `@@refreshOn` decides WHEN it is rebuilt rather than whether: naming source models installs triggers, which is a FULL rebuild per row written to one of them, so `litestone advise` notes the cost; naming none means the table is rebuilt when `db.<view>.refresh()` is called and at no other time, which requires `asSystem()` because the rebuild reads every source row with no policy applied. A view is a read path onto rows the models guard, so it carries the same access attributes they do, compiled against the columns the VIEW declares rather than inferred from `@@sql`: where the schema declares any access rule a view must state a `@@gate` (`@@gate(0)` says public on purpose), and under `strategy row` it must state `@@tenant` naming its own tenant column or `@@tenant(none)`. A column takes `@money`, `@scale` and `@unit` and no other field attribute, so a view summing a `@money` column can say its result is money.',
    'view accountStats {\n  accountId Int\n  total     Int\n  @@sql("SELECT accountId, COUNT(*) AS total FROM Event GROUP BY accountId")\n  @@gate(5)\n}'
  ),

  t(
    'enum',
    'schema',
    'declare',
    '<Name> { values… }',
    'A closed value set. Reaches the client as a $def, so a generated form gets a select rather than a text box, and @@transitions can name its values. A member may carry `@label("…")` and nothing else — that is the caption a select shows.',
    'enum Plan { free pro @label("Professional") enterprise }',
    { seeAlso: ['transitions', 'field:label'] }
  ),

  t(
    'valueset',
    'schema',
    'declare',
    '<Name> { source <Model> [value <field>] [scope <name>] [where "…"] [order [recent(<Model>.<col>, <clock>),] <field> [asc|desc], …] }',
    "A named, scoped list of rows from one model — what a picker offers and what a column may hold, declared once instead of a hand-written service, control and validator per list. `value` names the column a record STORES and defaults to the source's @id; a set whose rows get replaced wants a stable code instead. `scope` names a @@scope declared on the source. `order` is what a picker offers first, defaulting to the @@label column ascending — it sits here rather than on @values because one list shown on two fields is the same list, and it is not membership: nothing about an order changes what the column may hold. `recent(<Model>.<column>, <clock>)` leads it with a HEAD: the values this caller reached for last, read off rows the app already writes, prepended rather than re-sorting the list, since a capped list re-sorted by recency changes WHICH rows are offered. The column has to hold values of this set and the clock has to be a stored DateTime, both refused by name — ranking the wrong column offers rows that are not in the list, and ranking by the wrong clock draws an order that looks reasonable. The strength is the opposite and is not here — it goes on @values, because one list is legitimately enforced on one column and merely offered on another.",
    'valueset TaskTag {\n  source Tag\n  value  label\n  order  recent(Todo.tagLabel, createdAt), sortOrder, label\n}',
    {
      context: 'model Tag {\n  id        Int    @id\n  label     String @unique\n  sortOrder Int    @default(0)\n}\n\nmodel Todo {\n  id        Int      @id\n  tagLabel  String?  @values(TaskTag)\n  createdAt DateTime @default(now())\n}',
      seeAlso: ['values', 'model:scope']
    }
  ),

  t(
    'scope',
    'schema',
    'declare',
    '<name>(<field>[, <field>…])',
    "What a no-overlap rule serializes on, declared once for every model sharing it: each model's `@@exclude(<name>, range: […])` cites it, and a write on any of them is checked against all of them. One declaration rather than each model listing its siblings, because the model nobody updated is the one that lets two rows overlap. Every citing model must carry every field. More than one field is one key: `scope personDay(personId, dayId)` grades a wall-clock `@time` range per day, where `person` alone would call Monday 09:00–12:00 and Tuesday 09:00–12:00 an overlap.",
    'scope person(employeeId)',
    {
      context: 'model Shift {\n  id         Int      @id\n  employeeId Int\n  startsAt   DateTime\n  endsAt     DateTime\n  @@exclude(person, range: [startsAt, endsAt])\n}',
      seeAlso: ['model:exclude']
    }
  ),

  t(
    'function',
    'schema',
    'declare',
    '<name>(p: Type, …): Type { @@expr("…") }',
    'A named SQL expression, so a formula written once can be used by every @generated field that needs it. The body is @@expr and nothing else.',
    'function discount(price: Int, pct: Float): Int {\n  @@expr("CAST({price} * (1.0 - {pct}) AS INTEGER)")\n}',
    { seeAlso: ['generated'] }
  ),

  t(
    'trait',
    'schema',
    'declare',
    '<Name> { fields… attributes… }',
    'A reusable model fragment spliced in with @@trait(T). Erased at parse, so nothing downstream knows it existed. Cannot carry @id, @@id, @@map, @@db or @@fts.',
    'trait Timestamps {\n  createdAt DateTime @default(now())\n  updatedAt DateTime @updatedAt\n}',
    {
      seeAlso: ['trait'],
      note: 'Erased at splice time, so a trait counts zero against the parsed schema. Count it off the source text.'
    }
  ),

  t(
    'extend',
    'schema',
    'declare',
    'model <Name> { fields… attributes… }',
    'Add to a model this schema did not declare — typically one an `import` brought in from a package. The package owns the columns; the app owns where those rows sit in its own schema: the relation back to its own User, whether they are audited, and under row tenancy that they span tenants. None of that can be in the shipped file, because a package cannot know it. Adds only — a field or a single-valued attribute the model already declares is refused by name, and so is an extend naming no model.',
    'extend model Session {\n  user User @relation(fields: [userId], references: [id], onDelete: Cascade)\n  @@index([userId])\n}',
    {
      context:
        'model Session {\n  id     String @id @default(uuid())\n  userId String\n  @@gate(8)\n}\nmodel User {\n  id String @id @default(uuid())\n  @@gate(4)\n}',
      seeAlso: ['schema:trait'],
      note: "The opposite direction of @@trait, and both exist: a trait is opted INTO by the model, which needs the model's author to have known about it. An extend does not. @@tenant(none) and @@trail(audit) are the other two an app usually adds here. Applied before traits, so an extend may carry a @@trait(T) of its own."
    }
  ),

  t(
    'type',
    'schema',
    'declare',
    '<Name> { fields… }',
    'The shape of a JSON value, used as `Json @type(Address)` and validated on write. Scalars, optionals, arrays, enums, validators and nested types only — no relations, no keys, no encryption, no file fields.',
    'type Address {\n  street String\n  city   String\n  state  String?\n}',
    { seeAlso: ['type'] }
  )
]

// ─── field attributes ─────────────────────────────────────────────────────────

const FIELD = [
  // identity
  t('id', 'field', 'identity', '', 'The primary key. One per model.', 'id Int @id'),
  t(
    'unique',
    'field',
    'identity',
    '',
    'A unique constraint on this column. A soft-deleted row keeps its value, so a write naming a value a deleted row holds is refused by name (SoftDeletedUniqueError, 409) rather than by SQLite.',
    'email String @unique',
    { seeAlso: ['unique', 'softDelete'] }
  ),
  t(
    'map',
    'field',
    'identity',
    '("column_name")',
    'The column name in SQL, where it differs from the field name. Litestone emits camelCase verbatim otherwise.',
    'firstName String @map("first_name")',
    { seeAlso: ['map'] }
  ),
  t(
    'default',
    'field',
    'identity',
    '(value | [value, …] | now() | now() + 4h | uuid() | ulid() | cuid() | nanoid() | auth().<claim> | <sibling> | <relation>.<column> | autoincrement())',
    'The value used when a write names no other. An array column takes an array literal — `@default([])`, `@default(["a", "b"])`, `@default([Active])` for enum members — and already defaults to the empty list with no attribute at all. `auth()` reads the calling principal, which is how row tenancy stamps its column. A sibling column (`slug String @default(title) @slug`) is copied from the same payload; `<relation>.<column>` copies a column of the parent the payload names, read through the caller\'s own client, so a parent she cannot read fills nothing and the create is refused by the relation\'s name. A defaulted column leaves create-mode `required` and stays writable: a stated value wins. `uuid()` is a column DEFAULT; `ulid()`, `cuid()` and `nanoid()` are generated by the client at insert time, on the id or on any other column.',
    'createdAt DateTime @default(now())'
  ),
  t(
    'sequence',
    'field',
    'identity',
    '(scope: <field> | [<field>, …])',
    "A counter scoped to another field's value — invoice #0001 per account. Litestone keeps the counters in _litestone_sequences.",
    'number Int @sequence(scope: accountId)',
    { extraFields: 'accountId Int' }
  ),
  t(
    'rank',
    'field',
    'identity',
    '(scope: <field> | [<field>, …])',
    "A position a person drags, as a fractional key: a move writes one row. A create with no key lands at the end of its scope, and so does an update moving a row to another scope; a read sorted by it ties on the id. The scope compares with IS, so NULL is one scope. `rebalance()` rewrites a scope's keys when drags have grown them.",
    'rank String @rank(scope: stateId)',
    { extraFields: 'stateId Int' }
  ),

  // relate
  t(
    'relation',
    'field',
    'relate',
    '(["name",] fields: [...], references: [...][, onDelete][, onUpdate][, enforced: false])',
    "A foreign key. The scalar column and the relation field are separate declarations; `fields` names the former and `references` the target's key. `enforced: false` keeps the relation and emits no constraint, for a reference whose parent may never land — what `@@mirror` derives on a Provider's ids.",
    'author User @relation(fields: [authorId], references: [id])',
    {
      context: 'model User { id Int @id }',
      extraFields: 'authorId Int',
      values: [
        vals(
          'onDelete',
          ['Cascade', 'SetNull', 'Restrict', 'NoAction'],
          'author User @relation(fields: [authorId], references: [id], onDelete: %s)'
        )
      ]
    }
  ),
  t(
    'from',
    'field',
    'relate',
    '(<Model>, last|first|count|sum|avg|max|min|exists: … [, where][, orderBy][, via][, withDeleted][, withTemplates])',
    'A value read off another model — the last order, the count of comments, the sum of a column. Computed in SQL, so unlike @computed it can be filtered and sorted by.',
    'orderCount Int @from(Order, count: true)',
    {
      // The operation decides the field's TYPE, so each carries its own probe.
      values: [
        vals(
          'operation',
          [
            withProbe('last', 'latest Order? @from(Order, %s: true)'),
            withProbe('first', 'earliest Order? @from(Order, %s: true)'),
            withProbe('count', 'orders Int @from(Order, %s: true)'),
            withProbe('exists', 'hasOrder Boolean @from(Order, %s: true)')
          ],
          'orders Int @from(Order, %s: true)'
        )
      ],
      context:
        'model Order {\n  id        Int @id\n  exampleId Int\n  example   Example @relation(fields: [exampleId], references: [id])\n}',
      seeAlso: ['computed', 'derived'],
      note: 'Reads back down a declared relation, so the target model must carry one to here.'
    }
  ),
  t(
    'stale',
    'field',
    'relate',
    '(on: [<relation>.<relation>[(where: <expression>)], …])',
    "Marks a stored value the app computes as stale: a write to any listed source row sets this Boolean on every live row of this model that reaches it, by trigger, in the write's own statement. The app's job computes the value and clears the mark by writing the successor row with it false.",
    'stale Boolean @default(false) @system @stale(on: [orders])',
    {
      context:
        'model Order {\n  id        Int @id\n  exampleId Int\n  example   Example @relation(fields: [exampleId], references: [id])\n}',
      extraFields: 'orders Order[]',
      seeAlso: ['from', 'field:system'],
      note: 'Each source is a relation path walked from this row; where: reads the source row bare and this row as this.col, as a @from does. A source nobody listed, and a row that does not exist yet, stay the job\'s to find.'
    }
  ),
  t(
    'edge',
    'field',
    'relate',
    '(ref: <Model>[, key][, as][, onMissing: error|skip])',
    "A value that lives on a relationship rather than on the row — a join table's payload, read as if it were a column here.",
    'role String @edge(ref: Team)',
    {
      context: 'model Team { id Int @id }',
      seeAlso: ['scoped'],
      values: [
        vals('onMissing', ['error', 'skip'], 'role String @edge(ref: Team, onMissing: %s)')
      ]
    }
  ),
  t(
    'scoped',
    'field',
    'relate',
    '[(as: <ns>[, onMissing: …])]',
    'Shorthand for @edge bound to the @@auth model — a per-viewer value. Resolved once the @@auth model is known.',
    'starred Boolean @scoped',
    { context: 'model User { id Int @id  @@auth }', seeAlso: ['edge', 'auth'] }
  ),

  // derive
  t(
    'computed',
    'field',
    'derive',
    '',
    'A value with no column, produced on read by application code. Cannot be filtered, sorted or paginated by — $checkOrderBy refuses it by name and says why.',
    'displayName String @computed',
    { seeAlso: ['transient', 'derived', 'from'] }
  ),
  t(
    'transient',
    'field',
    'derive',
    '',
    "The mirror of @computed: a value the caller WRITES that is never stored and never read back. Junction validates it with the model's own rules and lifts it onto ctx.transients, so nothing below the API boundary sees it. Takes no arguments.",
    'notifyOwner Boolean @transient',
    { seeAlso: ['computed', 'field:system', 'guarded'] }
  ),
  t(
    'derived',
    'field',
    'derive',
    '(<expression>)',
    "A value computed in SQL from this row's own columns, in the declarative expression language rather than a SQL string — so the schema says what it depends on. Filterable and sortable, and it can change because the clock moved.",
    'overdue Boolean @derived(dueAt < now() && completedAt == null)',
    {
      extraFields: 'dueAt DateTime\n  completedAt DateTime?',
      seeAlso: ['generated', 'computed']
    }
  ),
  t(
    'generated',
    'field',
    'derive',
    '(a * b | `{a} {b}` template | "sql expr" [, stored])',
    'A real generated column. The quote picks the language: unquoted is + - * and round() over numeric columns, a backtick template is literal text with the fields interpolated — both reach the client as x-litestone-generated, so a screen previews a draft — and a double-quoted string is SQL with {field} → "field", server-only. `stored` writes it to disk instead of computing on read.',
    'total Float @generated(qty * price)',
    { extraFields: 'qty Int\n  price Float', seeAlso: ['function', 'derived'] }
  ),
  t(
    'hardDelete',
    'field',
    'derive',
    '',
    'On a File field: delete the stored object even when the row is only soft-deleted.',
    'avatar File @hardDelete',
    { seeAlso: ['keepVersions', 'softDelete', 'keep'] }
  ),
  t(
    'keep',
    'field',
    'derive',
    '',
    'On a hasMany field of a @@softDelete parent: these children stay live when the parent is soft-deleted, and so does everything below them. The third fate a child can have, beside cascade and @hardDelete — a receipt outliving the customer record it names.',
    'orders Order[] @keep',
    {
      context:
        'model Order {\n  id        Int @id\n  exampleId Int\n  example   Example @relation(fields: [exampleId], references: [id])\n  deletedAt DateTime?\n  @@softDelete\n}',
      seeAlso: ['softDelete', 'hardDelete']
    }
  ),

  // protect
  t(
    'omit',
    'field',
    'protect',
    '[(all)]',
    'Left out of results unless asked for. Bare: skipped in lists, present on findUnique. `(all)` means never, unless explicitly selected. A visibility default, not a boundary — it does not refuse a write.',
    'notes String @omit',
    {
      seeAlso: ['guarded', 'field:system'],
      values: [vals('level', ['all'], 'notes String @omit(%s)')]
    }
  ),
  t(
    'guarded',
    'field',
    'protect',
    '',
    'A system-context lock, BOTH directions: absent from reads and refused on writes by name, unless the call names the column in system: [...] or runs asSystem(). Takes no argument — not a level (@guarded(5) does not parse) and not a scope (@guarded(all) was accepted for a while and did nothing). An explicit select does not unlock it; @omit(all) is the word for a column a caller may read by naming it, and the two stack. A required @guarded column makes the model uncreatable below level 8 unless the application fills it: naming the column in system: [...] on the create keeps the gate, the policies and the audit actor and writes that one column — the digest on a grant row is the shape. It is not exclusive with @encrypted — @secret expands into exactly that pair — but writing both by hand is @secret spelled out.',
    'internalScore Int @guarded',
    { seeAlso: ['field:system', 'encrypted', 'secret', 'omit', 'field:allow'] }
  ),
  t(
    'system',
    'field',
    'protect',
    '',
    "Written by the application, never by the caller: readable by anyone, refused on write by name. Reaches the client as readOnly, so a generated form does not offer it, and it is out of create-mode `required`. The app fills it by naming the column — update({ …, system: ['trackingCode'] }).",
    'trackingCode String @system',
    { seeAlso: ['guarded', 'transient', 'immutable'] }
  ),
  t(
    'local',
    'field',
    'protect',
    '',
    "The app's own column on a @@mirror model, which every other stored column there is not: the Provider's columns are @system by derivation, so a caller's write to one is refused rather than overwritten by the next sync. A caller writes this one under the usual rules, and a claimed model's forward writes it as the caller after the Provider's row lands. Refused off a @@mirror model, on its key, on the @id, on a relation, and beside @system.",
    'starred Boolean @default(false) @local',
    {
      extraFields: 'externalId String\n  @@mirror(key: externalId)',
      seeAlso: ['model:mirror', 'field:system']
    }
  ),
  t(
    'immutable',
    'field',
    'protect',
    '[(after: <move>)]',
    "Written once, at create, and never again by anybody — an update payload naming the column is refused by NAME, whether or not the value differs. What a document is: an invoice's number, the instant it was issued and the total it was issued for. It is the constraint tier, so asSystem() does not drop it, where the gate, the row policies and @guarded all fall away there; a raw UPDATE still bypasses it, as it does a @check. Reaches the client as readOnly in the UPDATE schema alone, so a generated create form still offers the box. On a model with a @seals move the bare word freezes at the seal instead. (after: <move>) names a later instant: writable until that move's target, refused from there and from every state reachable from it — a signature written by the accept, after the terms sealed at approve.",
    'issuedAt DateTime @immutable',
    { seeAlso: ['field:system', 'guarded', 'version', 'seals'] }
  ),
  t(
    'monotonic',
    'field',
    'protect',
    '[(down)]',
    "The column may only grow — a resume offset a replayed chunk never moves backwards; (down) may only fall. Equal is legal, so the same write twice is idempotent, and NULL takes any first value but is never written back. Enforced in the UPDATE's own WHERE, so two racing writers cannot both pass, and a write the wrong way is refused by name (MonotonicError, 409, not retryable) with the row unchanged; an increment is held to the same direction, and one row going backwards refuses a whole updateMany. The constraint tier, as @immutable is: asSystem() does not drop it. Int (with or without @big) and DateTime; upsertMany naming the column in its conflict half is refused by name.",
    'received Int @default(0) @monotonic',
    { seeAlso: ['immutable', 'version'] }
  ),
  t(
    'sealed',
    'field',
    'protect',
    '',
    "On a hasMany field of a model that declares a @seals move: these children are part of the DOCUMENT, so once the parent seals they may not be created, changed or removed. It goes on the side that OWNS the children, because sealing is the parent's event and a child cannot know when its parent's machine moved. Never inferred — every child relation on a sealing model looks sealable and they are not; a payment against an issued invoice is exactly the row that must keep arriving.",
    'lines InvoiceLine[] @sealed',
    {
      context:
        'enum DocState {\n  draft\n  issued\n}\n\nmodel InvoiceLine {\n  id        Int @id\n  exampleId Int\n  example   Example @relation(fields: [exampleId], references: [id])\n}',
      extraFields:
        'state DocState @default(draft)\n  @@transitions(state, issue: draft -> issued @seals)',
      seeAlso: ['transitions', 'immutable', 'keep']
    }
  ),
  t(
    'override',
    'field',
    'operate',
    '',
    "This field replaces, whole line, the one a @@trait supplies under the same name — a host tightening a reference trait's default or column name. Without it a redeclare is refused, naming both the field and the trait; on a field no trait supplies it is refused, so a trait that drops the field says so at every host. Not in a trait or a type.",
    'createdAt DateTime @default(now()) @map("created_at") @override',
    {
      context: 'trait Dates {\n  createdAt DateTime @default(now())\n}',
      extraFields: '@@trait(Dates)',
      seeAlso: ['schema:trait', 'model:trait']
    }
  ),
  t(
    'capability',
    'field',
    'protect',
    '',
    "Writing THIS column is its own capability — `Server.hostname`, held by a Role row rather than declared anywhere. Opt-in per column and never derived wholesale: every writable column on a real app is hundreds, which is not a list anybody picks from. Needs the model's own @@capabilities, and is refused by name without it.",
    'hostname String @capability',
    // The probe needs the model's own switch: without it the column tier is a
    // declaration that means nothing, and the parser refuses it by name.
    { seeAlso: ['capabilities', 'guarded', 'field:allow'], extraFields: '@@capabilities' }
  ),
  t(
    'encrypted',
    'field',
    'protect',
    '',
    "Encrypted at rest. Hides the value from a reader and stays WRITABLE, which is what a caller submitting a secret needs. Not a guard: the choice is @allow(write, …) for a column some callers may set, @guarded for one only asSystem() touches, and @encrypted for one anybody may write and nobody may read back.",
    'ssn String @encrypted',
    { seeAlso: ['secret', 'hashed', 'guarded'] }
  ),
  t(
    'hashed',
    'field',
    'protect',
    '',
    'One-way hashed on write: a keyed HMAC, matched by equality in a where and never read back. For a random token, not a password — a bcrypt or argon2 digest is salted per row, so the application reads it back to verify it, and it lives in a @guarded column. Beside @secret it is the credential a server verifies: the digest replaces the @encrypted half, and the lock and the audit trail stay.',
    'loginToken String @hashed',
    { seeAlso: ['encrypted', 'secret', 'guarded'] }
  ),
  t(
    'opaque',
    'field',
    'protect',
    '',
    'Bytes a client sealed before they arrived: the server stores them and cannot read them, which is the opposite of @encrypted (the server holds that key). It reads back as written, for whoever the gate admits. Refused in @@index, @@unique, @@fts, @@label and a sort, and a where over it takes null and equality. The audit trail writes [opaque:<digest>], so an edit still says which sealed column moved.',
    'name String @opaque',
    { seeAlso: ['encrypted', 'guarded', 'personal'] }
  ),
  t(
    'personal',
    'field',
    'protect',
    '[(<category>)]',
    'A column about a person. The audit trail logs it as [personal] in place of the value, and a redacted copy drops it. It does not hide the column from a reader — that is @omit and the gate. The category is one of a closed list and feeds the data map only; free text that fits none is a bare @personal.',
    'email String @personal(contact)',
    {
      seeAlso: ['person', 'model:trail', 'omit'],
      values: [
        vals(
          'category',
          ['contact', 'device', 'location', 'government', 'financial', 'employment', 'communication',
           'demographic', 'health', 'genetic', 'biometric', 'characteristic', 'criminal'],
          'email String @personal(%s)'
        )
      ]
    }
  ),
  t(
    'redacted',
    'field',
    'protect',
    '',
    'A readable column the audit trail does not keep: it logs as [redacted] in field entries and in before/after, as a protected one does, and changes nothing about who reads it — that is @omit and the gate. For a value that is not a person, such as a URL carrying a key in its query string; a column about a person is @personal.',
    'url String @redacted',
    { seeAlso: ['personal', 'model:trail', 'omit'] }
  ),
  t(
    'secret',
    'field',
    'protect',
    '[(rotate: …)]',
    'Expands at parse into @encrypted @guarded @trail(<trail db>). `deterministic: true` stores the same value as the same bytes, so it can be looked up by equality and still rotated — an API key is both. Beside @hashed (`token String @secret @hashed`) it is one-way instead: no @encrypted half, matchable in a where, never readable even by asSystem(), @guarded and logged, and skipped by $rotateKey unless orphaned by name — a device token a server verifies and never shows. It is @guarded, so a REQUIRED @secret column leaves the model uncreatable below level 8: only asSystem(), or a call naming the column in system: [...], writes it. A key the caller writes and nobody reads back, one an admin pastes in from a provider\'s dashboard, is @encrypted.',
    'apiKey String @secret',
    { seeAlso: ['encrypted', 'guarded', 'field:trail'] }
  ),
  t(
    'check',
    'field',
    'protect',
    '("sql expression"[, "message"])',
    'A SQL CHECK constraint on the column. Enforced by SQLite, so it holds against raw statements too. The optional message is the sentence a form shows under the control; without it a refusal reads `is not valid`. Written as `<condition> OR <this column> IS NULL` it says which rows may hold the column at all, and a condition over this row\'s own columns reaches the client as `x-litestone-check-where`: a form hides the box in every other row. Beside a `@required(where: …)` naming the same rows, that is how a type column selects its columns, and `litestone types` emits one shape per type.',
    'age Int @check("age >= 0", "must not be negative")',
    { seeAlso: ['required', 'model:check'] }
  ),
  t(
    'validate',
    'field',
    'validate',
    '',
    "Graded by a rule written in code: a `$validate` entry in the app's computed.js whose `path` names this field, `{ check: data => boolean, message, path: ['source'] }`. The answer when the check is not SQL (a template must compile, a document must parse), and it runs in the Data boundary's validation pass, so a principal's client, `asSystem()`, a job and a seed are all graded, which a service hook is not. Boot refuses this marker with no rule naming the field, and a rule naming a field without it. `check` receives the write's data, so an update is graded on the fields it sends. A rule over several fields that names none is `@@validate`.",
    'source String @validate',
    { seeAlso: ['field:check', 'model:validate'] }
  ),
  t(
    'allow',
    'field',
    'access',
    "(read|write|all, <expression>)",
    'Field-level access: the column is stripped from results, or dropped from write data, when the expression is false. Several @allow on one field OR together. asSystem() bypasses them.',
    "salary Int @allow(read, auth().isAdmin)",
    { seeAlso: ['guarded', 'field:system', 'model:allow'] }
  ),

  // stamp
  t(
    'updatedAt',
    'field',
    'stamp',
    '',
    'Set to now() on every update.',
    'updatedAt DateTime @updatedAt'
  ),
  t(
    'updatedBy',
    'field',
    'stamp',
    '[(<authField>)]',
    'Stamped with the calling principal on every update.',
    'updatedById Int? @updatedBy',
    { seeAlso: ['field:createdBy', 'model:updatedBy'] }
  ),
  t(
    'createdBy',
    'field',
    'stamp',
    '[(<authField>)]',
    'Stamped with the calling principal on create.',
    'createdById Int? @createdBy',
    { seeAlso: ['field:updatedBy', 'model:createdBy'] }
  ),
  t(
    'version',
    'field',
    'stamp',
    '',
    'Optimistic concurrency. An update must carry back the revision it read; a mismatch is a 409 naming both numbers (VersionConflictError). Reaches the client as x-version, and createResource remembers the revision a screen READ — a WS push does not move it.',
    'version Int @version',
    { seeAlso: ['keepVersions'] }
  ),
  t(
    'big',
    'field',
    'shape',
    '',
    "The column's values use the whole 64 bits. SQLite's INTEGER always did; the CROSSING did not — a value goes out and comes back through a JS number, which stops being exact at 9,007,199,254,740,991, so past it the rounded double is stored and a DIFFERENT number is read back with nothing raised (FJS-643). A @big column is read back and written as a decimal STRING, which is what node-postgres does with int8 and what mysql2's bigNumberStrings is for — a BigInt would be exact and JSON.stringify throws on one, which is every response, every frame and every audit snapshot. Ordering, comparison, MAX, an index and AUTOINCREMENT all stay numeric, because SQLite applies the column's affinity to a text parameter, and arithmetic in application code has to say BigInt(v) first. STRICT already refuses the three ways the value stops being exact — past int64 (which a loose table demotes to REAL), a non-numeric string, and a fraction — so no CHECK is emitted except under @@noStrict, which is the one shape that turned STRICT off. For a snowflake id, a nanosecond timestamp, or a foreign BIGINT that litestone import now maps here. Not with @scale or @money, which bound the column to 2^53 for the opposite reason.",
    'externalId Int @big',
    { seeAlso: ['scale', 'money'] }
  ),
  t(
    'collate',
    'field',
    'shape',
    '(binary | nocase | rtrim)',
    "The order a String column sorts and compares in, written into the column so ORDER BY, `=` and an index on it agree. SQLite's default is binary, so `BNI` sorts before `Bing` and a picker ordered by its label puts every capitalised word before every lowercase one; nocase folds ASCII case. It folds ASCII only (bun:sqlite ships no ICU), so `Émile` still sorts after `Zed`. Changing it on a populated column rebuilds the table. Refused off a stored String column and beside @encrypted, @secret and @hashed.",
    'label String @collate(nocase)'
  ),
  t(
    'scale',
    'field',
    'shape',
    '(<places>)',
    'The column is an integer and the decimal point sits <places> places in — 1_500_000 at scale 6 is 1.5. Exact where a Float is not: SQLite has no fixed-point type, and the drift lands on multiplication and on comparing two derived numbers, which is what a reorder point or a projected on-hand IS. What a caller sends and reads back is the WHOLE number of minor units; a value with a fraction is refused by name. At most 9 places, or a 64-bit integer runs out of room in front of the point.',
    'qty Int @scale(6)',
    { seeAlso: ['money'] }
  ),
  t(
    'money',
    'field',
    'shape',
    '(<CURRENCY>[, places: <n>]) | (field: <column>[, places: <n>])',
    "An amount, stored as a whole number of minor units. The scale is DERIVED from the currency and is not the author's to pick — JPY has none, USD has two, KWD has three — and the ISO 4217 table is shipped by @frontierjs/toolbelt rather than read off the host, because Intl answers how an amount is DISPLAYED and node and bun disagree about fourteen currencies including the dinar, so a code ISO does not carry is refused at parse rather than silently taking two places. `field:` names a sibling String column holding the code per row, for a shop that takes more than one currency. A bare @money is refused: with no currency there is no scale. `places: n` is for a rate finer than a cent ($0.00025 a call): the currency still decides the point and n adds digits past its minor unit, so @money(USD, places: 6) is 8 places and the stored integer is the amount times 10^8, capped at 9 places in all and refused beside @scale or @big. Formatting is formatMoney in @frontierjs/toolbelt/units; rounding and splitting a bill are the application's, not the schema's.",
    'total Int @money(USD)',
    { seeAlso: ['scale'] }
  ),
  t(
    'unit',
    'field',
    'shape',
    '(<symbol>)',
    "What the number COUNTS. A column holding grams is an Int and the unit lives in the identifier (weightGrams), which no tool parses — so the fact is stated and no form, no agent and no atlas can act on it. @unit(g) puts it where they can read it. The value is NOT converted or coerced: what a caller sends is what is stored, exactly as @money's minor units are, and the declaration says what those units are rather than changing them. The symbol comes from a closed table in @frontierjs/toolbelt/units and one it does not hold is refused at parse, because the attribute's whole contract is that the symbol resolves to a DIMENSION — which is what a renderer groups by and a converter needs. Case is part of a unit: MB is a megabyte and Mb a megabit, so a wrong case is refused by name with the one that was meant. Six dimensions — duration ms s min h d wk mo yr, information B KB MB GB TB PB, length mm cm m km in ft yd mi nmi, mass mg g kg t oz lb, pixel px (an image's width and height), ratio % (@unit(%) -- quoted @unit(\"%\") parses too). mo and yr carry no conversion factor and convertUnit refuses them by name rather than inventing a length for a month. Composes with @scale, which says where the point sits rather than what is counted: @scale(3) @unit(kg) is thousandths of a kilogram. Not with @money, where the currency already is the unit. Reaches the client as x-unit, and is legal inside a `type` block too.",
    'timeout Int @unit(s)',
    { seeAlso: ['scale', 'money'] }
  ),
  t(
    'point',
    'field',
    'shape',
    '(<latKey>, <lngKey>)',
    "The Json value on this field is a coordinate, and these two of its keys carry it. The whole declaration of one — an object, two numeric keys, ±90 / ±180, both or neither — because that floor is the same in every application, which is why the attribute carries it rather than a shape each schema declares (@money is the same move). The keys are NAMED because the value is the app's: @point(lat, lng) and @point(latitude, longitude) are both ordinary, and inferring them from the shape is silently wrong for the model whose `lat` is a lathe setting. Two VIRTUAL generated columns are emitted beside it, <field><Key>, and a composite index over the pair: they store nothing and the index holds the numbers, which is what lets a point live in one JSON value and still be pruned by a b-tree. A query names those COLUMNS — a WHERE that repeats json_extract() reads as a full SCAN even with the index present, because SQLite matches the column and not the expression. The shape and range CHECKs are emitted with coalesce(), since a CHECK fails only on FALSE and the natural spelling admits every object that has no coordinate at all. @type beside it grades the REST of the object and may only NARROW the range; not with @encrypted, whose bytes json_extract reads as no location.",
    'site Json @point(lat, lng)',
    { seeAlso: ['field:type', 'generated'] }
  ),
  t(
    'vector',
    'field',
    'shape',
    '(<dimensions>)',
    "The Bytes column holds that many float32 dimensions and can be ordered by similarity: orderBy: { embedding: { near: queryVector } }, most similar first. A marker on storage that already exists rather than a ninth scalar (FJS-D332) — Embedding(n) would be this grammar's first PARAMETERIZED type, and the parameter would then have to travel into the DDL, the differ, the JSON Schema, select, orderBy, patch semantics and the audit trail; `String @date` and `@point` are the same decision already made twice. Retrieval is an ordering on the ordinary read and NOT a verb of its own (FJS-D333), so where, select, include, cursors, @@softDelete, the tenant filter, both row policies and the gate all apply by doing nothing — search() earned a verb because FTS5 is a different engine on a different table, and a vector column is on the model's own. The comparison is cosine DISTANCE: 0 identical, 1 orthogonal, 2 opposite, so it sorts ascending. A length CHECK is emitted and no index is — measured at sqlite-vec 0.1.9, its vec0 virtual table is exact brute force and came out SLOWER than a plain scan at 50k rows, so what prunes a similarity read is the caller's own where, which measured 3-4x on a quarter of the rows. Two writes are refused at the boundary because the CHECK grades length alone and neither is visible afterwards: an all-zeros vector, which is what an empty or failed embed() returns and whose distance is NULL — and NULL sorts FIRST, making that row the best match for every query with a 200 — and a NaN, which sorts unpredictably rather than losing. A row whose vector is NULL is absent from a nearest-first list rather than failing it. SQL-side comparison needs sqlite-vec, which FJS-D331 makes an optional accelerator a server installs; not with @encrypted, @hashed, @unique or @@fts, whose encoded or indexed bytes rank by nothing.",
    'embedding Bytes? @vector(1536)',
    { seeAlso: ['point'] }
  ),
  t(
    'keepVersions',
    'field',
    'stamp',
    '',
    'On a File field: keep old objects on update instead of cleaning them up.',
    'document File @keepVersions',
    { seeAlso: ['hardDelete', 'version'] }
  ),
  t(
    'history',
    'field',
    'stamp',
    '(into: <Model>)',
    "Every value the column ever held is a row of the named model — every slug a post ever had, which a router reads to send an old address to the current one. The create, and every update that sets the column, appends {value, owner key} to that model in the write's own transaction at the system grade, so a seed, an asSystem() tinker and a caller the target's gate refuses all record, and a rollback takes the row with it. The target is an ordinary model with its own gate and @@allow: one @relation back to this model and one @id or @unique field of the column's type for the value. That key keeps a former value reserved — another row setting it is refused 409 (UniqueConflictError on this column), the same row may set it again and nothing is appended twice. String or Int; refused beside @encrypted, @hashed, @secret and @guarded.",
    'slug String @unique @history(into: ExampleSlug)',
    {
      context: 'model ExampleSlug {\n  value     String @id\n  exampleId Int\n  example   Example @relation(fields: [exampleId], references: [id])\n}',
      seeAlso: ['field:trail', 'immutable', 'keepVersions']
    }
  ),
  t(
    'trail',
    'field',
    'stamp',
    '(<database>[, reads: false][, writes: false])',
    'Log reads and writes of this one field into a trail database. Both by default.',
    'balance Int @trail(audit)',
    {
      context: 'database audit {\n  path   "./audit.db"\n  model  AuditTrail\n}\nmodel AuditTrail { id Int @id @default(autoincrement()); operation String; model String; createdAt DateTime @default(now()); @@db(audit); @@gate(8) }',
      seeAlso: ['trail', 'database']
    }
  ),

  // transform
  t(
    'trim',
    'field',
    'transform',
    '',
    "Strip surrounding whitespace before validation and write. A Data-boundary rule — transforms do not cross to Junction's validator (FJS-401).",
    'name String @trim'
  ),
  t(
    'lower',
    'field',
    'transform',
    '',
    'Lowercase before validation and write.',
    'email String @lower'
  ),
  t(
    'upper',
    'field',
    'transform',
    '',
    'Uppercase before validation and write.',
    'sku String @upper'
  ),
  t(
    'slug',
    'field',
    'transform',
    '[(<field>…)]',
    'Slugify this field on write. The parenthesized form is not a second transform and its argument is not a source field to stamp from — it is a call to a `function slug` the schema declares (a stored generated column), refused by name without that declaration. To stamp a slug from another field, write `@default(<field>) @slug`.',
    'slug String @slug',
    { seeAlso: ['function'] }
  ),

  // validate
  t(
    'values',
    'field',
    'validate',
    '(<ValueSetName>[, strength: required|open|suggested][, dependsOn: <column>[, matching: <sourceColumn>]])',
    "Where this column's legal values come from. `required` (unstated) refuses anything outside the set; `open` accepts a value the caller typed AND joins it to the set, so the source needs a @@label naming which column receives the text; `suggested` offers the list and enforces nothing. It sits BESIDE @relation rather than instead of it — a foreign key is storage and a value set is resolution, and those are two facts about one column. An enum field is refused: an enum is already a complete set and required by construction. `dependsOn` makes the set DEPENDENT — the list is narrowed by a sibling column of this row, so a state belongs to the chosen country and a variant to the chosen product. It goes here rather than on the valueset because the set is reusable and the controlling column is model-local; which column of the SOURCE it is matched against is derived from the relation both models have to a third, and `matching: <sourceColumn>` states it where that walk cannot decide. The pair is graded in both directions: moving the controller is refused when it makes the stored value illegal.",
    'tag String @values(TaskTag)',
    {
      context:
        'model Tag {\n  id    Int    @id\n  label String @unique\n  @@label(label)\n}\n\nvalueset TaskTag {\n  source Tag\n  value  label\n}',
      seeAlso: ['valueset', 'relation'],
      values: [
        vals('strength', ['required', 'open', 'suggested'], 'tag String @values(TaskTag, strength: %s)')
      ],
      note: 'Dependent form: `stateId String @values(States, dependsOn: countryId)` — the list is that country\'s states. A picker cannot ask for it before the controlling column has a value, and answers empty rather than offering the whole set.'
    }
  ),
  t(
    'label',
    'field',
    'validate',
    '("Human name")',
    'The human name for this column. Emitted as `title` in JSON Schema and read straight into a generated form\'s label — a field\'s label is read off its OWN schema, never a $ref target. **The one attribute an ENUM MEMBER may also carry**, for the same reason and with the same grammar: `active @label("In progress")` is what a select shows. Every other attribute on a member is refused by name — a member is a symbol, not a column.',
    'sku String @label("Stock code")',
    { seeAlso: ['enum', 'label'] }
  ),
  t(
    'deprecated',
    'field',
    'shape',
    '[("reason")]',
    'This column is on its way out. It changes nothing about the table, reads or writes. It reaches JSON Schema as deprecated: true and the generated types as a JSDoc @deprecated tag, so an editor strikes through each use. The removal itself is a migration (litestone migrate create).',
    'fullName String @deprecated("use name instead")',
    { seeAlso: ['field:label'] }
  ),
  t(
    'required',
    'field',
    'validate',
    '[([where: <expr>][, "message"])]',
    'Which rows need a value in this column, and what to say when one does not. Bare it only carries the MESSAGE — the absence of `?` is the rule — and it is refused on an optional field, where that message could never fire. `where:` is the other half and wants the opposite type: it MAKES the column required, in the rows the predicate admits, so it needs the `?` the bare form forbids. The predicate reads this row\'s own columns and nothing else, because it becomes a CHECK on the table — which is the reach a boundary rule cannot have, holding against a migration, a seed, asSystem() and a raw statement. auth(), now(), check() and a relation hop are each refused by name: a CHECK sees no caller, no clock it can be trusted with, and no other table. The boundary refuses FIRST and names the FIELD, which is the half a table constraint cannot do — SQLite reports a violation by the constraint\'s source text and has no field to blame. Adding one to a populated table whose rows do not satisfy it fails the migration with nothing applied. Either way the message reaches the browser as x-messages and renders in <Form>, beside the control it is about.',
    'trackingCode String? @required(where: status == \'shipped\', "A shipped order needs a tracking code")',
    {
      context:     'enum OrderStatus { draft shipped cancelled }',
      extraFields: 'status OrderStatus @default(draft)',
      seeAlso:     ['field:check', 'field:label'],
    }
  ),
  t(
    'email',
    'field',
    'validate',
    '[(message)]',
    'Must be an email address.',
    'email String @email'
  ),
  t('url', 'field', 'validate', '[(message)]', 'Must be a URL.', 'website String @url'),
  t(
    'phone',
    'field',
    'validate',
    '[(message)]',
    'Must be a phone number.',
    'phone String @phone'
  ),
  t(
    'syntax',
    'field',
    'validate',
    '(lang)',
    'Says the text is written in a syntax, named by its file extension — md, sql, js, html, css, json, lite, txt. No validation: a generated form offers the editor for it and a cell shows it highlighted; md and txt get a textarea, and txt is shown as written.',
    'query String @syntax(sql)'
  ),
  t(
    'accept',
    'field',
    'validate',
    '("image/*")',
    "On a File field: the content types accepted. Reaches the browser as the file input's accept.",
    'avatar File @accept("image/*")'
  ),
  t(
    'digest',
    'field',
    'validate',
    '(column)',
    "On a File field: the String column beside it that holds the SHA-256 of the file's bytes, lowercase hex. A write that leaves the column out has it filled; one that states a different hash is refused naming both columns; the column follows the file, so it cannot be set without the file and clearing the file clears it.",
    'file File @digest(sha256)\n  sha256 String?'
  ),
  t(
    'date',
    'field',
    'validate',
    '[(message)]',
    'Must be a calendar date.',
    'birthday String @date'
  ),
  t(
    'datetime',
    'field',
    'validate',
    '[(message)]',
    'Must be an ISO-8601 instant.',
    'seenAt String @datetime'
  ),
  t(
    'time',
    'field',
    'validate',
    '[(seconds: true[, message: "..."])]',
    'Must be HH:MM, 24-hour, leading zeros required. `seconds: true` also accepts HH:MM:SS. Named arguments only.',
    'opensAt String @time(seconds: true)'
  ),
  t(
    'zone',
    'field',
    'validate',
    '[(message)]',
    "Must be an IANA time zone name as the host's ICU table spells it — America/Denver, UTC. An offset (+05:00) and a case-folded name (utc) are refused, since a day read in one is not the same day on every runtime. The column @zoned names must carry it, because a value no zone resolves would throw inside every read that resolves it.",
    'timeZone String @zone'
  ),
  t(
    'cron',
    'field',
    'validate',
    '[(message)]',
    "Must be a five-field cron expression (minute hour day-of-month month day-of-week) as @frontierjs/toolbelt/cron reads it — the grammar Caravan's clock runs — so an expression the clock would refuse at bind is refused at write, naming the field it gets wrong (minute value is 61). A rule stored on a row is how a recurring wall-clock occurrence is declared: a job file binds one schedule per row from the column and a @zone beside it (defineJob schedules), and the once-ness of each occurrence across a daylight gap or overlap is Caravan's, not the schema's.",
    'rule String @cron',
    { seeAlso: ['zone'], extraFields: 'timeZone String @zone' }
  ),
  t(
    'zoned',
    'field',
    'shape',
    '([<date>, <time>,] <field> | <relation>.<field>[, after: <field>])',
    "The last argument is always the zone: a @zone column of this row, or of a to-one relation one hop away — never further, since every read of the column would pay the join. It may instead name an Int @unit(min) column, the fixed UTC offset a wall clock was recorded with (EXIF and ISO write +02:00): every read then resolves at that offset, with no gap or repeated hour, and a write outside -720..840 minutes is refused. A @zone carries the zone's rules and an offset only the moment already observed, so a clock that will fire in the future names a @zone. On a String @date or @time it is the only argument, and the column is a wall clock read in that zone: a @@commitment on a @zoned day is owed at midnight in the row's own zone, so one due() sweep closes a Tokyo row and a Los Angeles one each on its own calendar; a row whose zone is null is read in the call's timeZone, then UTC. Reaches the client as x-zoned, the path as written. On a DateTime it takes three — startsAt DateTime @zoned(onDate, startLocal, site.timeZone), a String @date and a String @time on this row — and the column is the instant they resolve to, which litestone writes: derived on create, refused from every caller, recomputed on a write to either source or the relation, and recomputed for every child in the same unit when the zone itself is written, with @@exclude graded over the new instants. A wall clock in a spring-forward gap takes the later side and a repeated hour its earlier instant. An update reaching several rows must move them all to one instant. An end that may fall on the next day names its start — endsAt DateTime @zoned(onDate, endLocal, site.timeZone, after: startsAt) — and is read on the day after when it resolves at or before that start, so 22:00–06:00 ends the next morning and an end equal to its start is 24 hours; the start must be a @zoned DateTime of this row on the same day and zone, and not anchored itself.",
    'endsOn String @date @zoned(timeZone)',
    { seeAlso: ['zone', 'date', 'time', 'commitment'], extraFields: 'timeZone String @zone' }
  ),
  t(
    'regex',
    'field',
    'validate',
    '("pattern"[, message])',
    'Must match the pattern.',
    'code String @regex("^[A-Z]{3}$")'
  ),
  t(
    'length',
    'field',
    'validate',
    '(min[, max][, message])',
    'String length bounds.',
    'name String @length(1, 80)'
  ),
  t(
    'startsWith',
    'field',
    'validate',
    '("text"[, message])',
    'Must start with the text.',
    'ref String @startsWith("INV-")'
  ),
  t(
    'endsWith',
    'field',
    'validate',
    '("text"[, message])',
    'Must end with the text.',
    'file String @endsWith(".pdf")'
  ),
  t(
    'contains',
    'field',
    'validate',
    '("text"[, message])',
    'Must contain the text.',
    'path String @contains("/")'
  ),
  t('lt', 'field', 'validate', '(n[, message])', 'Less than.', 'ratio Float @lt(1)'),
  t('lte', 'field', 'validate', '(n[, message])', 'At most.', 'pct Int @lte(100)'),
  t('gt', 'field', 'validate', '(n[, message])', 'Greater than.', 'qty Int @gt(0)'),
  t('gte', 'field', 'validate', '(n[, message])', 'At least.', 'price Int @gte(0)'),
  t(
    'minItems',
    'field',
    'validate',
    '(n[, message])',
    'At least n — an array\'s elements, or a relation\'s child ROWS.',
    'tags String[] @minItems(1)'
  ),
  t(
    'maxItems',
    'field',
    'validate',
    '(n[, message])',
    'At most n — an array\'s elements, or a relation\'s child ROWS.',
    'tags String[] @maxItems(10)'
  ),
  t(
    'uniqueItems',
    'field',
    'validate',
    '[(message)]',
    'Array values must not repeat.',
    'tags String[] @uniqueItems'
  ),
  t(
    'type',
    'field',
    'validate',
    '(<TypeName>)',
    'On a Json column: the declared shape it must match, validated on write.',
    'address Json @type(Address)',
    { context: 'type Address {\n  street String\n  city   String\n}', seeAlso: ['type'] }
  )
]

// ─── model attributes ─────────────────────────────────────────────────────────

const MODEL = [
  // shape
  t(
    'index',
    'model',
    'shape',
    '([field [(sort: Asc | Desc)], …][, where: <expr>])',
    "An index over one or more columns. A direction is part of what the index IS, so it earns its place on a COMPOSITE whose columns disagree — SQLite walks a b-tree either way, and a lowercase `desc` is the client's own `orderBy` spelling and means the same thing. The index NAME is derived from the field list alone, so adding a direction does not rename an existing index; the migrator sees the change through the sorts. `where:` emits a partial index, and on a @@softDelete model it is ANDed with the live-rows clause rather than replacing it — that clause is what makes the index reachable on such a model at all, so honoring the declaration by dropping it would silently un-optimize every read. The predicate goes through the query planner, which is why it may not compare against a value the way @@unique(where:) may.",
    '@@index([customerId, createdAt(sort: Desc)])',
    { extraFields: 'customerId Int\n  createdAt DateTime', seeAlso: ['model:unique'] }
  ),
  t(
    'id',
    'model',
    'identity',
    '([field, …])',
    "The row's identity IS the tuple. Sugar over `@id` on each named field, which is a shape every reader already handles, so a composite key works through `findUnique`, a relation, `include` and the migrator with nothing taught to any of them. What it adds over marking the fields is the key's column ORDER: a primary key builds an implicit index and an implicit index is prefix-matched, so `(orgId, userId)` answers `WHERE orgId = ?` and the swap does not — and field DECLARATION order is a different fact, which is why `litestone introspect` read one key and wrote the other. It is also the spelling Prisma, Rails and SQL all use, so an import carries the key instead of inventing a surrogate. Refused beside a field-level `@id` (two answers to one question), declared twice, and over a nullable field, a relation, an array or a virtual column — a primary key is over columns, and SQLite permits a NULL in one on a rowid table where this does not.",
    '@@id([orgId, userId])',
    { extraFields: 'orgId String\n  userId String', omitId: true, seeAlso: ['field:id', 'model:unique'] }
  ),
  t(
    'unique',
    'model',
    'shape',
    '([field, …][, nullsDistinct: true | where: <expr>][, "<message>"])',
    "A composite unique constraint. Parses to `uniqueIndex`, which is why the written word and the node kind differ. `nullsDistinct: true` says the rows leaving a member unset are deliberately unconstrained — SQL's own word for what SQLite already does, since two NULLs never compare equal. `where:` is the other answer to the same question and is a different thing: it constrains only the rows the predicate admits, which is how *at most one OPEN row per parent* is declared on an effective-dated model. The two cannot both be given. A predicate cannot ride a table constraint in any dialect, so that form parses to `partialUnique` and is emitted as a standalone `CREATE UNIQUE INDEX … WHERE` — one word, two mechanisms, which is also why it migrates by one DROP and one CREATE where the plain form rebuilds the table. The predicate is the `@@allow` expression language and may compare against a value, unlike `@@index(where:)`: enforcement happens on INSERT and never goes through the query planner. `now()` and `auth()` are refused by name — SQLite ACCEPTS a clock in an index predicate, and a constraint whose coverage moves under a row that never moved is a duplicate. The soft-delete clause is NOT ANDed in: uniqueness among live rows is written `where: deletedAt == null`, by the author. A trailing string is the refusal's sentence: it replaces the per-field message and the summary's tail of the 409 `UniqueConflictError`, which otherwise says only which columns are taken, and a `where:` form's predicate goes on `err.constraint` for the developer. Two declarations over one column set carrying different messages are refused, because the refusal names columns and not the index (`FJS-D2302`).",
    '@@unique([accountId, number])',
    { kind: 'uniqueIndex', extraFields: 'accountId Int\n  number Int', seeAlso: ['index'] }
  ),
  t(
    'exclude',
    'model',
    'shape',
    '(<scope>, range: [<start>, <end>][, where: <expr>])',
    "No two rows sharing the scope's key may overlap on the range — uniqueness over a range rather than over a value, across every model citing the same `scope`, so a shift and a leave request for one person are checked against each other. The scope's fields must each be a plain scalar column on this model; the range is two different stored fields of one kind that orders — Int, Float, DateTime, or a String with @date, @datetime or @time. Members may differ in kind — a day meets an instant at UTC midnight — but not numbers against times, nor a time of day (`@time`) against either: it shares no point with them. Graded when the outermost write commits, over every member row under each key the unit touched, read past the caller's row policy; an overlap is an `OverlapConflictError` (409). The range is `[start, end)`, a null end is still going, and soft-deleted and template rows occupy nothing. `where:` says which of this model's rows hold their range at all — `where: status != \"cancelled\"` — and refuses what a partial `@@unique` refuses: `auth()`, `now()`, another model, a quoted string. A write naming one of its fields is graded, so a row moved back into it is checked.",
    '@@exclude(person, range: [startsAt, endsAt])',
    { context: 'scope person(employeeId)', extraFields: 'employeeId Int\n  startsAt DateTime\n  endsAt DateTime', seeAlso: ['schema:scope', 'model:unique'] }
  ),
  t(
    'rate',
    'model',
    'shape',
    '([<field>, …], max: <n> | <relation>.<field>[, per: <duration> | days(<relation>.<field>)][, at: <field>][, where: <predicate>])',
    "At most `max` rows of this model share the key — within `per` of now when a window is given, counting rows whose `at` (a `DateTime`, `createdAt` unless said) is inside it; every row of the key when not. The key is a column, so a quota per caller keys a `@createdBy` column: `@@rate([authorId], max: 5, per: 1m)` holds each author to five comments a minute. Graded when the outermost write commits, inside the write, so a `createMany` or a `$transaction` past the limit rolls back whole and two writers cannot both see room for one; `asSystem()` is held to it, as to `@@check`. The refusal is a 409 `RateLimitError` naming the key, with `retryAt` and `retryAfter` saying when the window reopens. A row whose key is null is nobody's count, and a soft-deleted row still counts. One per window, so a key may hold 60 a minute and 10,000 a day. `per: days(account.surveyMinDaysBetween)` reads the window off the written row's to-one relation at the write, an `Int` number of days, and a null there is no cap (`FJS-D1119`). `max: slot.cap` reads the limit the same way, so with `where: status == 'confirmed'` and no `per:` it is a live-row cap per parent: a slot's confirmed places, with a waitlist that does not count (`FJS-D2295`). `where:` is read off the row alone, and an update moving a row into it is graded.",
    '@@rate([authorId], max: 5, per: 1m)',
    { extraFields: 'authorId Int? @createdBy\n  createdAt DateTime @default(now())', seeAlso: ['field:createdBy', 'field:maxItems', 'model:check'] }
  ),
  t(
    'check',
    'model',
    'shape',
    '("<sql>"[, "<message>"])',
    'A row invariant that spans more than one column, emitted as a table CHECK. The table-level half of field `@check`: a field validator sees one field, `@@unique` is about rows in a table rather than values in a row, and `@@allow` is who rather than what is valid — so a two-column rule had nowhere to live but a service hook, which a job, a migration, `asSystem()` and a seed all bypass. Repeatable. The message is the last argument and is what a form shows; without one the expression is on the error for a developer and the person sees a generic sentence, because SQL under a control reaches somebody who did not write it. A violation is a `ValidationError` — 400, with the message on the record rather than on a box, since a rule over several columns names none of them.',
    '@@check("startsAt < endsAt", "an end must come after its start")',
    { extraFields: 'startsAt DateTime\n  endsAt DateTime', seeAlso: ['check'] }
  ),
  t(
    'validate',
    'model',
    'shape',
    '',
    "The row is graded by a path-less `$validate` rule in the app's computed.js, one that reads several fields and names none. The code half of `@@check`: it runs in the Data boundary's validation pass, so every writer is graded, and boot refuses this marker with no path-less rule and a path-less rule on a model without it. A rule about one field is that field's `@validate`.",
    '@@validate',
    { seeAlso: ['model:check', 'field:validate'] }
  ),
  t(
    'arc',
    'model',
    'shape',
    '([field, …][, optional: true])',
    'An exclusive arc — several optional foreign keys, of which exactly one is set. The answer to "this row points at an Order OR a Product" that keeps a real foreign key, a real `onDelete` and a real `include`, where a polymorphic (typeName, id) pair keeps none of the three and the database cannot refuse a dangling one. Emitted as a table CHECK counting the non-null members, so it holds against a migration, a seed, an atomic operator and `asSystem()`, which drops the gate and every row policy and cannot drop a CHECK. `optional: true` relaxes it to at most one, for a row that may point at nothing. Members must exist and be optional; a required member is always the answer and is refused at parse. Costs one column per member and does not scale far — needing many is the signal the target set is open, which no relation can serve.',
    '@@arc([orderId, productId])',
    { extraFields: 'orderId Int?\n  productId Int?', seeAlso: ['model:check', 'relation'] }
  ),
  t(
    'relator',
    'model',
    'shape',
    '([field, …], once | many | many, by: <column>)',
    'Whether a relationship may happen TWICE. A relator is a relationship that is a row — a membership, a placement, a subscription — existentially dependent on the things it relates, so a relatum may be neither optional nor `onDelete: SetNull` and there must be at least two distinct ones. `Cascade` and `Restrict` both pass: they honor the dependence and differ only on who wins. The repeatability argument is REQUIRED and a bare list is a parse error naming the three choices, because `once` and a bare `many` differ by an ABSENCE and a default answers in silence the one question the word exists to ask. `once` emits UNIQUE over the relata; `many, by: <column>` emits UNIQUE over the relata plus that column, which is what makes two of them different; `many` emits no unique at all — a relationship told apart by nothing is something that HAPPENED, and the row usually proves it by copying what it read. Every relatum an emitted unique does not already cover by prefix gets an index, because both ends of a relator are entrances and `@@unique` cannot know that ([`FJS-413`](ISSUES.md#fjs-413) was ten unindexed foreign keys, four of them on cascading join tables, fixed by hand four times). A `@@unique` or an `@@index` beside it over columns it already emits is refused rather than tolerated — one origin, or the two drift. What no rule reaches is the modeling judgment: a credential row with two owners satisfies every refusal here and is not a relationship.',
    '@@relator([workspaceId, userId], once)',
    {
      context:
        'model Workspace { id Int @id\n  members Example[] }\nmodel User { id Int @id\n  members Example[] }',
      extraFields:
        'workspaceId Int\n  workspace Workspace @relation(fields: [workspaceId], references: [id], onDelete: Cascade)\n  userId Int\n  user User @relation(fields: [userId], references: [id], onDelete: Cascade)',
      seeAlso: ['model:unique', 'index', 'arc', 'relation']
    }
  ),
  t(
    'map',
    'model',
    'shape',
    '("table_name")',
    'The table name in SQL, where it differs from the model name.',
    '@@map("legacy_orders")'
  ),
  t(
    'label',
    'model',
    'shape',
    '(<field> | [<field> | <relation>.<field>, …])',
    'Which column a picker SHOWS for a row of this model. A bare field NAME, like @@index and @@transitions take — a quoted argument is the shape that looks like a caption, and is refused with the spelling it meant. The consumer sorts by this column and searches it with `contains`, so a value the database cannot order and match is refused at parse rather than becoming a list of `1, 2, 3` with nothing saying why. A list is JOINED with " · ", a null part dropped, and an entry may be ONE hop through a to-one relation (`group.name`), read from the far model\'s column under the same refusals; two hops and a to-many are refused. One per model.',
    '@@label(name)',
    { kind: 'labelField', extraFields: 'name String', seeAlso: ['label'] }
  ),
  t(
    'external',
    'model',
    'shape',
    '',
    'The table exists outside migrations — Litestone reads it and never creates or alters it. Exempt from the PascalCase-singular rule.',
    '@@external'
  ),
  t(
    'noStrict',
    'model',
    'shape',
    '',
    'Opt out of STRICT tables for this model.',
    '@@noStrict'
  ),
  t(
    'fts',
    'model',
    'shape',
    '([field, …][, tokenize: unicode61|ascii|porter|trigram][, multisearch: false])',
    'Full-text search over the named columns, which is what makes search() legal — calling it without this is a 400 naming the attribute. The tokenizer decides what matches: unicode61 is word-based, trigram is fuzzy character overlap, porter stems English. It also puts the model in the shared _search index that db.$search() ranks across models, titled by the @@label column, so a model declaring this and no @@label is refused at parse. multisearch: false keeps the model out of _search: its own search() still works, it needs no @@label, it stores its words once instead of twice, and $search naming it is a 400.',
    '@@fts([title, body], tokenize: porter)',
    {
      extraFields: 'title String\n  body String\n  @@label(title)',
      values: [
        vals(
          'tokenize',
          ['unicode61', 'ascii', 'porter', 'trigram'],
          '@@fts([title], tokenize: %s)'
        ),
        vals(
          'multisearch',
          ['true', 'false'],
          '@@fts([title], multisearch: %s)'
        )
      ]
    }
  ),
  t(
    'sync',
    'model',
    'operate',
    '(policy, on?)',
    "This model's rows may be written with no server reachable: the client holds the write and replays it when one is. `on:` names the operations a device may hold — `create`, `update`, `delete`, one or a list, every one when absent — so a model whose rows are created another way (an upload) still holds its patches: `@@sync(server, on: update)`. An operation not listed is not held; it goes live and fails offline as a model with no @@sync does, and a model whose `on:` omits `create` mints no key and earns no advice about a create replayed without its bytes. `read` and `append` take no `on:`. The first argument is a COLLISION policy, or `read`, the one member that states the direction instead: the table is HELD on a device and never written there — a roster, a reference table, a published schedule. `read` holds no write, carries no revision and needs no @version, and a create form for the model offers no client-minted key; a device keeps the table and a screen can read it with no network. The four collision policies behave identically on a reachable network; each decides what happens to a write nobody is standing over when it lands. `server` drops the revision the device read, so the replay applies to whatever the row holds by then. `append` says rows are only ever added, which is what makes a collision impossible rather than resolved — a held patch, remove or restore is refused by name. `refuse` carries the revision and the Data boundary refuses the replay if the row moved, which is why it needs an @version column and is refused without one. `field` carries the revision AND the row the write was made against, and compares them a column at a time: two people who edited different columns both win, and only a column they both moved is a conflict — so it needs @version for the same reason `refuse` does. There is no default and silence is not permission: a model that declares nothing is not syncable, and an offline client refuses to queue a write against it by name rather than dropping it, because a model nobody thought about would otherwise lose a row with nothing said. It crosses to the browser as `x-sync`, and its ABSENCE is what a client reads as a refusal.",
    '@@sync(server)',
    {
      seeAlso: ['model:gate', 'version', 'transitions'],
      // `refuse` names a revision and the parser refuses it without one, so the
      // probe model needs the column or the catalog would be declaring a value
      // its own binding test cannot make parse.
      extraFields: 'version Int @version',
      // DERIVED from the parser's own set. The catalog is what an editor
      // completes from and what the reference page prints, so a hand-written
      // list is a second answer to *which policies exist* — and it had already
      // gone stale by two the first time the set grew.
      values: [vals('policy', [...SYNC_POLICIES], '@@sync(%s)')]
    }
  ),
  t(
    'capabilities',
    'model',
    'access',
    '[(all)]',
    'Grade this model by CAPABILITY as well as by @@gate — both, ANDed, the gate as floor. A capability is a REFERENCE to something this schema already declares (an operation, a named move, a @capability column), so there is no list to keep in step and no enum. Bare covers create, update, delete and every named move; `(all)` adds read, which is opt-in because its refusal is the silent one — a write refusal throws and names itself, a missing read capability filters into an empty list with a 200.',
    '@@capabilities(all)',
    {
      seeAlso: ['capability', 'model:gate', 'model:allow', 'transitions'],
      values: [vals('scope', ['all'], '@@capabilities(%s)')]
    }
  ),
  t(
    'extensible',
    'model',
    'shape',
    '(column, declaredBy: Model[, scope: field][, max: { kind: N }])',
    "A column whose KEYS a tenant declares at runtime, and the model whose rows are those declarations — a customer of your app adds a field on a Tuesday, with no deploy. The column stays an ordinary Json blob: declaring says what a form OFFERS, not what may be written. `max:` is the optional half, the one place the language takes a `{}` literal (a pool keyed by the type enum reads as a map, not as a run of dotted keys), and the half that costs — it generates a pool of promoted columns so a declared key can be FILTERED on, and an unused slot is a tax on every write to that table forever, paid by every tenant including the ones who declared nothing. Its keys are members of the declaring model's own type enum, and the pool is laid down in that ratio, because a composite index is read left to right and the mix an app declared is the only statement anyone has about which segments should reach it. The declaring model is found by convention — `model`, `key`, `type`, and `slot` where a pool is asked for — with a refusal naming whichever is missing.",
    '@@extensible(fields, declaredBy: CustomField, max: { text: 8, number: 4 })',
    {
      context:
        'enum FieldKind { text number }\n\nmodel CustomField {\n  id    Int    @id\n  model String\n  key   String\n  type  FieldKind\n  slot  String?\n\n  @@unique([model, key])\n  @@unique([model, slot], nullsDistinct: true)\n}',
      extraFields: 'fields Json @default("{}")',
      seeAlso: ['field:type', 'generated', 'index', 'model:gate']
    }
  ),
  t(
    'softDelete',
    'model',
    'shape',
    '[(cascade)]',
    'Two verbs, and only one of them marks: remove() stamps deletedAt and restore() is the way back, while delete() destroys the row here exactly as it does anywhere else, leaving nothing to restore. A removed row KEEPS its @unique values. `(cascade)` carries the removal to children.',
    '@@softDelete(cascade)',
    {
      // The attribute names a column and the model has to declare it — a
      // `@@softDelete` model with no `deletedAt` is refused at parse, because
      // without the column every read answers an empty list with no error.
      extraFields: 'deletedAt DateTime?',
      seeAlso: ['field:unique', 'hardDelete', 'keep'],
      values: [vals('mode', ['cascade'], '@@softDelete(%s)')]
    }
  ),
  t(
    'hasTemplates',
    'model',
    'shape',
    '[(<field>)]',
    'Some rows are templates rather than records, flagged on a boolean column. Reads exclude them unless withTemplates is asked for; onlyTemplates on a model without this is refused by name.',
    '@@hasTemplates'
  ),
  t(
    'expires',
    'model',
    'shape',
    '(<field>)',
    "This row is dead from a moment on, and every read and write filters to the rows not yet expired — `asOf` says at what moment, defaulting to the client's own clock, so expiry moves when the clock does and `advance()` in a test stages it. IMPOSED because nothing points at an expired row: a hold, a session, a reset token, where the read that forgot the filter would hand out a dead credential. `withExpired` drops the filter, `onlyExpired` inverts it — a sweep is `deleteMany({ onlyExpired: true })` — and `onlyExpired` on a model declaring no window is refused by name. A hard delete APPLIES it, where soft delete bypasses its own, so a delete keyed on a person means the unexpired rows and a purge says `withExpired`. The column is a `DateTime` or a `String @date`. Nothing here schedules anything — Caravan owns the clock. A row that is HISTORY rather than dead is `@@effective`.",
    '@@expires(expiresAt)',
    {
      extraFields: 'expiresAt DateTime',
      seeAlso: ['effective', 'softDelete', 'hasTemplates']
    }
  ),
  t(
    'effective',
    'model',
    'shape',
    '(from: <field>, to: <field>)',
    'This row is in force inside a window and HISTORY outside it — the price a subscriber is still paying, the terms a payslip was computed under — so the window is ASKED: a read stating `asOf` gets the rows in force at that moment, and a read stating nothing gets every row, which is what a pointer to an old price and a list of past terms both need. `from:` is required and `to:` is optional, a null `to` being *still in force*; the interval is half-open. Both edges are the same KIND — a `DateTime` window is read at an instant and a `String @date` window at a plain date — and a pair that disagrees is refused at parse. Because nothing is filtered without a stated moment, a window over days never spends a zone. `@@effective(to: …)` with no `from:` is refused and names `@@expires`, which is the IMPOSED sibling for a row that is dead after a moment. It implies nothing else: *at most one open row* is still `@@unique([...], where: to == null)` and ordering the pair is still `@@check`.',
    '@@effective(from: effectiveFrom, to: effectiveTo)',
    {
      extraFields: 'effectiveFrom DateTime\n  effectiveTo   DateTime?',
      seeAlso: ['expires', 'model:unique', 'model:check']
    }
  ),
  t(
    'retention',
    'model',
    'shape',
    '(<duration>[, from: <field>][, into: <Model>, by: [<key>, …, day(<clock>)], sum|count|min|max: [<field>, …]])',
    "This model's rows are deleted once they are older than the window, by the same sweep as a database's `retention` — at startup and on `$retain()` — and its own window is read before the database's. The model keeps its file, its relations and their cascade, so ninety days beneath tables kept for ever needs no database of its own. `from:` names the clock, a `DateTime` column of this model, and defaults to `createdAt`; a model whose clock is missing or not a `DateTime` is refused at parse. The clock column earns the index the sweep reads. SQLite only: a jsonl database compacts as one file and takes its window on the database block. `into:` FOLDS instead of only deleting: each batch of doomed rows is summed into the rollup model in the same transaction as its DELETE, so a reader adding both tables sees the same number before and after. `by:` is the rollup's key — fields both models hold — plus one `day(<clock>)`, which lands in the rollup's `day` (`String @date`, UTC) and makes the cutoff the start of a day so a day folds whole. `sum`/`min`/`max` read a field of this model into the rollup field of the same name, `count` names the rollup field that takes the row count, and the rollup needs a `@@unique` over the key. A day then lives in one table or the other: a create for a key and day the rollup already holds is refused with `FoldedSpanError` (409, `asSystem()` included), and a sweep reaching a sealed rollup row (`@immutable(after:)`) reports an error and keeps the rows.",
    '@@retention(90d, from: capturedAt)',
    {
      extraFields: 'capturedAt DateTime',
      seeAlso: ['expires', 'softDelete']
    }
  ),
  t(
    'commitment',
    'model',
    'shape',
    '([<relation>.]<transition>, on: <field> [+|- <n><unit> | <field>] [, while: <expr>])',
    "A transition the SYSTEM owes this row at a time — the order abandoned fourteen days after it was placed, the subscription lapsed when the grace on an unpaid invoice runs out. The first argument names a transition on this model's `@@transitions`, or on the model a TO-ONE relation reaches (`subscription.lapse` on an invoice) — a to-many relation is refused, since it names no one row to move, and a null relation owes nothing. The target's from-state is the guard and the optimistic lock is the once-ness: a row that has already moved owes nothing. `on:` is a time column of this row — a `DateTime` or a `String @date` — optionally moved by a duration literal or by a required `Int @unit(<duration>) @immutable` column of the SAME row, which is how terms agreed when the row was written travel with it; never a hop. `mo`/`yr` are refused on an instant (a month needs a zone the expression does not have) and the sub-day units on a day. `while:` narrows over this row's own columns, and `auth()`, `now()` and a relation are each refused by name. `due({ by })` answers which rows are owed by an instant — the client's clock unless stated — and when each fell due; a day kind reads `by` in `timeZone`, UTC unless stated. The clock passing makes a WRITE here, where `@@expires` and `@@effective` change only what a read counts, and nothing in the schema names a job: the sweep that fires it is the API realm's, and Caravan owns the clock. Reaches the client as `x-commitments`, keyed by transition.",
    '@@commitment(abandon, on: createdAt + 14d)',
    {
      context: 'enum OrderStatus { pending paid cancelled }',
      extraFields:
        'status    OrderStatus @default(pending)\n  createdAt DateTime    @default(now())\n  @@transitions(status, abandon: pending -> cancelled @system)',
      seeAlso: ['transitions', 'expires', 'unit', 'immutable']
    }
  ),

  // access
  t(
    'gate',
    'model',
    'access',
    '("<read>.<create>.<update>.<delete>" | "<n>")',
    'The standing a caller needs, per operation, on the 0–9 ladder — read first, then create, update, delete. A missing position cascades from the left, so "4" is 4 for all four. Levels must hold read ≤ update ≤ delete and create ≤ delete (8 and 9 are sentinels and may appear anywhere), because a model easier to delete than to read is a mistake every time. Create is free relative to read, so a drop box — many may write, few may read — is "6.4.9.9", and a caller below the read level is refused by name rather than filtered to an empty list. A gate REFUSES — it throws naming the model and the level, where a policy filters. A schema declaring any gate auto-installs GatePlugin, since a declared-but-unenforced gate is fail-open. It is per MODEL, so a gate on the table getLevel reads from lets any signed-in caller rewrite anyone else\'s standing.',
    '@@gate(2.4.4.5)',
    { seeAlso: ['model:allow', 'deny'] }
  ),
  t(
    'export',
    'model',
    'access',
    '(ndjson | csv [, since: <column>])',
    'This dataset may leave in bulk. It adds NO way in: an export is a paginated scoped read, so the rows that leave are exactly the ones the named principal could read one at a time — the @@gate refuses below its level, the row policies narrow the file rather than failing it, a field policy or @guarded column is simply absent, and under tenancy the extract is one tenant\'s because the client is. A @@gate is REQUIRED beside it, even where the schema guards nothing else: a bulk read of every row is a different proposition from one row at a time, and @@gate(0) is how a schema says this dataset is public on purpose. `since:` names a sortable declared column and is what makes an incremental run expressible — the column decides what a resumed run CATCHES, so a createdAt cursor sees new rows and not edits to old ones. Protected columns (@encrypted, @secret, @guarded) are omitted from an extract even for a caller who may read them, because a screen and a file that leaves the machine are the same principal at a different blast radius; keeping them is explicit and is recorded in the manifest. Legal on a view too.',
    '@@export(ndjson, since: updatedAt)',
    {
      extraFields: 'updatedAt DateTime @updatedAt\n  @@gate(4)',
      seeAlso: ['model:gate', 'model:allow', 'view']
    }
  ),
  t(
    'allow',
    'model',
    'access',
    "(read|create|update|postUpdate|delete|write|all, <expression>[, message])",
    "A row policy: compiled into the WHERE. Allows OR together within one operation, so a wrong policy is an empty screen with a 200 rather than an error. Membership spells as `auth().id in memberIds`, the list always the right operand. `update` grades the row as it IS, before the write, so a PATCH moving a foreign key into somebody else's parent passes a rule reading that parent; `post-update` grades the row as it WOULD BE and rolls the write back when refused. `all` includes it and `write` (create, update, delete) does not.",
    "@@allow(read, ownerId == auth().id)",
    { extraFields: 'ownerId Int', seeAlso: ['deny', 'model:gate', 'model:scope'] }
  ),
  t(
    'deny',
    'model',
    'access',
    "(read|…, <expression>[, message])",
    'The other half, and it is not sugar for a negated allow: a deny cannot be widened by another rule. Row tenancy desugars into @@deny for exactly that reason.',
    "@@deny(read, archived == true)",
    { extraFields: 'archived Boolean @default(false)', seeAlso: ['model:allow', 'tenant'] }
  ),
  t(
    'require',
    'model',
    'access',
    "(create|postUpdate|update|delete, <expression>[, message])",
    "A rule about the DATA, in the policy language and graded for every writer: `asSystem()` drops a @@deny and keeps this, so a job, a webhook and a migration are refused as a member is. The expression must be TRUE — an unknown (an absent claim, a null) refuses — and it may read one hop across a to-one, which is the reach @@check lacks (SQLite refuses a subquery in a CHECK). `create` and `postUpdate` grade the row as it lands, in JS. `update` and `delete` grade the row as STORED, through the WHERE the write already carries, so `@@require(update, status != 'archived')` freezes an archived row for every writer: a single write that reaches no row answers null and a bulk write narrows to the rows it admits, as an update policy does. No `read`. Write the allowed case and not the forbidden one: `direction == 'inbound' || conversation.optedOutAt == null` is a consent to contact.",
    "@@require(create, direction == 'inbound' || conversation.optedOutAt == null, 'They texted STOP.')",
    {
      context:
        'model Conversation {\n  id         Int       @id @default(autoincrement())\n  optedOutAt DateTime?\n}',
      extraFields:
        'direction      String\n  conversationId Int\n  conversation   Conversation @relation(fields: [conversationId], references: [id])',
      seeAlso: ['deny', 'model:check', 'exclude']
    }
  ),
  t(
    'scope',
    'model',
    'access',
    '(<name>, <expression>)',
    'A named filter declared once and reused — db.$scopedBy(name) applies it.',
    '@@scope(active, archived == false)',
    { extraFields: 'archived Boolean @default(false)' }
  ),
  t(
    'tenant',
    'model',
    'access',
    '(<column> | none | via: parent | admit: expression)',
    'How this model belongs to a tenant under `tenancy { strategy row }`. `none` says it spans tenants on purpose; `via: parent` says it carries no column of its own and inherits through its relation; `admit: expression` keeps it scoped and exempts the rows the expression names from the read/update/delete deny, for a row the tenant and one non-member both reach (an order the shop and the buyer read). A model with no column and no rule is reported by name at parse.',
    '@@tenant(none)',
    {
      context: 'tenancy {\n  strategy row\n  column   workspaceId\n}',
      seeAlso: ['tenancy', 'deny'],
      values: [vals('mode', ['none'], '@@tenant(%s)')]
    }
  ),
  t(
    'transitions',
    'model',
    'access',
    '(<field>, [lastMover: <column>,] [<name>:] <from>|[<from>,…] -> <to> [@gate(N)] [@allow(<predicate>)] [@system] [@seals] [@stamps(col, …, by: col)] [while: <expr> | unless: <expr>], …) | (<field>, declaredBy: Model, scope: <column>)',
    "A state machine on a CLOSED column — an enum, or a Boolean, which is the two-state machine every schema has (isPrimary, isPublished, isSuspended) and whose two directions are routinely different authorities. Enforced at the Data boundary. `declaredBy:` is the machine a tenant edits: the field is a state's key, the moves are rows of the declaring model — `fromId?` (null is an entry, where a row may start), `toId`, an optional `gate Int?`, and the `scope:` column's twin — each move is checked inside the UPDATE's own WHERE, a create names one of its scope's entries or takes the only one, and a move is named for its target. A boolean move states its own name, because `-> true` says which value is written and not what a person did. @gate(N) on a move is a floor on top of the model update level, and @gate(8) marks a move the ENGINE makes: getLevel is clamped to 7, so no caller passes and asSystem() bypasses. Reaches the client as x-transitions keyed by field — on the model, never on the enum $def, because only a model can carry a per-transition gate. @seals on a move is the moment the row becomes a DOCUMENT: after it the row's @sealed children may not be created, changed or removed. A seal is an event rather than a state, so the sealed set is computed — everything reachable from the move's target — and nothing restates it. `while: <expr>` refuses the move while the predicate fails, and `unless: <expr>` while it holds; it is the move's last clause and is graded only when a write makes that move (FJS-D1286).",
    '@@transitions(status,\n    pay:    draft        -> paid,\n    ship:   paid         -> shipped,\n    cancel: [draft, paid] -> cancelled @gate(5))',
    {
      context: 'enum OrderStatus { draft paid shipped cancelled }',
      extraFields: 'status OrderStatus @default(draft)',
      seeAlso: ['model:gate']
    }
  ),

  // operate
  t(
    'auth',
    'model',
    'operate',
    '',
    'This model is the principal auth() reads. One per schema; @scoped resolves against it.',
    '@@auth',
    { seeAlso: ['scoped', 'person'] }
  ),
  t(
    'person',
    'model',
    'operate',
    '[(child)]',
    "Every row is a person — where forgetting and export start. An @@auth model is one without saying so. On a person model a column named like personal data (email, phone, dob) with no @personal is a warning. `(child)` says every row is a child in the legal sense; it states a status, never an age.",
    '@@person',
    {
      seeAlso: ['personal', 'auth'],
      values: [vals('kind', ['child'], '@@person(%s)')]
    }
  ),
  t(
    'trail',
    'model',
    'operate',
    '(<database>[, reads: true][, writes: false])',
    'Record writes to this model in a trail database. Protected fields (@encrypted/@guarded/@secret/@hashed) and @redacted ones log as [redacted], @personal ones as [personal] and @opaque ones as [opaque:<digest>], in field entries and in before/after images alike. This records a WRITE — db.$audit() is the verb for an EVENT nothing wrote.',
    '@@trail(audit)',
    {
      context: 'database audit {\n  path   "./audit.db"\n  model  AuditTrail\n}\nmodel AuditTrail { id Int @id @default(autoincrement()); operation String; model String; createdAt DateTime @default(now()); @@db(audit); @@gate(8) }',
      seeAlso: ['trail', 'database', 'anonymous']
    }
  ),
  t(
    'mirror',
    'model',
    'operate',
    '(key: <field>)',
    "The rows are a Provider's: a third party is the system of record, and the named column holds its id for each row. Every stored column but the @id and a @local one is derived @system, so a caller's write to the Provider's data is refused by name rather than overwritten by the next sync. The key is one required String or Int, derived @immutable, and @unique unless a @@unique already names it (a key unique per account). missingSince DateTime? @system is derived for the sync to stamp a row the Provider stopped answering, which it never deletes. A relation keyed by the Provider's ids emits no foreign key, since the Provider sends a child before its parent; a dangling one reads as no row, and onDelete there is refused. No gate is derived: the key's own refusal already stops a caller's create. A connector's claim, bound in app wiring, forwards a default service's writes to the Provider and applies the row it answers.",
    '@@mirror(key: externalId)',
    {
      extraFields: 'externalId String',
      seeAlso: ['field:local', 'model:external', 'field:system']
    }
  ),
  t(
    'anonymous',
    'model',
    'operate',
    '',
    'No row of this model may be attributed. Refused on the model: @@trail, @trail, @createdBy/@updatedBy/auth(), and @updatedAt/now() (a millisecond is a join key; store a String @date), and a ulid() or autoincrement() id or a lone Int @id (write order; use uuid()). Refused at runtime: a logged write in the same transaction as one of these rows, because the trail\'s clock in order lines the two up. It closes the join by refusing the other end, and does not hide insertion order: raw SQL still reads the rowids, and a log written in a separate transaction still correlates.',
    '@@anonymous',
    {
      extraFields: 'id String @id @default(uuid())\n  rating Int\n  answeredOn String @date',
      seeAlso: ['model:trail', 'model:createdBy', 'date']
    }
  ),
  t(
    'db',
    'model',
    'operate',
    '(<database>)',
    "Which declared database this model lives in. An import's `into` beats it.",
    '@@db(logs)',
    {
      context: 'database logs {\n  path   "./logs.db"\n  driver sqlite\n}',
      seeAlso: ['database', 'import']
    }
  ),
  t(
    'trait',
    'model',
    'operate',
    '(<TraitName>)',
    "Splice a trait's fields and attributes in here. Collisions and cycles are caught at splice time.",
    '@@trait(Timestamps)',
    {
      context: 'trait Timestamps {\n  createdAt DateTime @default(now())\n}',
      seeAlso: ['trait']
    }
  ),
  t(
    'createdBy',
    'model',
    'operate',
    '[(<base>)]',
    'The model-level form: declare the created-by column for this model without naming it on a field.',
    '@@createdBy',
    { context: 'model User { id Int @id  @@auth }', seeAlso: ['createdBy', 'auth'] }
  ),
  t(
    'updatedBy',
    'model',
    'operate',
    '[(<base>)]',
    'The model-level form of @updatedBy.',
    '@@updatedBy',
    { context: 'model User { id Int @id  @@auth }', seeAlso: ['updatedBy', 'auth'] }
  )
]

// ─── transition ─────────────────────────────────────────────────────────────────────
//
// The three words a `@@transitions` move takes after its target. They are typed
// with one `@` like a field attribute, and two of them share a spelling with
// another row while meaning something else -- `@system` with the column's,
// `@gate` with the model's `@@gate` -- so the prefix alone cannot pick the row,
// and `explain` answers a `@` word with every `@` row of that name. `example` is
// the whole `@@transitions` line, because a transition word is legal nowhere else.

const TRANSITION_CONTEXT = 'enum DocState {\n  draft\n  issued\n  void\n}'
const TRANSITION_FIELDS  = 'state DocState @default(draft)'

const TRANSITION = [
  t(
    'gate',
    'transition',
    'access',
    '(<0-9>)',
    "The model's @@gate at move grain: the level a caller needs to MAKE this move, a floor on top of the model's update level. @gate(8) marks a move the ENGINE makes: getLevel is clamped to 7, so no caller reaches it and asSystem() bypasses. With @system it must stay below 8, because 8 says no caller and @system says the application makes the move through one. Not the model's @@gate, which grades the four operations on every row.",
    '@@transitions(state, void: [draft, issued] -> void @gate(5))',
    { context: TRANSITION_CONTEXT, extraFields: TRANSITION_FIELDS, seeAlso: ['transitions', 'transition:system'] }
  ),
  t(
    'allow',
    'transition',
    'access',
    '(<predicate>)',
    "The model's @@allow at move grain: a row predicate the caller must satisfy to MAKE this move, graded on the row as it stands BEFORE the move, beside the move's @gate. It is the policy language, so it reads paths and one .some — finalize: open -> final @allow(org.members.some(userId == auth().id && role == 'finance')) limits a move to a role held in the row's organization without limiting any other write. Holds only on TRUE: an absent auth() is UNKNOWN and refuses. A refused move throws TransitionGateError with allow: true, as a refused @gate does, and asSystem() lifts it as it lifts the gate. transitions(row) grades it on the stored row, so a screen reading with $can hides the button. Not @@allow(update, …), which is a WHERE over every write and cannot tell a move from an edit (FJS-D1025).",
    '@@transitions(state, issue: draft -> issued @allow(ownerId == auth().id))',
    { context: TRANSITION_CONTEXT, extraFields: 'state DocState @default(draft)\n  ownerId String?', seeAlso: ['transitions', 'transition:gate', 'model:allow'] }
  ),
  t(
    'system',
    'transition',
    'access',
    '',
    "The column's @system at move grain: the move is the APPLICATION's write, where the column is a value the application writes. A caller may ask for it and never make one, and the app states { system: true } on the call. The move still runs on the caller's own client, so the gate, the row policies and the audit actor all survive, which is the whole difference from asSystem(). Takes no argument. Combine with @gate(N) below 8 to say who may ask.",
    '@@transitions(state, issue: draft -> issued @system @gate(5))',
    { context: TRANSITION_CONTEXT, extraFields: TRANSITION_FIELDS, seeAlso: ['transitions', 'transition:gate', 'guarded'] }
  ),
  t(
    'seals',
    'transition',
    'protect',
    '',
    "The move is the moment this row becomes a DOCUMENT. After it the row's @sealed children may not be created, changed or removed, and its @immutable columns freeze (SealedDocumentError), as do the columns a @seals move itself @stamps, so the instant it became a document cannot be back-dated. A seal is an event rather than a state, so it is declared on the move and not as a predicate over the state column, and the sealed set is computed from the move's target. Takes no argument: WHICH children seal is @sealed on the relation field.",
    '@@transitions(state, issue: draft -> issued @seals)',
    {
      context: TRANSITION_CONTEXT,
      extraFields: 'state DocState @default(draft)\n  total Int @immutable',
      seeAlso: ['transitions', 'sealed', 'immutable']
    }
  ),
  t(
    'stamps',
    'transition',
    'stamp',
    '(<column>, …, [by: <column>])',
    "The move records WHEN it was made: the named DateTime columns get the clock in the move's own UPDATE, the way @updatedAt does, whether the move was made by transition(id, name) or by an update that lands it. The column is the engine's, so a payload naming it is refused by name; a direct transition() cannot leave it null, and a @@check requiring it holds in the same statement. Move-keyed, so two moves into one state can stamp different columns. `by: <column>` records WHO: the acting principal's id (ctx.auth.id, as @updatedBy reads it) goes in the same UPDATE, so a row policy can compare the first approver to the second without a hook writing either. The by column must be @system or @guarded; with no principal (a bare asSystem(), a service principal) it is left as it was, and `$setAuth(u).asSystem()` still names u.",
    '@@transitions(state, issue: draft -> issued @stamps(issuedAt, by: issuedById))',
    {
      context: TRANSITION_CONTEXT,
      extraFields: 'state DocState @default(draft)\n  issuedAt DateTime?\n  issuedById String? @system',
      seeAlso: ['transitions', 'field:updatedAt']
    }
  )
]

// ─── column types ─────────────────────────────────────────────────────────────
//
// The word is the bare type. `String[]` and `String?` are how a column is
// written rather than words of their own, so `scalarNamed` drops the suffix and
// each row says whether its type has a list form (FJS-4653).

const LIST    = '[] list · ? optional'
const NO_LIST = 'No list form on a model: use Json, or a String[] of the values.'

const SCALAR = [
  t(
    'String',
    'scalar',
    'shape',
    LIST,
    "Text. String[] is a list of strings in one column, stored as a JSON array under a CHECK that it is one: NOT NULL DEFAULT '[]', so an absent list reads back as [] and a write of null is refused. String[]? is nullable with no default, which keeps \"no list\" apart from \"an empty list\". A non-text element is refused on write, and a filter reaches inside with has, hasEvery, hasSome and isEmpty.",
    'tags String[]',
    { seeAlso: ['minItems', 'maxItems', 'uniqueItems', 'length'] }
  ),
  t(
    'Int',
    'scalar',
    'shape',
    LIST,
    'A whole number. A fraction is refused, and so is a magnitude past 9,007,199,254,740,991, which a JS number cannot carry: @big is the column for those. Int[] is a list of whole numbers, with the storage, default and null rules of String[].',
    'quantity Int @default(1)',
    { seeAlso: ['big', 'money', 'scale', 'String'] }
  ),
  t(
    'Float',
    'scalar',
    'shape',
    '? optional',
    `A number that may carry a fraction, held as a double. Money is an Int with @money, since a double cannot hold most decimal amounts exactly. ${NO_LIST}`,
    'rating Float?',
    { seeAlso: ['money', 'scale', 'unit'] }
  ),
  t(
    'Boolean',
    'scalar',
    'shape',
    '? optional',
    `True or false, stored as 1 or 0 and read back as a boolean. ${NO_LIST}`,
    'active Boolean @default(true)',
    { seeAlso: ['default'] }
  ),
  t(
    'DateTime',
    'scalar',
    'shape',
    '? optional',
    `A moment, stored and read back as ISO 8601 text; a write may pass a Date. A calendar date or a wall clock with no moment behind it is a String carrying @date or @time. ${NO_LIST}`,
    'publishedAt DateTime?',
    { seeAlso: ['field:date', 'field:time', 'zoned', 'field:updatedAt'] }
  ),
  t(
    'Json',
    'scalar',
    'shape',
    '? optional',
    'Any JSON value, parsed on read. @type(Name) holds it to a declared shape, and @type(Name[]) to a list of them. No list form on a model: a Json column already holds an array.',
    'settings Json?',
    { seeAlso: ['field:type', 'schema:type'] }
  ),
  t(
    'Bytes',
    'scalar',
    'shape',
    '? optional',
    'Raw bytes held in the row itself, written and read as a Uint8Array. An upload is a File, which keeps the bytes in object storage and a reference in the row. No list form, and not legal inside a type, which is stored as JSON.',
    'thumbnail Bytes?',
    { seeAlso: ['File'] }
  ),
  t(
    'File',
    'scalar',
    'shape',
    LIST,
    'An uploaded file: the bytes go to object storage through the FileStorage plugin and the column holds a reference to them. File[] is a list of references in one column. Not legal inside a type, which is stored as JSON.',
    'photo File?',
    { seeAlso: ['accept', 'keepVersions', 'digest', 'Bytes'] }
  )
]

// ─── the table ────────────────────────────────────────────────────────────────

export const CATALOG = [...TOP, ...SCALAR, ...FIELD, ...MODEL, ...TRANSITION]

export const TOP_LEVEL       = TOP
export const FIELD_ATTRS     = FIELD
export const MODEL_ATTRS     = MODEL
export const TRANSITION_WORDS = TRANSITION
export const SCALAR_WORDS     = SCALAR

/** Every position a word is legal in, computed from POSITION_RULES. */
export function positionsOf(row) {
  if (row.level === 'schema') return ['schema']
  if (row.level === 'transition') return ['transition']
  if (row.level === 'scalar') return ['scalar']
  const all = row.level === 'field' ? FIELD_POSITIONS : MODEL_POSITIONS
  return all.filter(pos => {
    const rule = POSITION_RULES[pos]
    if (!rule) return true                                  // the home position
    if (rule.only) return rule.only.includes(row.word)
    return !rule.excludes.includes(row.word)
  })
}

const ORDINARY_POSITIONS = {
  field:  ['field', 'typeField', 'traitField'],
  model:  ['model', 'traitBlock'],
  schema: ['schema'],
  transition: ['transition'],
  scalar: ['scalar'],
}

/**
 * Whether a row is legal in exactly the positions its level ordinarily is.
 * Compared as a set: a count cannot tell a word that is legal on a view column
 * and not on a type's field from one legal on a type's field and not a view's.
 */
export function hasOrdinaryPositions(row) {
  const all = positionsOf(row)
  const usual = ORDINARY_POSITIONS[row.level]
  return all.length === usual.length && usual.every(p => all.includes(p))
}

/** The word as it is typed, prefix included: `model`, `@guarded`, `@@gate`. */
export function typed(row) {
  return row.level === 'schema' || row.level === 'scalar' ? row.word : row.level === 'model' ? `@@${row.word}` : `@${row.word}`
}

/**
 * One row, by the word as typed. `level` disambiguates the nine words that exist
 * at two levels with different meanings — @unique is a column constraint and
 * @@unique is a composite one, and answering the wrong one is worse than none.
 */
export function lookup(word, level) {
  const w = String(word).replace(/^@@?/, '')
  const lvl = level ?? (String(word).startsWith('@@') ? 'model' : String(word).startsWith('@') ? 'field' : undefined)
  return CATALOG.find(r => r.word === w && (lvl ? r.level === lvl : true)) ?? null
}

/** The column type a person wrote, list and optional suffix included: `String[]?` is the String row. */
export function scalarNamed(text) {
  const word = String(text).replace(/(\[\])?\??$/, '')
  return SCALAR.find(r => r.word === word) ?? null
}

/**
 * The row a `seeAlso` entry points at, from the row that carries it. A bare word
 * matching more than one OTHER row is refused: it used to take the first, and
 * eight words exist at two levels, so a pointer landed on the wrong one with
 * nothing saying so. `<level>:<word>` says which; the row itself is never its own
 * target, which is how `@unique` reaches `@@unique` by the bare word.
 */
export function seeAlsoRow(row, ref) {
  const [level, word] = ref.includes(':') ? ref.split(':') : [null, ref]
  const hits = CATALOG.filter(r => r.word === word && r !== row && (!level || r.level === level))
  if (hits.length > 1)
    throw new Error(`${typed(row)} lists see-also \`${ref}\`, which is ${hits.map(r => `\`${r.level}:${word}\``).join(' and ')} — name the level`)
  return hits[0] ?? null
}

/** The word a `seeAlso` entry shows a reader — `@@unique`, not the `model:unique` that finds it. */
export function seeAlsoWord(ref) {
  return ref.includes(':') ? ref.split(':')[1] : ref
}

/** Rows of one level, grouped in GROUPS order — what a panel renders. */
export function grouped(level) {
  const rows = CATALOG.filter(r => r.level === level)
  const out  = []
  for (const key of Object.keys(GROUPS)) {
    const members = rows.filter(r => r.group === key)
    if (members.length) out.push({ group: key, title: GROUPS[key], rows: members })
  }
  return out
}

// ─── probe ────────────────────────────────────────────────────────────────────
//
// `example` is one line as typed, which is not a schema. This assembles the
// smallest one that holds it: the row's `context` (a target model, an enum, a
// tenancy block), then a model carrying `extraFields` and the example itself.
//
// It is here rather than in the test because two readers need the same text.
// `test/catalog.test.ts` parses it — that is what makes an example a checked
// claim rather than a paragraph someone copies — and the reference page PRINTS
// it. A renderer with its own assembler would publish a snippet the suite has
// never seen.

/**
 * The model an example is dropped into. Named for the reader rather than the
 * harness: a `context` row references it back (a `@from` target needs a
 * relation to something), so the name is on the page.
 */
export const PROBE = 'Example'

/** The smallest schema a row's `example` parses inside. */
export function probeFor(row) {
  const ctx = row.context ? row.context + '\n\n' : ''
  if (row.level === 'schema') return ctx + row.example

  const extra = row.extraFields ? `  ${row.extraFields}\n` : ''
  // A row whose example or extra fields carry the primary key must not get a second one.
  const pk = /@id\b/.test(row.example + (row.extraFields ?? '')) ? '' : '  id Int @id\n'
  return `${ctx}model ${PROBE} {\n${pk}${extra}  ${row.example}\n}`
}

// ─── where to read more ───────────────────────────────────────────────────────
//
// A blurb is one paragraph and several of these words are a page. Without a
// pointer the routing stops here: every reader — the panel, `explain`, the
// editor's hover, the reference page — dead-ends at the sentence, and `seeAlso`
// only ever leads to another word.
//
// One block rather than a `doc:` key on eighty-five rows, for the same reason
// POSITION_RULES is one block: a mapping scattered across the things it maps is
// one nobody can read whole, and this one is read whole every time a docs file
// is renamed. Keyed `<level>:<word>` — the word as TYPED, not the node kind, so
// `@@unique` is `model:unique` and not `model:uniqueIndex`; nine words exist at
// two levels, which is what the prefix is for.
//
// `test/catalog.test.ts` asserts every value names a file that is there, and
// that every word either has one or is named below as having none.

const D = 'docs/'

export const DOCS = {
  // declarations
  'schema:import': 'schema.md',
  'schema:database': 'multi-database.md',
  'schema:tenancy': 'multi-tenancy.md',
  'schema:claim': 'access-control.md',
  'schema:model': 'schema.md',
  'schema:view': 'schema.md',
  'schema:enum': 'schema.md',
  'schema:function': 'schema.md',
  'schema:trait': 'traits.md',
  'schema:extend': 'traits.md',
  'schema:type': 'json-types.md',

  // column types
  'scalar:String': 'schema.md',
  'scalar:Int': 'schema.md',
  'scalar:Float': 'schema.md',
  'scalar:Boolean': 'schema.md',
  'scalar:DateTime': 'schema.md',
  'scalar:Json': 'json-types.md',
  'scalar:Bytes': 'schema.md',
  'scalar:File': 'file-storage.md',

  // identity
  'field:id': 'schema.md',
  'model:id': 'schema.md',
  'field:unique': 'schema.md',
  'field:map': 'schema.md',
  'field:default': 'schema.md',
  'field:sequence': 'sequences.md',
  'field:rank': 'rank.md',

  // relate
  'field:relation': 'relations.md',
  'field:from': 'relations.md',
  'field:stale': 'relations.md',
  'field:edge': 'edge-fields.md',
  'field:scoped': 'edge-fields.md',

  // derive — the four that get confused go to the page that compares them
  'field:computed': 'modeling.md',
  'field:transient': 'modeling.md',
  'field:derived': 'modeling.md',
  'field:system': 'modeling.md',
  'field:local': 'modeling.md',
  'model:mirror': 'modeling.md',
  'field:immutable': 'modeling.md',
  'field:monotonic': 'modeling.md',
  'field:history': 'modeling.md',
  'field:sealed': 'modeling.md',
  'field:generated': 'schema.md',
  'field:hardDelete': 'soft-delete.md',
  'field:keep': 'soft-delete.md',

  // protect
  'field:omit': 'schema.md',
  'field:guarded': 'encryption.md',
  'field:encrypted': 'encryption.md',
  'field:hashed': 'encryption.md',
  'field:personal': 'trail.md',
  'field:opaque': 'encryption.md',
  'field:redacted': 'trail.md',
  'field:secret': 'encryption.md',

  // stamp
  'field:updatedAt': 'schema.md',
  'field:updatedBy': 'schema.md',
  'field:createdBy': 'schema.md',
  'field:version': 'schema.md',
  'field:big': 'exact-numbers.md',
  'field:collate': 'sorting.md',
  'field:scale': 'exact-numbers.md',
  'field:money': 'exact-numbers.md',
  'field:unit': 'exact-numbers.md',
  'field:point': 'geo.md',
  'field:vector': 'vectors.md',
  'field:keepVersions': 'file-storage.md',
  'field:trail': 'trail.md',

  // transform
  'field:trim': 'schema.md',
  'field:lower': 'schema.md',
  'field:upper': 'schema.md',
  'field:slug': 'schema.md',

  // validate
  'field:label': 'jsonschema.md',
  'field:deprecated': 'jsonschema.md',
  'field:required': 'schema.md',
  'field:email': 'schema.md',
  'field:url': 'schema.md',
  'field:phone': 'schema.md',
  'field:syntax': 'schema.md',
  'field:accept': 'file-storage.md',
  'field:digest': 'file-storage.md',
  'field:date': 'schema.md',
  'field:datetime': 'schema.md',
  'field:time': 'schema.md',
  'field:zone': 'schema.md',
  'field:zoned': 'schema.md',
  'field:cron': 'schema.md',
  'field:regex': 'schema.md',
  'field:length': 'schema.md',
  'field:check': 'schema.md',
  'model:arc': 'schema.md',
  'model:relator': 'relations.md',
  'model:check': 'schema.md',
  'field:validate': 'schema.md',
  'model:validate': 'schema.md',
  'model:exclude': 'concurrency.md',
  'model:rate': 'concurrency.md',
  'schema:scope': 'concurrency.md',
  'field:startsWith': 'schema.md',
  'field:endsWith': 'schema.md',
  'field:contains': 'schema.md',
  'field:lt': 'schema.md',
  'field:lte': 'schema.md',
  'field:gt': 'schema.md',
  'field:gte': 'schema.md',
  'field:minItems': 'schema.md',
  'field:maxItems': 'schema.md',
  'field:uniqueItems': 'schema.md',
  'field:type': 'json-types.md',
  'model:extensible': 'extensible-columns.md',

  // access
  'field:allow': 'access-control.md',

  // model attributes
  'model:index': 'performance.md',
  'model:unique': 'performance.md',
  'model:map': 'schema.md',
  'model:label': 'jsonschema.md',
  'model:external': 'multi-database.md',
  'model:noStrict': 'schema.md',
  'model:fts': 'full-text-search.md',
  'model:softDelete': 'soft-delete.md',
  'model:hasTemplates': 'schema.md',
  'model:expires': 'schema.md',
  'model:effective': 'schema.md',
  'model:retention': 'multi-database.md',
  'model:commitment': 'schema.md',
  'model:gate': 'access-control.md',
  'model:export': 'export.md',
  'model:capabilities': 'access-control.md',
  'field:capability': 'access-control.md',
  'model:allow': 'access-control.md',
  'model:deny': 'access-control.md',
  'model:require': 'access-control.md',
  'model:scope': 'filtering.md',
  'model:tenant': 'multi-tenancy.md',
  'model:transitions': 'schema.md',
  'transition:gate': 'schema.md',
  'transition:allow': 'schema.md',
  'transition:system': 'schema.md',
  'transition:seals': 'modeling.md',
  'transition:stamps': 'schema.md',
  'model:auth': 'access-control.md',
  'model:person': 'trail.md',
  'model:trail': 'trail.md',
  'model:anonymous': 'trail.md',
  'model:db': 'multi-database.md',
  'model:trait': 'traits.md',
  'field:override': 'traits.md',
  'model:createdBy': 'schema.md',
  'model:updatedBy': 'schema.md'
}

/**
 * Words with no page, each because of something rather than by oversight.
 *
 * Named rather than left absent so that a word arriving with no documentation
 * is a decision someone made, and so that writing the page is a line deleted
 * from here rather than a thing nobody remembers is owed.
 */
export const UNDOCUMENTED = {
  'schema:valueset': 'FJS-412 — ruled and being built, so the page is owed with the feature rather than now',
  'field:values':    'FJS-412 — the binding half of valueset, and the same page will cover both',
  'model:sync':      'FJS-D298 — the declaration ships ahead of the queue that reads it (IDEAS/homestead.md phase 1), and a page describing offline writes before an app can make one would document a promise rather than a feature. Owed with the queue.',
}

/* ─── When you meet a word ────────────────────────────────────────────────────
 *
 * One axis, and it is REACH rather than difficulty: how many apps need this at
 * all. Difficulty is already carried by the blurb, the note and the docs page,
 * and a column holding both answers neither — `@@index` is wanted by nearly
 * every app and needs a query plan read correctly, so a mixed axis has nowhere
 * to put it.
 *
 *   essential   — every app has one. `fli new` and `fli scaffold` write these.
 *   common      — many apps reach for it, and a first week meets it.
 *   situational — a specific need: adoption, tenancy, documents, a shape.
 *
 * Hand-maintained on purpose. It is a judgment about readers, so nothing here
 * derives it and the test does not grade the CHOICE — it grades that a choice
 * was made: a word in no tier fails, a word in two fails, and a key naming a
 * word that is gone fails. A new attribute is untiered until somebody says.
 */
export const TIERS = {
  essential: [
    // declarations
    'schema:database',
    'schema:model',
    'schema:enum',
    'schema:valueset',
    // column types
    'scalar:String',
    'scalar:Int',
    'scalar:Boolean',
    'scalar:DateTime',
    // field attributes
    'field:id',
    'field:default',
    'field:relation',
    'field:updatedAt',
    'field:label',
    'field:omit',
    'field:guarded',
    'field:system',
    'field:immutable',
    'field:unique',
    'field:required',
    // model attributes
    'model:index',
    'model:unique',
    'model:gate',
    'model:softDelete',
    'model:auth'
  ],
  common: [
    // column types
    'scalar:Float',
    'scalar:Json',
    'scalar:File',
    // declarations
    'schema:view',
    'schema:function',
    'schema:trait',
    'schema:type',
    // field attributes
    'field:from',
    'field:stale',
    'field:computed',
    'field:transient',
    'field:keep',
    'field:encrypted',
    'field:derived',
    'field:generated',
    'field:date',
    'field:datetime',
    'field:time',
    'field:hashed',
    'field:personal',
    'field:opaque',
    'field:secret',
    'field:allow',
    'field:updatedBy',
    'field:createdBy',
    'field:trim',
    'field:lower',
    'field:collate',
    'field:values',
    'field:email',
    'field:url',
    'field:regex',
    'field:length',
    'field:lte',
    'field:gte',
    // model attributes
    'model:label',
    'model:allow',
    'model:deny',
    'model:require',
    'model:transitions',
    'model:trail',
    'model:person',
    'model:db',
    'model:export',
    'model:capabilities',
    'model:hasTemplates',
    'model:scope',
    'model:tenant',
    'model:trait',
    'field:override',
    'model:createdBy',
    'model:updatedBy',
    // transition words
    'transition:gate',
    'transition:allow',
    'transition:system',
    'transition:seals',
    'transition:stamps'
  ],
  situational: [
    'scalar:Bytes',
    'field:deprecated',
    'field:redacted',
    'model:mirror',
    'field:local',
    'field:zone',
    'field:zoned',
    'field:cron',
    // declarations
    'schema:import',
    'schema:extend',
    'schema:tenancy',
    'schema:claim',
    'schema:scope',
    // field attributes
    'field:map',
    'field:sequence',
    'field:rank',
    'field:edge',
    'field:scoped',
    'field:hardDelete',
    'field:sealed',
    'field:capability',
    'field:big',
    'field:keepVersions',
    'field:upper',
    'field:slug',
    'field:phone',
    'field:syntax',
    'field:accept',
    'field:digest',
    'field:startsWith',
    'field:check',
    'field:version',
    'field:monotonic',
    'field:history',
    'field:scale',
    'field:money',
    'field:unit',
    'field:point',
    'field:vector',
    'field:trail',
    'field:endsWith',
    'field:contains',
    'field:minItems',
    'field:maxItems',
    'field:uniqueItems',
    'field:type',
    'field:lt',
    'field:gt',
    // model attributes
    'model:relator',
    'model:expires',
    'model:anonymous',
    'model:effective',
    'model:retention',
    'model:commitment',
    'model:id',
    'model:arc',
    'model:map',
    'model:external',
    'model:noStrict',
    'model:sync',
    'model:fts',
    'model:check',
    'model:validate',
    'field:validate',
    'model:exclude',
    'model:rate',
    'model:extensible'
  ]
}

/** essential | common | situational, or null for a word nobody has tiered. */
export function tierFor(row) {
  const key = `${row.level}:${row.word}`
  return Object.keys(TIERS).find(t => TIERS[t].includes(key)) ?? null
}

/* ─── Which part of "a row in a database" a word serves ───────────────────────
 *
 * `FJS-D635`: litestone owns what is true about a row — its shape, who may read
 * and write it, what moves it may make, and how its shape changes. A word that
 * serves none of those is a battery's, and this is where that is visible: a new
 * word that cannot say which axis it serves is a sign the language is growing a
 * feature the package should host rather than own.
 *
 *   shape     — column kinds, relations, constraints, indexes, derived values,
 *               every rule a value must meet, what a read returns for any
 *               caller (views, @@scope, @omit), and where a table lives
 *               (@@db, @@external).
 *   access    — the gate, row policies, protected fields, tenancy, the principal:
 *               every answer that changes with who is asking.
 *   life      — transitions, soft delete, effective time, commitments, the trail,
 *               sealing, and who and when stamped a row.
 *   evolution — how the shape changes: what the migration differ does not own.
 *   battery   — a knob for something litestone hosts rather than is.
 *
 * Hand-maintained, and graded like TIERS: a word on no axis fails, a word on two
 * fails, a key naming a word that is gone fails. `battery` is a real answer and
 * a thin one; if it grows, that is the signal, not the table.
 */
export const AXES = {
  shape: [
    'schema:import', 'schema:database', 'schema:model', 'schema:view', 'schema:enum',
    'schema:valueset', 'schema:scope', 'schema:function', 'schema:trait', 'schema:extend',
    'schema:type', 'scalar:String', 'scalar:Int', 'scalar:Float', 'scalar:Boolean', 'scalar:DateTime',
    'scalar:Json', 'scalar:Bytes', 'scalar:File', 'field:id', 'field:unique', 'field:map', 'field:default', 'field:sequence', 'field:rank',
    'field:relation', 'field:from', 'field:stale', 'field:edge', 'field:scoped', 'field:computed',
    'field:transient', 'field:derived', 'field:generated', 'field:check', 'field:big', 'field:collate',
    'field:scale', 'field:money', 'field:unit', 'field:point', 'field:vector', 'field:trim',
    'field:lower', 'field:upper', 'field:slug', 'field:values', 'field:label', 'field:required',
    'field:email', 'field:url', 'field:phone', 'field:syntax', 'field:accept', 'field:digest', 'field:date',
    'field:datetime', 'field:time', 'field:zone', 'field:zoned', 'field:cron', 'field:regex', 'field:length', 'field:startsWith',
    'field:endsWith', 'field:contains', 'field:lt', 'field:lte', 'field:gt', 'field:gte',
    'field:minItems', 'field:maxItems', 'field:uniqueItems', 'field:type', 'model:index',
    'model:id', 'model:unique', 'model:exclude', 'model:rate', 'model:check', 'model:arc', 'model:relator',
    'field:validate', 'model:validate',
    'model:map', 'model:label', 'model:noStrict', 'model:fts', 'model:extensible',
    'model:hasTemplates', 'model:db', 'model:external', 'model:trait', 'field:override', 'field:omit', 'model:scope'
  ],
  access: [
    'schema:tenancy', 'schema:claim', 'field:guarded', 'field:system',
    'field:capability', 'field:encrypted', 'field:hashed', 'field:personal', 'field:opaque',
    'field:redacted', 'field:secret', 'field:allow', 'transition:gate', 'transition:allow', 'transition:system', 'model:capabilities', 'model:gate', 'model:export',
    'model:allow', 'model:deny', 'model:require', 'model:tenant', 'model:auth', 'model:person',
    'model:anonymous'
  ],
  life: [
    'field:keep', 'field:immutable', 'field:monotonic', 'field:history', 'field:sealed', 'transition:seals', 'transition:stamps', 'field:updatedAt', 'field:updatedBy', 'field:createdBy',
    'field:version', 'field:trail', 'model:sync', 'model:mirror', 'field:local', 'model:softDelete', 'model:expires',
    'model:effective', 'model:retention', 'model:commitment', 'model:transitions', 'model:trail', 'model:createdBy',
    'model:updatedBy'
  ],
  evolution: [
    'field:deprecated'
  ],
  battery: [
    'field:hardDelete', 'field:keepVersions'
  ]
}

/** shape | access | life | evolution | battery, or null for a word nobody has placed. */
export function axisFor(row) {
  const key = `${row.level}:${row.word}`
  return Object.keys(AXES).find(a => AXES[a].includes(key)) ?? null
}

/* ─── What a person types when they do not know the word ──────────────────────
 *
 * The catalog names ONE word per concept and a reader arrives with their own.
 * Measured against the search (word, blurb and arity): `sum` finds @from,
 * `aggregate` and `rollup` found nothing at all — so the gap is vocabulary and
 * not the language. A synonym is a fact about what people type, which is the
 * one fact here that cannot be derived from the schema, the parser or the
 * catalog: it is stated, and graded instead.
 *
 * Four rules, all executed in test/catalog.test.ts. A key must name a row that
 * exists; a synonym must not BE a word (it would shadow the real one); it must
 * belong to one row only (two owners is a coin toss); and the existing search
 * must NOT already find it — a synonym the blurb already carries is dead weight
 * that reads as coverage. What no rule can grade is a synonym pointing at the
 * wrong CONCEPT, which is why the list is short and hand-picked rather than
 * generated from a thesaurus.
 *
 * Both spellings of a word are deliberate. `organisation` is not this repo's  spelling-exempt
 * spelling (FJS-D192) and is exactly what somebody types, so it is marked
 * `spelling-exempt` rather than corrected: this table holds a SEARCHER's words,
 * and correcting them is deleting the entry.
 */
export const SYNONYMS = {
  'field:from':        ['aggregate', 'rollup', 'roll-up', 'denormalized'],
  'field:stale':       ['dirty', 'needs recompute', 'invalidate'],
  'field:derived':     ['calculated', 'formula'],
  'field:computed':    ['virtual'],
  'field:sequence':    ['autoincrement', 'serial', 'nextval'],
  'field:rank':        ['sortorder', 'lexorank', 'reorder'],
  'field:scale':       ['precision'],
  'field:money':       ['price', 'cents'],
  'field:version':     ['etag'],
  'field:trail':       ['audit'],
  'field:immutable':   ['write-once', 'append-only'],
  // Not @hashed: sign-in reads a salted digest back to verify it, and @hashed
  // stores an HMAC of that digest and never reads back.
  'field:guarded':     ['password', 'bcrypt', 'argon'],
  'field:encrypted':   ['at-rest'],
  'field:personal':    ['pii', 'gdpr', 'personal data'],
  'field:opaque':      ['e2ee', 'client-sealed', 'end-to-end'],
  'field:redacted':    ['keep out of audit', 'not logged', 'scrub'],
  'model:person':      ['data subject'],
  'field:required':    ['not null', 'notnull', 'mandatory'],
  'field:omit':        ['hide', 'private'],
  'model:exclude':     ['no overlap', 'exclusion constraint', 'double booking'],
  'model:rate':        ['rate limit', 'throttle', 'per minute', 'capacity'],
  'field:relation':    ['fk', 'has many', 'belongs to'],
  'field:slug':        ['permalink', 'handle'],
  'field:values':      ['dropdown', 'options', 'picklist'],
  'field:length':      ['maxlength'],
  'field:syntax':      ['markdown', 'code', 'language', 'rich text'],
  'field:accept':      ['mime', 'file type', 'upload'],
  'field:digest':      ['checksum', 'sha256'],
  'field:transient':   ['input only', 'write only', 'not stored'],
  'field:system':      ['server-assigned'],
  'field:generated':   ['stored column'],
  'field:check':       ['invariant'],
  'field:capability':  ['feature flag', 'entitlement'],
  'field:keep':        ['on delete', 'restrict'],
  'field:hardDelete':  ['cascade', 'purge'],
  'model:softDelete':  ['archive', 'trash', 'recycle'],
  'model:expires':     ['ttl', 'deadline'],
  'model:retention':   ['prune', 'purge after'],
  'model:anonymous':   ['unattributed', 'ballot', 'survey', 'confidential'],
  'model:effective':   ['valid time', 'validity', 'as of', 'effectivity'],
  'model:commitment':  ['obligation', 'timeout', 'auto-cancel', 'dunning', 'scheduled transition'],
  'model:transitions': ['workflow', 'status'],
  'model:gate':        ['permission', 'rbac', 'role', 'authorization'],
  'model:allow':       ['rls', 'row level security'],
  'model:tenant':      ['workspace', 'organization', 'organisation'],  // spelling-exempt — a searcher's word, not ours
  'model:external':    ['legacy table', 'existing table'],
  'model:mirror':      ['external id', 'replica', 'vendor data'],
  'model:index':       ['performance', 'speed up'],
  'model:label':       ['display name', 'human name'],
  'model:trait':       ['mixin', 'shared fields'],
  'schema:valueset':   ['lookup table', 'shared enum'],
  'schema:tenancy':    ['multi-tenant', 'saas'],
  'schema:claim':      ['token claim'],
}

/** What a person might type for this word, or an empty list. */
export function synonymsFor(row) {
  return SYNONYMS[`${row.level}:${row.word}`] ?? []
}

/** The row a typed synonym names, exactly. `aggregate` is @from and nothing
 *  else, which is what the one-owner rule buys. */
export function bySynonym(text) {
  const q = String(text).trim().toLowerCase()
  const key = Object.keys(SYNONYMS).find(k => SYNONYMS[k].includes(q))
  if (!key) return null
  const [level, word] = key.split(':')
  return CATALOG.find(r => r.level === level && r.word === word) ?? null
}

/** The docs page for a word, repo-relative, or null. */
export function docFor(row) {
  const path = DOCS[`${row.level}:${row.word}`]
  return path ? D + path : null
}
