// @frontierjs/litestone — package-level type declarations
// These types cover the static package API.
// For per-schema types (typed db.user, db.post, etc.) run:
//   litestone --schema ./db/schema.lite types

// ─── sql tagged template ──────────────────────────────────────────────────────

export interface RawClause {
  readonly _litestoneRaw: true
  readonly sql:    string
  readonly params: unknown[]
}

/**
 * Tagged template for safe parameterized raw SQL in `where: { $raw: sql\`...\` }`.
 *
 * @example
 * db.product.findMany({
 *   where: { $raw: sql`price > IF(state = ${state}, ${minPrice}, 100)` }
 * })
 */
export declare function sql(strings: TemplateStringsArray, ...values: unknown[]): RawClause

/** litestone's own SQL, safe to splice into a `sql` pattern. Only litestone builds one. */
export interface SqlFragment { sql: string; params: unknown[] }

/**
 * The clock, spelled so it can match a stored `DateTime`.
 *
 * `DateTime` is ISO-8601 TEXT and comparisons against it are string-wise, so
 * SQLite's own `datetime('now')` — space separator, no milliseconds, no zone —
 * compares BELOW every value stored today. `sql` refuses it by name; this is
 * what to write instead. Modifiers are bound as parameters.
 *
 * @example
 * db.task.findMany({ where: { $raw: sql`dueAt < ${now()} AND completedAt IS NULL` } })
 * db.task.findMany({ where: { $raw: sql`startedAt > ${now('-7 days')}` } })
 */
export declare function now(...modifiers: string[]): SqlFragment

// ─── Window functions ─────────────────────────────────────────────────────────

export interface WindowFnSpec {
  // Positional
  rowNumber?:   true
  rank?:        true
  denseRank?:   true
  cumeDist?:    true
  percentRank?: true
  ntile?:       number

  // Offset
  lag?:         string
  lead?:        string
  firstValue?:  string
  lastValue?:   string
  nthValue?:    string
  n?:           number
  offset?:      number
  default?:     string | number | null

  // Aggregate
  sum?:   string
  avg?:   string
  min?:   string
  max?:   string
  count?: string | true | '*'

  // OVER clause
  partitionBy?: string | string[]
  orderBy?:     Record<string, 'asc' | 'desc' | { dir: 'asc' | 'desc'; nulls?: 'first' | 'last' }> | Record<string, any>[]
  rows?:        [number | null, number | null]
  range?:       [number | null, number | null]
}

export type WindowSpec = Record<string, WindowFnSpec>

export declare function buildWindowCols(windowSpec: WindowSpec): string[]

// ─── Core context types ───────────────────────────────────────────────────────

export interface LitestoneAuth {
  id?:            number | string
  role?:          string | null
  verifiedAt?:    string | null
  activatedAt?:   string | null
  isAdmin?:       boolean
  isOwner?:       boolean
  isSystemAdmin?: boolean
  [key: string]:  unknown
}

export interface LitestoneCtx {
  auth:       LitestoneAuth | null
  isSystem:   boolean
  policyDebug: boolean | 'verbose'
  /**
   * The calling flavor's own accessors, keyed like the client (`tables.issue`) —
   * how a plugin hook reads another row under the caller's policies. Absent in
   * `onInit`, which runs before the tables are built.
   */
  tables:     Record<string, TableClient<Record<string, unknown>>>
  [key: string]: unknown
}

// ─── Query event ──────────────────────────────────────────────────────────────

export interface QueryEvent {
  /** The table the statement ran against. For an `include` that is the TARGET
   *  of the relation, not the model the read started from. */
  model:     string
  database:  string
  /** One statement, one event. `include` and `include:count` are the second and
   *  further SELECTs a relation hydration runs — they used to be reported
   *  nowhere, so a hundred-row populate read as a single statement.
   *
   *  Kept in step with what the client actually emits by
   *  `test/query-tap.test.ts`, which greps the call sites: a value emitted and
   *  not declared here is a generated type that refuses a real event. */
  operation: 'aggregate' | 'count' | 'create' | 'createMany' | 'delete' | 'deleteMany' | 'exists' | 'findFirst' | 'findMany' | 'findManyCursor' | 'findUnique' | 'groupBy' | 'include' | 'include:count' | 'remove' | 'removeMany' | 'restore' | 'search' | 'update' | 'updateMany' | 'upsert' | 'upsertMany'
  sql:       string
  params:    unknown[]
  duration:  number       // ms
  rowCount:  number
  /** The call's own arguments. Absent on `include`/`include:count`, which have
   *  no caller arguments of their own — the arguments are the parent read's. */
  args?:     Record<string, unknown>
  /** The caller, or the delegate acting for them. */
  actorId:   number | string | null
  /** The person a delegate is acting for; absent where nobody is. */
  subjectId?: number | string
  /** The read ran as `asSystem()`, so a `@guarded` or `@encrypted` column it
   *  selected came back as its value rather than stripped. */
  system:    boolean
}

// ─── Write event ──────────────────────────────────────────────────────────────

/**
 * What a BULK write tells a subscriber.
 *
 * - `collection` (default) — one event: *`count` rows under this filter changed*.
 *   Always correct, costs nothing, and every open list re-asks the server.
 * - `rows` — one event per row, off `RETURNING`. Buys precision with memory
 *   proportional to the batch, which is why it is opt-in and why it is decided
 *   per CALL: the call site is the only place the batch size is knowable.
 * - `none` — silent, deliberately. Not the same as having no subscribers.
 *
 * Precedence: the call's value → `createClient({ announce })` → `collection`.
 * An unrecognized value is refused by name (`InvalidAnnounceError`, 400).
 */
export type AnnounceMode = 'collection' | 'rows' | 'none'

/**
 * What a write does as the application, named on the call (`FJS-D575`): a
 * `@system` column it supplies, a field whose `@system` move it makes, or
 * `'@@gate'` — graded SYSTEM against the model's own gate for this call alone,
 * with the row policies, redaction and audit actor kept. An entry that lifts
 * nothing is refused by name.
 */
export type SystemNames<TRow> = Array<Extract<keyof TRow, string> | '@@gate'>

// What `onEvent` listeners receive, plus the `event` name — which a $tapEvents
// subscriber needs because a 'transition' carries no `operation`.
export interface WriteEvent {
  event:      'create' | 'update' | 'remove' | 'transition'
  model:      string
  // The method that ran, which is not the event: `deleteMany` announces as
  // `remove` and `upsertMany` as `update`.
  operation?: string
  // Whether this event can name the row. `row` — one row, `result` is it, or
  // null where `select: false` skipped the RETURNING. `collection` — `count`
  // rows matching `where`, from a statement that never built them. Never read
  // the distinction off `result`: `result: null` is both of those.
  scope?:     'row' | 'collection'
  count?:     number
  // collection only — the caller's filter, as written
  where?:     unknown
  result?:    unknown
  // update only, in-process only: the row as it stood ahead of the write, shaped
  // like `result`. Read only while an `onEvent` listener or a `$tapEvents` tap
  // exists, and absent where no image was read (a bulk write, a restore), which
  // means unknown and never public.
  before?:    unknown
  schema?:    unknown
  // transition only
  transition?: string
  field?:      string
  from?:       string
  to?:         string
  record?:     unknown
}

// ─── Hook context ─────────────────────────────────────────────────────────────

export interface HookContext {
  model:     string
  operation: string
  args:      Record<string, unknown>
  result?:   unknown
  schema?:   unknown
}

// ─── Log entry ────────────────────────────────────────────────────────────────

export interface LogEntry {
  /** `denied` is a refused access; `meta.attempted` names the verb's policy op (`FJS-D1707`). */
  operation:  'create' | 'update' | 'delete' | 'read' | 'denied'
  model:      string
  field:      string | null
  /** The named `@@transitions` move an update made, or null. */
  transition: string | null
  /** The one row this entry names, as text; null where the call named none (`FJS-D1744`). */
  recordId:   string | null
  before:     string | null  // JSON image
  after:      string | null  // JSON image
  actorId:    number | string | null
  actorType:  string | null
  /** WHERE the write came from — filled from `logContext`, null without one. */
  correlationId: string | null
  source:        string | null   // the call, e.g. 'orders.pay'
  origin:        string | null   // 'http' | 'websocket' | 'internal'
  ip:            string | null
  userAgent:     string | null
  tenant:        string | null
  meta:       string | null  // JSON
  createdAt:  string
}

/** One entry as `history(id)` answers it. A graded caller's stops at `createdAt`; `asSystem()` gets the trail's other columns too. */
export interface HistoryEntry {
  operation:   string
  model:       string
  field:       string | null
  transition?: string | null
  recordId:    string
  /** A model entry's row image, cut to the columns the caller may read; a field entry's one value. */
  before:      unknown
  after:       unknown
  actorId?:    number | string | null
  actorType?:  string | null
  subjectId?:  number | string | null
  createdAt:   string
  [column: string]: unknown
}

/**
 * The request an audit entry is being written inside, as the app's API layer
 * sees it. Every field is optional: a write from a job, a seed or a migration
 * has no request behind it and the columns are legitimately null.
 */
export interface LogRequestContext {
  correlationId?: string | null
  source?:        string | null
  origin?:        string | null
  ip?:            string | null
  userAgent?:     string | null
  tenant?:        string | null
  /** Support mode: who is standing behind the principal. With one, `actorId` is
   *  the operator and the principal becomes `subjectId`. */
  operatorId?:    unknown
  /** What kind of actor `operatorId` is, where it is not an operator in
   *  support mode — a device that attested the principal. Absent files `support`. */
  operatorType?:  string | null
  episodeId?:     string | null
  /** A bearer: the GRANT row that admitted this caller, and what it was for.
   *  A bearer principal carries no id, so without these the trail files the
   *  write under nobody and a revocation cannot be investigated. */
  bearerId?:      unknown
  bearerSubject?: unknown
}

// ─── File ref ─────────────────────────────────────────────────────────────────

export interface FileRef {
  key:        string
  /** The name the bytes arrived under; absent for a Buffer or Blob that had none. */
  name?:      string
  bucket:     string | null
  provider:   string
  endpoint:   string | null
  size:       number
  /** SHA-256 of the stored bytes, lowercase hex, taken in the pass that wrote them. */
  sha256:     string
  type:       string
  uploadedAt: string
}

export type ComputedFn = (row: Record<string, unknown>, ctx: LitestoneCtx) => unknown

/** `needs` lists the stored columns and `@from` fields the fn reads. */
export interface ComputedSpec {
  needs:   string[]
  compute: ComputedFn
}

export type ComputedField = ComputedFn | ComputedSpec

// ─── createClient options ─────────────────────────────────────────────────────

export interface CreateClientOptions {
  /** Path to a .lite schema file */
  path?:          string
  /** Inline schema string */
  schema?:        string
  /** Pre-parsed result from parseFile() */
  parsed?:        ParseResult
  /**
   * Path for the MAIN database. Overrides a declared `database main`; any other
   * declared database keeps its own path — `databases: ':memory:'` moves them all.
   */
  db?:            string
  /** 64-char hex — required for @encrypted / @secret / @hashed fields */
  encryptionKey?: string
  /**
   * Permissive nested-write co-FK propagation.
   *
   * Default (false, strict): when a nested create involves an FK column that
   * exists on both parent and child, the parent's value silently overwrites
   * any child-supplied value. Prevents referential drift like a line item
   * having a different `tenantId` than its parent order.
   *
   * When true: an explicit child value wins over the parent. Missing child
   * values are still auto-filled. Use this only if you have legitimate
   * cross-context writes (e.g. cross-tenant moves performed via nested ops).
   */
  allowChildFkOverride?: boolean
  /**
   * `schema` is text the app did not write — a row, a tenant's model. It is
   * parsed as text only (never read from disk), held to the one `db` given,
   * and a `database`, `import`, `tenancy`, `function`, `extend`, a claim read
   * off a model, or a model's `@@auth`, `@@external`, `@@db`, `@@trail` or
   * `@@tenant` is refused by name, every one in one error (`FJS-1633`).
   */
  untrusted?: boolean
  /**
   * The claim names this app's principal carries beyond the `@@auth` model's
   * own columns — a value resolved PER REQUEST, on no row and in no schema
   * (a cart token, an impersonation). Declaring it is what lets `auth().x` be
   * graded: a name outside the set is refused at startup rather than compiling
   * to NULL, which the SQL half reads as "nobody" and the JS half as
   * "everybody" (`FJS-666`, `FJS-668`). `[]` is a statement; absent is silence.
   */
  claims?:        string[]
  /**
   * Keys this client can still READ and never writes. A rotation runs one
   * transaction per DATABASE, so a crash between two commits leaves a schema in
   * two keys — holding the old one is what makes that state readable, and the
   * rotation resumable, rather than a loss (`FJS-714`). A deterministic
   * equality filter is widened across the whole ring, or a not-yet-rotated row
   * would silently match nothing.
   */
  previousEncryptionKeys?: string[]
  /**
   * Open a sealed schema with no key: `@encrypted` and `@secret` read as
   * `'[redacted]'`, and a write to them or to a `@hashed` column is refused.
   * Refused beside `encryptionKey`.
   */
  withoutKey?:    boolean
  /** Plugins — GatePlugin, FileStorage, custom */
  plugins?:       LitestonePlugin[]
  /**
   * Computed field functions, or path to a file exporting them.
   *
   * A bare function is handed the whole row and forces `SELECT *` whenever the
   * field is named in a `select`. The `{ needs, compute }` form narrows the
   * fetch to the listed columns, and the row it receives carries only those —
   * reading anything else throws.
   */
  computed?:      Record<string, Record<string, ComputedField>> | string
  /** Permanent WHERE clauses applied to every query on a model */
  filters?:       Record<string, Record<string, unknown> | ((ctx: LitestoneCtx) => Record<string, unknown>)>
  /**
   * Before/after hooks for reads and writes.
   *
   * `setters` — create, createMany, update, updateMany, upsert, upsertMany,
   *             remove, removeMany, delete, deleteMany
   * `getters` — findMany, findFirst, findUnique, findManyCursor, count, search,
   *             exists
   * `all`     — both sets
   *
   * A hook fires once per call the caller made, named for the method they
   * named: an `upsert` that inserts fires `upsert`, not `create`.
   */
  hooks?: {
    before?: {
      setters?: Array<(hook: HookContext, ctx: LitestoneCtx) => void>
      getters?: Array<(hook: HookContext, ctx: LitestoneCtx) => void>
      all?:     Array<(hook: HookContext, ctx: LitestoneCtx) => void>
      [op: string]: Array<(hook: HookContext, ctx: LitestoneCtx) => void> | undefined
    }
    after?: {
      setters?: Array<(hook: HookContext, ctx: LitestoneCtx) => void>
      getters?: Array<(hook: HookContext, ctx: LitestoneCtx) => void>
      all?:     Array<(hook: HookContext, ctx: LitestoneCtx) => void>
      [op: string]: Array<(hook: HookContext, ctx: LitestoneCtx) => void> | undefined
    }
  }
  /** Event listeners — fire after commit, fire-and-forget */
  onEvent?: {
    create?: (event: HookContext, ctx: LitestoneCtx) => void
    update?: (event: HookContext, ctx: LitestoneCtx) => void
    remove?: (event: HookContext, ctx: LitestoneCtx) => void
    change?: (event: HookContext, ctx: LitestoneCtx) => void
  }
  /** The FLOOR for what a bulk write announces; any call may override it */
  announce?:   AnnounceMode
  /** Fires on every SQL query — use for logging, slow query detection */
  onQuery?:    (event: QueryEvent, ctx: LitestoneCtx) => void | Promise<void>
  /** Fires when a @trail / @@trail entry is written — return extra fields to merge */
  onLog?:      (entry: LogEntry, ctx: LitestoneCtx) => Partial<Pick<LogEntry, 'actorId' | 'actorType' | 'meta'>> | void
  /**
   * WHERE a write came from, for the audit trail. Called when an entry is
   * built, not read once — the answer changes per request. Junction installs
   * one through `db.$logContext(fn)`; an app without it may pass its own.
   */
  logContext?: (write: { isSystem: boolean }) => LogRequestContext | null | undefined
  /** ':memory:' forces all SQLite databases to in-memory, jsonl/trail to tmpdir */
  databases?:  ':memory:' | Record<string, { path?: string }>
  /** Per-database access control */
  access?:     Record<string, 'readwrite' | 'readonly' | false>
  /** Open all SQLite databases read-only — write operations throw immediately. Shorthand for access: { '*': 'readonly' } */
  readOnly?:   boolean
  /**
   * Model name → database name: this client reads and writes each named model
   * in that database, declared for it when the schema has none (its path then
   * comes from `databases`). The schema is unchanged (`FJS-D1921`).
   */
  placeModels?: Record<string, string>
  /** Pluralize snake_case table names (User → users, ServiceAgreement → service_agreements). Default: false */
  pluralize?:  boolean
  /** Policy debug logging */
  policyDebug?: boolean | 'verbose'
  /**
   * Where a relative `database { path }` is anchored: 'cwd' (default), 'schema'
   * (the app root, taken from the schema FILE's directory, or its parent when
   * that directory is `db`), a directory path, or a `file:` URL. A schema
   * assembled in memory has no file, so it states the root. Getting this wrong
   * is silent — SQLite creates the file and every tool reports on a new empty
   * database.
   */
  resolveFrom?: 'cwd' | 'schema' | string
  /**
   * Milliseconds a connection waits for another PROCESS's write lock before
   * SQLITE_BUSY. A number applies to every connection; an object sets a default
   * and overrides it per database. 0 fails immediately. Absent reads
   * LITESTONE_BUSY_TIMEOUT, then 5000.
   */
  busyTimeout?: number | { default?: number, [db: string]: number | undefined }
  /**
   * The clock this client reads and writes — `now()` in a policy predicate,
   * `@@softDelete`'s stamp, `@default(now())`, `@updatedAt` on create and
   * update, and the retention cutoff. Injected so a test can freeze or move it.
   * What it does NOT reach is SQL that runs without it: a raw statement, and a
   * `@derived` expression, which is compiled once at startup.
   */
  now?:         () => Date | string
  /**
   * Reusable named query fragments registered per model. Each scope is an
   * object shaped like findMany args (where, orderBy, limit, etc.). The where
   * may be a function (ctx) => whereObject for dynamic filters that depend on
   * the current auth context. Parameterized scopes are not supported — use
   * a function that returns a where clause and pass it as a caller override.
   *
   * Scope names cannot collide with built-in table methods, relation field
   * names on the same model, or names starting with $ or _. createClient
   * throws at startup if any rule is violated.
   *
   * Scopes appear as callable function-with-properties on the table accessor:
   *   db.customer.active()                  // findMany under the scope
   *   db.customer.active.count()             // count under the scope
   *   db.customer.active.premium()           // chained scopes
   */
  scopes?:     Record<string, Record<string, ScopeDef>>
}

/** A scope definition — same shape as findMany args. */
export interface ScopeDef {
  /** Filter — object literal for static, or (ctx) => object for dynamic. */
  where?:        Record<string, unknown> | ((ctx: LitestoneCtx) => Record<string, unknown>)
  orderBy?:      Record<string, unknown> | Array<Record<string, unknown>>
  limit?:        number
  offset?:       number
  include?:      Record<string, unknown>
  select?:       Record<string, unknown>
  // Whole-row DISTINCT. SQLite has no DISTINCT ON, so a column list is refused
  // by name rather than ignored (FJS-935) — pair it with `select` for the
  // distinct values of a column, or use `groupBy` for one row per value.
  distinct?:     boolean
  withDeleted?:  boolean
  onlyDeleted?:  boolean
  /** @@hasTemplates: include templates alongside instances. Default false. */
  withTemplates?: boolean
  /** @@hasTemplates: return templates only. Default false. */
  onlyTemplates?: boolean
  /**
   * @@expires / @@effective: the instant (or plain date) the window is read at.
   * Unstated, an `@@expires` model reads at the client's own clock and an
   * `@@effective` one is not filtered at all.
   */
  asOf?:          string | Date
  /** @@expires / @@effective: no window filter at all. Default false. */
  withExpired?:   boolean
  /** @@expires / @@effective: only the rows NOT in force at `asOf`. Default false. */
  onlyExpired?:   boolean
  [key: string]: unknown
}

// ─── Table operations ─────────────────────────────────────────────────────────

export type WhereOp<T> = T | {
  in?:       T[]
  not?:      T | null
  gt?:       T
  gte?:      T
  lt?:       T
  lte?:      T
  contains?: string
  startsWith?: string
  endsWith?: string
}

/** Base interface mixed into every generated `Where` type — adds the $raw escape hatch. */
export interface WhereBase {
  /** A sql`` tag value -- a string is refused at any depth (FJS-D613). */
  $raw?: RawClause
}

export interface CursorResult<T> {
  items:      T[]
  nextCursor: string | null
  hasMore:    boolean
}

/**
 * One model's accessor. `litestone types` emits a TableClient of its own with
 * every parameter filled from the schema; this is the hand-written one, for a
 * client typed by hand — a test, or an example with an inline schema string.
 *
 * The last four default off the row, so naming an accessor costs one type
 * argument. Filling them in by hand for a five-line example is how an example
 * ends up untyped instead.
 */
export interface TableClient<
  TRow,
  TCreate  = Partial<TRow> & Record<string, unknown>,
  TUpdate  = Partial<TRow> & Record<string, unknown>,
  TWhere   = { [K in keyof TRow]?: WhereOp<TRow[K]> } & WhereBase,
  TOrderBy = { [K in keyof TRow]?: 'asc' | 'desc' }
> {
  findMany(args?: { where?: TWhere; orderBy?: TOrderBy | TOrderBy[]; limit?: number; offset?: number; include?: Record<string, boolean>; select?: Record<string, boolean> | string[]; withDeleted?: boolean; onlyDeleted?: boolean; withTemplates?: boolean; onlyTemplates?: boolean; recursive?: boolean | { direction?: 'descendants' | 'ancestors'; nested?: boolean; maxDepth?: number; via?: string }; distinct?: boolean; window?: WindowSpec }): Promise<(TRow & Record<string, unknown>)[]>
  findFirst(args?: { where?: TWhere; orderBy?: TOrderBy | TOrderBy[]; include?: Record<string, boolean>; select?: Record<string, boolean> | string[]; withDeleted?: boolean; onlyDeleted?: boolean; withTemplates?: boolean; onlyTemplates?: boolean }): Promise<TRow | null>
  findUnique(args: { where: TWhere; include?: Record<string, boolean>; select?: Record<string, boolean> | string[]; withDeleted?: boolean; onlyDeleted?: boolean; withTemplates?: boolean; onlyTemplates?: boolean }): Promise<TRow | null>
  findFirstOrThrow(args?: { where?: TWhere; orderBy?: TOrderBy | TOrderBy[]; include?: Record<string, boolean>; select?: Record<string, boolean> | string[]; withDeleted?: boolean; onlyDeleted?: boolean; withTemplates?: boolean; onlyTemplates?: boolean }): Promise<TRow>
  findUniqueOrThrow(args: { where: TWhere; include?: Record<string, boolean>; select?: Record<string, boolean> | string[]; withDeleted?: boolean; onlyDeleted?: boolean; withTemplates?: boolean; onlyTemplates?: boolean }): Promise<TRow>
  count(args?: { where?: TWhere; withDeleted?: boolean; onlyDeleted?: boolean; withTemplates?: boolean; onlyTemplates?: boolean }): Promise<number>
  exists(args?: { where?: TWhere; withDeleted?: boolean; onlyDeleted?: boolean; withTemplates?: boolean; onlyTemplates?: boolean }): Promise<boolean>
  findManyCursor(args?: { where?: TWhere; limit?: number; cursor?: string; orderBy?: TOrderBy | TOrderBy[] }): Promise<CursorResult<TRow>>
  /** The cursor of a row already taken, for the ordering it was scanned in; `null` where the row lacks a sort key (a `select` dropped one). Throws where the ordering is not total. */
  cursorFor(row: Partial<TRow> | null | undefined, orderBy: TOrderBy | TOrderBy[]): string | null
  search(query: string, args?: { where?: TWhere; limit?: number; offset?: number; withDeleted?: boolean; onlyDeleted?: boolean; withTemplates?: boolean; onlyTemplates?: boolean }): Promise<TRow[]>
  create(args: { data: TCreate; include?: Record<string, boolean>; select?: Record<string, boolean> | string[] | false; system?: SystemNames<TRow> }): Promise<TRow | null>
  createMany(args: { data: TCreate[]; announce?: AnnounceMode; system?: SystemNames<TRow> }): Promise<{ count: number }>
  update(args: { where: TWhere; data: TUpdate; include?: Record<string, boolean>; select?: Record<string, boolean> | string[] | false; system?: SystemNames<TRow> }): Promise<TRow | null>
  updateMany(args: { where: TWhere; data: TUpdate; announce?: AnnounceMode; system?: SystemNames<TRow> }): Promise<{ count: number }>
  upsert(args: { where: TWhere; create: TCreate; update: TUpdate; include?: Record<string, boolean>; select?: Record<string, boolean> | string[] | false; system?: SystemNames<TRow> }): Promise<TRow | null>
  upsertMany(args: { data: TCreate[]; conflictTarget: string[]; update?: string[]; announce?: AnnounceMode; system?: SystemNames<TRow> }): Promise<{ count: number }>
  remove(args: { where: TWhere }): Promise<TRow | null>
  removeMany(args: { where: TWhere; announce?: AnnounceMode }): Promise<{ count: number }>
  /** The restored rows, shaped like any other read. `where` can match many. */
  restore(args: { where: TWhere }): Promise<TRow[]>
  delete(args: { where: TWhere }): Promise<TRow | null>
  deleteMany(args: { where: TWhere; announce?: AnnounceMode }): Promise<{ count: number }>
  /** `system: true` makes a move declared `@system` — the gate, the row policies and the audit actor all survive, where asSystem() drops all three. */
  transition(id: number | string | null, name: string, opts?: { system?: boolean; by?: string; where?: TWhere }): Promise<TRow>
  /** `refusedBy` says which half said no: a screen renders *not senior enough*, *not this record* and *not you, ever* differently, and neither the status nor a non-null `gate` separates them. */
  transitions(idOrRow: number | string | TRow): Promise<Array<{ name: string; field: string; from: string; to: string; gate: number | null; system: boolean; allowed: boolean; refusedBy: 'system' | 'gate' | 'capability' | 'policy' | 'guard' | null }>>
  /**
   * `@@commitment` — the rows owing a declared transition by `by` (the client's
   * clock unless stated), and when each fell due. A read through `findMany`, so
   * the caller's gate and policies apply. A day-kind anchor reads `by` in
   * `timeZone`, UTC unless stated. Answers oldest `dueAt` first, ties by
   * transition then id. Makes no transition. `target` is the row
   * the move is made on — this one, or the one a to-one relation reaches.
   * `tenant` is the row's tenancy column, present under `strategy row` on a
   * model that carries one.
   */
  due(args?: { by?: Date | string; timeZone?: string; transition?: string; where?: TWhere }): Promise<Array<{
    transition: string; id: number | string; dueAt: string; tenant?: string | null
    target: { model: string; accessor: string; transition: string; id: number | string }
  }>>
  /**
   * `@@trail` — one row's entries since it was created, oldest first, for whoever
   * may read the row. A row the caller may not read answers `[]`, as a missing
   * one does. `before`/`after` hold the columns the caller may read now;
   * `asSystem()` gets every entry whole, a purged row's included.
   */
  history(id: number | string): Promise<HistoryEntry[]>
  optimizeFts(): void
  findManyAndCount(args?: { where?: TWhere; orderBy?: TOrderBy | TOrderBy[]; limit?: number; offset?: number; select?: Record<string, boolean> | string[] }): Promise<{ rows: TRow[]; total: number }>
  aggregate(args: { _count?: boolean; /** `{ path }` reads a member of a Json column, keyed `column.member` in the answer. */ _sum?: Record<string, boolean | { path: (string | number)[] }>; _avg?: Record<string, boolean | { path: (string | number)[] }>; _min?: Record<string, boolean | { path: (string | number)[] }>; _max?: Record<string, boolean | { path: (string | number)[] }>; where?: TWhere }): Promise<Record<string, unknown>>
  groupBy(args: { by: (string | { field: string; interval: 'year' | 'quarter' | 'month' | 'week' | 'day' | 'hour' })[]; interval?: Record<string, string>; fillGaps?: boolean | { start: string | number | Date; end: string | number | Date }; /** IANA zone the interval is cut in; UTC when absent. */ timeZone?: string; /** First day of a `week` bucket, which is also its label; Monday when absent. */ weekStart?: 'monday' | 'sunday'; where?: TWhere; having?: Record<string, unknown>; orderBy?: Record<string, unknown> | Record<string, unknown>[]; limit?: number; offset?: number; _count?: boolean; /** `{ path }` reads a member of a Json column, keyed `column.member` in the answer. */ _sum?: Record<string, boolean | { path: (string | number)[] }>; _avg?: Record<string, boolean | { path: (string | number)[] }>; _min?: Record<string, boolean | { path: (string | number)[] }>; _max?: Record<string, boolean> }): Promise<Record<string, unknown>[]>
  query(args?: Record<string, unknown>): Promise<TRow[] | Record<string, unknown>[] | Record<string, unknown>>
}

// ─── Client ───────────────────────────────────────────────────────────────────

export interface LitestoneConfig {
  schemaPath:    string | null
  migrationsDir: string | null
}

/**
 * A client of either shape.
 *
 * `LitestoneClient` below is the hand-written one: every table arrives through
 * its `[model: string]: unknown` index signature. `litestone types` emits a
 * `LitestoneClient` of its own, with a typed accessor per model and therefore no
 * index signature — which makes it UNASSIGNABLE to this file's, so an app
 * holding generated types could not call `autoMigrate(db)` at all (FJS-018).
 *
 * The tools below take this instead. It names what every flavor of client
 * carries and no table, because a tool that reaches for a specific model would
 * be a tool that only works on one schema.
 */
export interface AnyLitestoneClient {
  // `unknown`, and not `LitestoneSchema` as the hand-written client below
  // types it: a generated client declares a `$schema` of its own, and naming a
  // shape here would make the generated flavor unassignable — which is the
  // whole failure this interface was added to end (FJS-018).
  readonly $schema: unknown
  asSystem(): AnyLitestoneClient
  $close(): void | Promise<void>
}

/** What `$hold` takes: the two halves of an effect outside the database, and the name a failed half is logged under. */
export interface HeldEffect {
  name?:     string
  commit?:   () => unknown
  rollback?: () => unknown
}

/**
 * A key not named here is refused at the call — a dropped `wait` is `wait: 0`,
 * which refuses the second contender instead of queueing it (`FJS-1217`).
 */
export interface LockOptions {
  /** Milliseconds the lock lives once held; `heartbeat()` extends it. Default 30 000. */
  ttl?: number
  /** Milliseconds to keep retrying a held key before `LockNotAcquiredError`. Default 0 — try once. */
  wait?: number
  /** Milliseconds between attempts while waiting. Default 100. */
  retryEvery?: number
  /** Who holds it; `release(key, owner)` and `list()` read it back. Default a per-process id. */
  owner?: string
}

export interface SearchHit {
  /** The accessor (`issue`), never the model name. */
  model: string
  /** The row's primary key — a value, or an object under a composite `@@id`. */
  id: unknown
  /** The `@@label` column's value. */
  title: string | null
  /** The first `x-identify` value the row carries, or null. */
  sub: unknown
  _rank: number | null
  _snippet: string | null
}

export interface LitestoneClient {
  // The parsed schema, typed — `generateJsonSchema(db.$schema)` is the
  // documented line, and `unknown` here made it the documented cast.
  $schema:     LitestoneSchema
  /**
   * Is a transaction open on this connection right now?
   *
   * For a write whose meaning depends on rolling back with everything else —
   * an outbox row recording an effect to deliver. Same answer on every
   * flavor: one write connection, one depth counter.
   */
  $inTransaction: boolean
  $databases:  Record<string, { driver: string; access: string; path: string | null }>
  $rawDbs:     Record<string, unknown>
  $db:         unknown
  $config:     LitestoneConfig
  $softDelete: Record<string, boolean>
  /**
   * Every declared `@@commitment`, one row each — the model, its accessor and
   * the transition it owes. What junction's `commitments()` sweep walks,
   * asking `due()` of each accessor. A fresh array per read, on every flavor.
   */
  $commitments: Array<{ model: string; accessor: string; transition: string }>
  $cacheSize:  { read: number; write: number } | Record<string, { read: number; write: number }>
  $enums:      Record<string, string[]>
  $close():    void | Promise<void>
  /**
   * Is this a valid where key? Ask before you query — for a boundary that can
   * answer 400 rather than the ORM's warn-on-read / throw-on-write. An unknown
   * accessor answers [], because "I cannot judge this" is not "this is wrong".
   */
  $checkWhere(accessor: string, where: unknown): { key: string; suggestion: string | null; allowed: string[] }[]
  /**
   * Is this a valid orderBy key? Same contract as $checkWhere. `reason`
   * separates a field that does not exist from one that exists and cannot be
   * sorted by — @computed (a JS function over a row), @transient (a payload key
   * with no column) or an opaque encoding. Pass `{ aggregates: true }` for
   * groupBy/aggregate, where `_count` is the point rather than a typo.
   */
  $checkOrderBy(accessor: string, orderBy: unknown, opts?: { aggregates?: boolean; recursive?: boolean }): {
    key: string; reason: 'computed' | 'transient' | 'opaque' | 'unknown'; suggestion: string | null
    sortable: string[]; message: string
  }[]
  /**
   * The row as `principal` would have read it, or `null` where they may not
   * read it at all.
   *
   * The fifth sibling of `$checkWhere` / `$checkOrderBy` / `$protectedFields` /
   * `$capabilitiesFor`, and it takes its subject as an ARGUMENT for the same
   * reason `$capabilitiesFor` does: the asker holds one client and is answering
   * about somebody else. Every flavor answers identically for one principal.
   *
   * It exists because **a broadcast is not a SELECT**: `@@allow` compiles into a
   * WHERE, so a row that reaches a caller through a query is filtered by
   * construction and one that reaches them through a WebSocket frame is not
   * filtered by anything (`FJS-631`). Junction's channel fan-out is the caller.
   *
   * Three questions in the order every layer here reads them — the gate (about
   * the caller alone, and the whole answer for a stranger), the row policy, then
   * that principal's field policies. No query: the row is already in hand, so a
   * `@from` or `@computed` on it is the writer's rather than one derived under
   * the recipient's own policies. Fails closed — an undecidable policy throws
   * and a throw refuses.
   */
  $readAs(accessor: string, row: unknown, principal: unknown): Promise<Record<string, unknown> | null>
  /**
   * The claims the schema reads off a row pointing at the caller —
   * `claim siteId from Employee(userId).siteId` (`FJS-D359`). Read as the
   * system, with the model's own exclusions intact. No id is `{}`; no row is
   * `null` per claim.
   */
  $claimsFor(principal: unknown): Promise<Record<string, unknown>>
  /**
   * Whether `$readAs` can ever answer anything but the row it was given.
   *
   * `'open'` for a model whose read gate is 0 with no read policy and no field
   * policy — a catalog, which is also the busiest channel an app has, so this
   * is what keeps grading a broadcast affordable. Read off the SCHEMA, so a
   * policy added later turns it `'graded'` with nothing to remember.
   *
   * An unknown accessor is `'graded'`, which is the opposite of the other
   * siblings' `{}`/`[]`: there uncertainty means *I cannot judge this*, and here
   * it is a permission, so it has to fall the other way.
   */
  $readGrading(accessor: string): 'open' | 'graded'
  /**
   * The column `@@mirror(key:)` names, or `null` for a model that is not a
   * mirror and for an unknown accessor (`FJS-D843`). Every flavor answers
   * identically.
   */
  $mirrorKey(accessor: string): string | null
  /**
   * The steps from a row of this model to its tenant under
   * `tenancy { strategy row }`: `['agencyId']` when the model carries the
   * column, `['leg', 'agencyId']` when it is scoped through its parent
   * (`@@tenant(via:)`). The last step is always the column, the model's own
   * where it names one (`@@tenant(column:)`). `null` under no row tenancy, for
   * an unknown accessor, or when no path reaches one.
   */
  $tenantPath(accessor: string): string[] | null
  /**
   * Whether the schema declares any access rule (`FJS-D1212`). `$levelOf`
   * answering is not this: a GatePlugin installed by hand on a plain schema
   * answers it and leaves the schema open.
   */
  $declaresAccessRules(): boolean
  /**
   * The model names whose writes can change who may read a row of this model —
   * the model itself, every model a policy path or `.some()` crosses into, and
   * every model a `check()` delegates to, with its own reach. Where a reader
   * must be asked again although their row never changed: a revoked share
   * writes no page. Read off the schema; an unknown accessor answers `[]`.
   */
  $readReach(accessor: string): string[]
  /**
   * `$readReach` with the columns of each reached model a read verdict reads
   * (policy fields, relation keys, and the soft-delete / template / window
   * columns every read filters on), by model name. A write to a reached model
   * that changes none of its listed columns cannot move who may read a row.
   * An unknown accessor answers `{}`.
   */
  $readColumns(accessor: string): Record<string, string[]>
  /**
   * Whether removing a row of this model also writes rows its own read verdict
   * counts: children a `.some()` or an aggregate reads that the removal
   * cascades into, detaches or soft-removes. Who could read such a row cannot
   * be asked of `$readAs` once it is gone. An unknown accessor answers `false`.
   */
  $removalMovesRead(accessor: string): boolean
  /**
   * Whether a find that states no lifecycle flag lists this row: `false` for a
   * soft-deleted row and for a template, and `null` for a row that does not
   * carry the column that says. An unknown accessor answers `true`.
   */
  $listed(accessor: string, row: Record<string, unknown> | null): boolean | null
  /**
   * The model names a stored value on this model is computed off — each
   * `@from`'s and each `@stale` source's. A write to one moves a value or a
   * mark on a row the write never touched, so a holder of that row must ask
   * again. Read off the schema; an unknown accessor answers `[]`.
   */
  $fromReach(accessor: string): string[]
  /**
   * `$fromReach` with the columns of each reached model the values read (the
   * key a child joins on, the aggregated column, the `where:` columns and the
   * soft-delete / template filters), by model name. A write to a listed model
   * that moves none of them leaves every value as it was; a reached model some
   * value cannot narrow, and every `@stale` source, is absent. An unknown
   * accessor answers `{}`.
   */
  $fromColumns(accessor: string): Record<string, string[]>
  /**
   * What level the app grades a caller at for one model — `getLevel(auth, model)`,
   * asked rather than re-derived.
   *
   * The seventh sibling. The mapping from an app's own standing onto the 0–7
   * scale is declared once, in `GatePlugin({ getLevel })`, and a layer that
   * grades with the shipped `gradeStanding` instead answers a different number
   * for the same caller: an `admin` of a workspace was ADMINISTRATOR(5) at the
   * Data boundary and CREATOR(3) at a Junction method gate (`FJS-1161`).
   *
   * The principal is OPTIONAL, which is where it parts company with `$readAs`:
   * omitted, it answers about the principal this client is scoped to, which is
   * what picks up the gate's per-request cache. An accessor naming no model —
   * and an omitted one — grades with a `null` model, for a modelless service.
   *
   * `null` means *this client cannot grade* — a schema declaring no `@@gate`
   * installs no plugin — and never a level.
   */
  $levelOf(accessor?: string, principal?: unknown): number | null
  /**
   * Would this client's caller be let make this write — for a write that does
   * not reach this table first, as a claimed mirror's forward does not.
   *
   * `create` grades `row` as the payload; `update` grades the row the table
   * holds, columns hidden from the caller included, then with `changes` over it
   * under `post-update`; `delete` grades the stored row.
   * The gate and the `@@capabilities` grid first. Field `@allow(write)` and
   * `@@transitions` are not graded. A refusal is a verdict; an undecidable
   * policy throws.
   */
  $checkWrite(
    accessor: string, op: 'create' | 'update' | 'delete',
    row: Record<string, unknown>, changes?: Record<string, unknown> | null,
  ): Promise<{ ok: boolean, message?: string, rule?: 'gate' | 'capability' | 'allow' | 'deny' }>
  /**
   * The `@@scope` names declared on a model → the predicate as source text.
   *
   * The published list `$checkWhere` validates a `where: { $scope }` against, so
   * a UI offering scopes and the client refusing one cannot disagree. A schema
   * fact, so every flavor of client answers it identically.
   */
  $scopes(accessor: string): Record<string, string>
  /**
   * Record something in the audit trail that `@@trail(audit)` cannot see for
   * itself — an event that performs no write (a failed login), or one whose
   * write goes through `asSystem()` and so names no actor.
   *
   * The ONE owner of putting a row in the trail. The log model is an ordinary
   * accessor a caller could write directly; two writers with no shared
   * definition is how a second `operation` vocabulary starts drifting.
   *
   * THROWS, where `@@trail(audit)` is fire-and-forget: there the record is a side
   * effect of a write that already succeeded and must not fail it, here the
   * record is what the caller asked for. `actorId` defaults to this client's
   * principal — a system context has none, so state it.
   *
   * `meta` is written as given and nothing redacts it. Never put a password, a
   * token or a key in it.
   */
  $audit(entry: {
    operation: string
    /** The model name (`User`); its accessor or table name is written as the model's. A name that is no model (a dataset, a service) is kept as given. */
    model: string
    field?: string | null
    /** The one row the event is about; left out where it is about none. */
    recordId?: string | number | null
    before?: unknown
    after?: unknown
    actorId?: unknown
    actorType?: string
    /** Who it was done for, where the actor is somebody acting for them. */
    subjectId?: unknown
    meta?: Record<string, unknown>
  }, opts?: { database?: string }): Promise<Record<string, unknown>>
  /**
   * Run every `retention` policy this schema declares, now.
   *
   * The startup pass on demand — and it exists because startup is not a
   * schedule: a process that stays up prunes once, on the day it booted, so a
   * declared `retention 90d` stops being true the day after a deploy
   * (`FJS-521`). Scheduling is the app's, since the clock belongs to the queue
   * (`FJS-D36`) and litestone cannot import it:
   *
   * ```js
   * export default defineJob({
   *   cron: '0 4 * * *',
   *   handler: () => db.asSystem().$retain(),
   * })
   * ```
   *
   * **`asSystem()` only.** It is a DELETE against the base table and applies no
   * gate, no row policy and no `@@softDelete`; every other flavor of client
   * refuses it by name. The cutoff is a rolling instant — the duration back from
   * the moment it runs, `d` a flat 24 hours — with no calendar and no zone.
   */
  $retain(): Promise<RetainResult[]>
  /** **`asSystem()` only** (`FJS-D2363`): it copies every row past every access rule, so every other flavor refuses it by name. */
  $backup(dest: string, opts?: { vacuum?: boolean }): Promise<{ size: number }>
  $walStatus(): { busy: boolean; frames: number; checkpointed: number } | Record<string, { busy: boolean; frames: number; checkpointed: number } | null>
  /** When a database this client opened came out of a backup, the instant the backup holds; otherwise null (`FJS-D665`). */
  $backupStamp(): { takenAt: string } | null
  /** Forget the stamp: what the restore rewound has been settled. */
  $clearBackupStamp(): void
  /** True while every SQLite connection answers; throws when one does not, a closed client included. */
  $ping(): true
  /** Declared tables and columns the opened database does not hold: a model with no table, or a table missing the model's columns. Empty when it holds them all. */
  $schemaGaps(): Promise<{ db: string; model: string; table: string; missing: 'table' | string[] }[]>
  $transaction<T>(fn: (tx: LitestoneClient) => Promise<T>): Promise<T>
  /**
   * Hold an effect outside the database until this context's transaction
   * settles (`FJS-D1873`, `FJS-D2296`): `commit` runs after the outermost
   * COMMIT, `rollback` when the frame it was held in rolls back. Outside a
   * transaction the write is already real and `commit` runs now, its result
   * returned. A side that throws or rejects is logged by `name`, never thrown —
   * the reconcile is the app's. A crash runs neither side.
   */
  $hold(h: HeldEffect): unknown
  /**
   * One ranked list across every `@@fts` model, graded per model before the
   * limit (`FJS-D970`). `models` names accessors and defaults to all of them;
   * one outside `@@fts`, or declaring `@@fts([...], multisearch: false)`
   * (`FJS-D2301`), is refused by name. `_rank` is bm25 on one scale, null
   * for a query of only words too short to index.
   */
  $search(query: string, opts?: { models?: string[]; limit?: number; offset?: number; prefix?: boolean }): Promise<SearchHit[]>
  /**
   * Runs many per-table query() calls in one snapshot transaction and returns
   * a named-result object keyed by the spec's keys.
   *
   * Each entry routes through the per-table query() dispatcher (findMany /
   * aggregate / groupBy depending on shape).
   *
   * Spec keys are either:
   *   - a model accessor name (e.g. `user`, `order`)
   *   - any name + `model: '<accessor>'` to query the same model multiple times
   *
   * Throws if any single query fails — the whole batch rolls back.
   */
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    spec: Record<string, { model?: string; [arg: string]: unknown }>
  ): Promise<T>
  /** **`asSystem()` only** (`FJS-D2363`), as `$detach` is: raw SQL reads an attached file under no access rule. Returns the system client, so it chains. */
  $attach(path: string, alias: string): this
  $detach(alias: string): this
  /**
   * Re-encrypt every key-reversible column with `newKey`, then swap the client's key.
   * **`asSystem()` only** (`FJS-D2363`); every other flavor refuses it by name.
   *
   * Throws BEFORE writing anything if the schema declares a column rotation cannot
   * carry — `@hashed` (one-way) or `@secret(rotate: false)` — naming each one.
   * `orphan` acknowledges them by name; a boolean would let a column added later
   * inherit an acknowledgement made for a different one.
   */
  $rotateKey(newKey: string, opts?: { orphan?: string[] }): Promise<Record<string, { rows: number; fields: number }>>
  /**
   * The plugin storing File columns, or null — installed by the client itself
   * when the schema has one and the app installs none (FJS-D1549). `localRoot`
   * is the directory a local store writes under; `config.publicBase` and
   * `config.signingKey` are read at every resolve, and `verify` checks a
   * local URL's signature (FJS-D1703).
   */
  readonly $files: (LitestonePlugin & {
    readonly localRoot: string | null
    config: { publicBase?: string; signingKey?: string } & Record<string, unknown>
    verify(key: string, signed: { exp?: string; sig?: string }): boolean
  }) | null
  $lock<T>(key: string, fn: () => Promise<T>, opts?: LockOptions): Promise<T>
  $locks: {
    acquire(key: string, opts?: LockOptions): Promise<{ release(): Promise<void>; heartbeat(): Promise<void> }>
    release(key: string, owner?: string): Promise<void>
    isHeld(key: string): Promise<boolean>
    list(): Promise<Array<{ key: string; owner: string | null; expiresAt: string | null }>>
  }
  $tapQuery(fn: (event: QueryEvent) => void): () => void
  $tapEvents(fn: (event: WriteEvent, ctx: LitestoneCtx) => void): () => void
  // `object`, not LitestoneAuth: an index signature refuses any interface
  // declared without one, which is every app's own user type. null unscopes.
  $setAuth(user: object | null): LitestoneClient
  asSystem(): LitestoneClient
  sql: unknown
  [model: string]: unknown
}

/**
 * What `createClient()` answers when no type argument is given. A file made by
 * `litestone types --audience system` augments this with its own client:
 *
 *   declare module '@frontierjs/litestone' {
 *     interface Register { client: GeneratedLitestoneClient }
 *   }
 *
 * and every `createClient()` in the app, `asSystem()` included, then answers it.
 * It is the system audience that registers: the client audience strips
 * `@guarded` and `@secret`, which the server's client reads (FJS-D495).
 */
export interface Register {}

/** The registered client, else the hand-written one whose every table is `unknown`. */
export type RegisteredClient = Register extends { client: infer C } ? C : LitestoneClient

/**
 * The type parameter is how a schema's generated types reach the client an app
 * actually holds when nothing registers them. `LitestoneClient` here is the
 * hand-written shape — every table is `unknown` through its index signature —
 * while `litestone types` emits a `LitestoneClient` of its own with a typed
 * accessor per model:
 *
 *   import type { LitestoneClient as Db } from './db/schema.js'
 *   const db = await createClient<Db>({ … })
 *
 * Nothing checks that the argument matches the schema the client is built
 * from — it cannot, the schema is read at runtime — so the generated file and
 * the `schema:` passed here have to name one .lite (FJS-018).
 */
export declare function createClient<TClient = RegisteredClient>(options: CreateClientOptions): Promise<TClient>

// ─── Parse ────────────────────────────────────────────────────────────────────

export interface ParseResult {
  schema:   LitestoneSchema
  valid:    boolean
  errors:   string[]
  warnings: string[]
  /** `parseFile` only: every file it read, imports included. */
  files?:   string[]
}

export interface LitestoneSchema {
  databases: DatabaseBlock[]
  models:    ModelDef[]
  views:     ViewDef[]
  enums:     EnumDef[]
  functions: FunctionDef[]
  imports:   { path: string }[]
}

export interface DatabaseBlock {
  name:       string
  path:       { kind: 'literal'; value: string } | { kind: 'env'; var: string; default: string | null }
  driver:     'sqlite' | 'jsonl' | 'trail'
  replication: boolean
  retention:  string | null
  maxSize:    string | null
  trailModel:   string | null
  announce:   'inProcess' | 'crossProcess'
  /** `announce` was written, not defaulted — the one-process declaration (`FJS-D851`) */
  announceStated: boolean
}

export interface ModelDef {
  name:       string
  fields:     FieldDef[]
  attributes: ModelAttribute[]
  comments:   string[]
}

export interface FieldDef {
  name:       string
  type:       { kind: string; name: string; array: boolean; optional: boolean }
  attributes: FieldAttribute[]
  comments:   string[]
}

export interface EnumDef {
  name:        string
  values:      { name: string; comments: string[] }[]
  transitions: Record<string, { from: string[]; to: string }> | null
  comments:    string[]
}

export interface ViewDef {
  name:         string
  fields:       FieldDef[]
  sql:          string | null
  materialized: boolean
  refreshOn:    string[]
  db:           string | null
  comments:     string[]
}

export interface FunctionDef {
  name:       string
  params:     { name: string; type: string }[]
  returnType: string
  expr:       string
  comments:   string[]
}

export type ModelAttribute = { kind: string; [key: string]: unknown }
export type FieldAttribute = { kind: string; [key: string]: unknown }

export declare function parse(src: string): ParseResult
export declare function parseFile(path: string): ParseResult

// ─── Migrations ───────────────────────────────────────────────────────────────

export interface MigrationRow {
  file:       string
  state:      'applied' | 'pending' | 'modified' | 'orphaned' | 'skipped'
  applied_at: string | null
  tampered:   boolean
  sql:        string | null
}

export interface ApplyResult {
  applied:  { file: string; ok: boolean; elapsed?: string; error?: string }[]
  pending:  number
  /** `.sql`/`.js` files the name pattern rejected — never applied, always named. */
  skipped:  string[]
  /** True when the directory held candidate files and NONE matched: a refusal, not an empty directory. */
  unmatched?: boolean
  /** True when nothing ran: the history holds a `.js` file (`FJS-D518`), a pending file's DESTRUCTIVE box still says `Accept data loss: no` (`FJS-1784`), or an applied file was edited after it ran (`FJS-3578`). `message` names it. */
  refused?: boolean
  /** The applied files whose text no longer matches the checksum the history recorded. */
  modified?: string[]
  /** The pending files whose loss nobody has accepted in the file. */
  held?:    string[]
  failed?:  string
  error?:   string
  message?: string
}

export interface CreateMigrationResult {
  created:   boolean
  message?:  string
  name?:     string
  filePath?: string
  summary?:  string
  sql?:      string
  /** The columns, or whole tables (`wholeTable`), whose values the file deletes — what its DESTRUCTIVE box names. Empty when nothing is lost. */
  loss?:     { table: string; columns: string[]; renameTo: string | null; wholeTable?: true }[]
}

export interface VerifyResult {
  state:    'in-sync' | 'pending' | 'drift'
  message:  string
  pending?: string[]
  skipped?: string[]
  note?:    string
  diff?:    string
}

/** An object the live database and the schema disagree about in a way the differ cannot name. */
export interface SchemaResidue {
  type:     'table' | 'index' | 'trigger'
  name:     string
  table:    string
  pristine: string | null
  live:     string | null
}

export declare function autoMigrate(db: AnyLitestoneClient, parseResult?: ParseResult, opts?: { pluralize?: boolean; force?: boolean; acceptDataLoss?: boolean; acceptResidue?: boolean }): Record<string, { state: string; applied?: number; sql?: string; reason?: string; residue?: SchemaResidue[] }>
export declare function listMigrationFiles(dir: string): string[]
export declare function unmatchedMigrationFiles(dir: string): string[]
export declare function describeSkipped(skipped: string[]): string

// ─── DDL ──────────────────────────────────────────────────────────────────────

export declare function generateDDL(schema: LitestoneSchema): string
export declare function generateDDLForDatabase(schema: LitestoneSchema, dbName: string): string
export declare function generateTableDDL(model: ModelDef, schema: LitestoneSchema): string
export declare function generateViewDDL(view: ViewDef): string
export declare function generateIndexDDL(model: ModelDef): string
export declare function detectM2MPairs(schema: LitestoneSchema): [string, string][]
export declare function generateJoinTableDDL(a: string, b: string): string

// ─── The principal ────────────────────────────────────────────────────────────

/** The @@auth model, or the one called User. Every caller that needs the person reads this. */
export declare function authModelOf<M extends { name: string; attributes?: { kind: string }[] }>(schema: { models: M[] }): M | null
/** The person a console call runs as — `email`, `username`, `name`, then an all-digit id, or `Model:value`. `tried` names the columns read, so *no row* and *no model* read apart. */
export declare function findPrincipal(sys: unknown, schema: unknown, spec: string): Promise<{ row: Record<string, unknown> | null; model: string | null; needle: string; tried: string[] }>
/** The client accessor a model is reached by — `ServiceAgreement` → `db.serviceAgreement`. The one answer (Invariant 2); a caller never derives its own. */
export declare function modelToAccessor(modelName: string): string
/** Whether a schema declares any access rule, which is what closes whatever declares none (`FJS-D1212`). `db.$declaresAccessRules()` for a caller holding a schema and no client. */
export declare function schemaDeclaresAccessRules(schema: LitestoneSchema): boolean

// ─── Schema diffing ───────────────────────────────────────────────────────────

export declare function introspect(db: unknown): unknown
export declare function buildPristine(db: unknown, parseResult: ParseResult): unknown
export declare function buildPristineForDatabase(db: unknown, parseResult: ParseResult, dbName: string): unknown
export declare function diffSchemas(pristine: unknown, live: unknown, parseResult: ParseResult, dbName?: string, opts?: { pluralize?: boolean }): { hasChanges: boolean; [key: string]: unknown }
export declare function generateMigrationSQL(diff: unknown, parseResult: ParseResult, opts?: { pluralize?: boolean }): string
export declare function summarizeDiff(diff: unknown): string
export declare function splitStatements(sql: string): string[]
export declare function checksum(str: string): string

// ─── Plugin system ────────────────────────────────────────────────────────────

export declare class LitestonePlugin {
  onInit(schema: LitestoneSchema, ctx: LitestoneCtx): void
  onBeforeRead(model: string, args: unknown, ctx: LitestoneCtx): Promise<void>
  onBeforeCreate(model: string, args: unknown, ctx: LitestoneCtx): Promise<void>
  onBeforeUpdate(model: string, args: unknown, ctx: LitestoneCtx): Promise<void>
  onBeforeDelete(model: string, args: unknown, ctx: LitestoneCtx): Promise<void>
  onAfterRead(model: string, rows: unknown[], ctx: LitestoneCtx): Promise<void>
  onWriteResult(model: string, rows: unknown[], ctx: LitestoneCtx): Promise<void>
  onAfterWrite(model: string, operation: string, result: unknown, ctx: LitestoneCtx): Promise<void>
  /** Observer: once per write call, `error` null when it landed. */
  onWriteSettled(model: string, operation: string, args: { data?: unknown; [key: string]: unknown }, error: unknown, ctx: LitestoneCtx): Promise<void>
  onAfterDelete(model: string, rows: unknown[], ctx: LitestoneCtx): Promise<void>
  buildReadFilter(model: string, ctx: LitestoneCtx): Record<string, unknown> | null
}

export declare class PluginRunner {
  constructor(plugins: LitestonePlugin[])
  hasPlugins: boolean
  /** Whether an installed plugin answers onAfterDelete — the inherited empty one does not count. */
  hearsDeletes: boolean
  /** Whether an installed plugin answers onAfterWrite — the inherited empty one does not count. */
  hearsWrites: boolean
  init(schema: LitestoneSchema, ctx: LitestoneCtx): void
}

export declare class AccessDeniedError extends Error {
  code:      'ACCESS_DENIED'
  model:     string | undefined
  operation: string | undefined
  required:  number | undefined
  got:       number | undefined
  /** The author's remedy, when there is one; never part of `message`, which a caller reads. */
  hint?:     string
}


// ─── ExternalRefPlugin ────────────────────────────────────────────────────────

export declare class ExternalRefPlugin extends LitestonePlugin {
  fieldType: string
  constructor(config?: { autoResolve?: boolean; [key: string]: unknown })
  serialize(value: unknown, opts: { field: string; model: string; id: unknown; ctx: LitestoneCtx }): Promise<Record<string, unknown>>
  resolve(ref: Record<string, unknown>, opts: { field: string; model: string; ctx: LitestoneCtx }): Promise<unknown>
  cleanup(ref: Record<string, unknown>, opts: { field: string; model: string; ctx: LitestoneCtx }): Promise<void>
  cacheKey(ref: Record<string, unknown>): string | null
}

// ─── GatePlugin ───────────────────────────────────────────────────────────────

export declare const LEVELS: {
  readonly STRANGER:      0
  readonly VISITOR:       1
  readonly READER:        2
  readonly CREATOR:       3
  readonly USER:          4
  readonly ADMINISTRATOR: 5
  readonly OWNER:         6
  readonly SYSADMIN:      7
  readonly SYSTEM:        8
  readonly LOCKED:        9
}

export type Level = typeof LEVELS[keyof typeof LEVELS]

export interface GateConfig {
  read:   number
  create: number
  update: number
  delete: number
}

export declare class GatePlugin extends LitestonePlugin {
  constructor(opts?: { getLevel?: (user: LitestoneAuth | null, model: string) => number })
}

export declare function parseGateString(str: string): GateConfig
export declare function FrontierGateGetLevel(user: LitestoneAuth | null): Level

// ─── Errors ───────────────────────────────────────────────────────────────────

export declare class ValidationError extends Error {
  errors: Array<{ path: string[]; message: string }>
  /** Present when the refusal came from a `@check` / `@@check`, absent otherwise. */
  model?:      string
  /**
   * The CHECK expression that refused, for whoever wrote it. It is deliberately
   * not in `errors[].message` — SQL under a form control reaches somebody who
   * did not write it, so the sentence a person sees comes from the attribute's
   * own message argument.
   */
  constraint?: string
}

export declare class TransitionViolationError extends Error {
  model:     string
  field:     string
  from:      string
  to:        string
  retryable: false
}

export declare class TransitionConflictError extends Error {
  model:     string
  field:     string
  expected:  string
  to:        string
  retryable: true
}

/** An update on a `@version` model that did not carry the version it read. 400. */
export declare class VersionRequiredError extends Error {
  model:     string
  field:     string
  /** For the app author: what to change. Not shown to a user — `message` is. */
  hint:      string
  status:    400
  retryable: false
}

/** The row moved between the read and the write. 409 — re-read and re-apply. */
export declare class VersionConflictError extends Error {
  model:     string
  field:     string
  expected:  number
  actual:    number
  status:    409
  retryable: true
}

/** A `@monotonic` column written the wrong way. 409 — re-read where the row is; the same write is refused again. */
export declare class MonotonicError extends Error {
  model:     string
  field:     string
  direction: 'up' | 'down'
  data:      { model: string; field: string; direction: 'up' | 'down' }
  status:    409
  retryable: false
}

export declare class TransitionNotFoundError extends Error {
  model:      string
  transition: string
  retryable:  false
}

export declare class TransitionGateError extends Error {
  model:      string
  field:      string
  transition: string
  /** null when the move's `@allow` refused rather than its `@gate` (`FJS-D1025`). */
  required:   number | null
  got:        number | null
  /** true when the move's `@allow` predicate refused this caller on this row. */
  allow:      boolean
  status:     403
  retryable:  false
}

/**
 * A move's `while:` guard failed, or its `unless:` guard held, on the stored
 * row and its one hop (`FJS-D1286`). 409 and not retryable: the record has to
 * change before the move can be made, and no caller or level answers it.
 */
export declare class TransitionGuardError extends Error {
  model:      string
  field:      string
  transition: string
  status:     409
  retryable:  false
}

/**
 * A bulk write named a transitions-typed column. `updateMany` matches rows
 * without reading them, so there is no from-state to grade against
 * `@@transitions` — 400 rather than 403, because the verb is wrong rather than
 * the caller and no level or grant answers it (`FJS-671`).
 */
export declare class BulkTransitionError extends Error {
  model:     string
  field:     string
  status:    400
  retryable: false
}

export declare class LockNotAcquiredError extends Error {
  key:          string
  currentOwner: string | null
  expiresAt:    string | null
  retryable:    true
}

export declare class LockReleasedByOtherError extends Error {
  key:       string
  owner:     string
  retryable: false
}

export declare class LockExpiredError extends Error {
  key:       string
  owner:     string
  retryable: false
}

/**
 * A write named a @unique value a SOFT-DELETED row still holds. The row keeps
 * its unique values — it still exists, and restore() has to be able to bring it
 * back — so the value is released by changing it or by hard-deleting the row,
 * both with `withDeleted: true`.
 */
export declare class SoftDeletedUniqueError extends Error {
  model:     string
  fields:    string[]
  values:    unknown[]
  id:        unknown
  status:    409
  retryable: false
}

/**
 * An update, updateMany, upsert or upsertMany named `@@softDelete`'s column.
 * A row leaves through remove() and comes back through restore(), which grade
 * the delete and update gates and walk the cascade; `asSystem()` is refused too.
 */
export declare class SoftDeleteWriteError extends Error {
  model:     string
  field:     string
  verb:      string
  status:    400
  retryable: false
}

/**
 * A row that is part of a sealed document. `@seals` on a move says the row
 * became a document; `@sealed` on a relation says which children it is made of.
 * After the seal those children may not be created, changed or removed, and the
 * model's own `@immutable` columns freeze.
 *
 * NOT lifted by `asSystem()` — it is the `@immutable` tier, a statement about
 * what the row IS, where the gate and the row policies are statements about who
 * is asking.
 */
export declare class SealedDocumentError extends Error {
  model:     string
  /** The document. Its own name where a frozen COLUMN was refused. */
  parent:    string | null
  parentId:  unknown
  /** The state the document was found at — one of the sealed set. */
  state:     unknown
  /** The `@sealed` relation, where a child row was refused. */
  relation:  string | null
  operation: 'create' | 'update' | 'remove' | 'delete' | 'freeze' | null
  /** The `@immutable` columns the payload named, where `operation` is `freeze`. */
  fields:    string[]
  status:    409
  retryable: false
}

/**
 * An ordinary `@unique` conflict — a LIVE row already holds the value. A 409:
 * nothing broke, and the identical write fails identically until the caller
 * sends a different value. `errors` is the channel a form reads, so the message
 * lands under the control that caused it rather than as "the server broke".
 */
export declare class UniqueConflictError extends Error {
  model:     string
  fields:    string[]
  /** Redacted where the column is `@encrypted`/`@guarded`. A relation key's id is here and not in `message`. */
  values:    unknown[]
  errors:    Array<{ path: string[], message: string }>
  status:    409
  retryable: false
  /** A conditional `@@unique`'s predicate as SQL, for the developer; never in `errors`. */
  constraint?: string
}

/**
 * A refused foreign key (`FJS-D521`). A write naming a parent that does not
 * exist carries `relation`, `field`, `value` and `target`; a delete a Restrict
 * child refuses carries `child`, found through any cascade. Either is absent
 * when the client could not find the culprit.
 */
export declare class ForeignKeyError extends Error {
  model:     string
  relation?: string
  field?:    string | string[]
  value?:    unknown
  target?:   string
  child?:    { model: string, id: unknown }
  errors:    Array<{ path: string[], message: string }>
  status:    422
  retryable: false
}

/**
 * Two rows sharing a `scope`'s key overlap on their `@@exclude` range — graded
 * when the outermost write commits, over every model citing the scope. `id` is
 * the clashing row on `model`, the model the write touched; the other row is
 * named by model and id only, since the caller may not be able to read it.
 */
export declare class OverlapConflictError extends Error {
  model:     string
  id:        unknown
  scope:     string
  key:       unknown
  with:      { model: string, id: unknown } | null
  errors:    Array<{ path: string[], message: string }>
  status:    409
  retryable: false
}

/**
 * A key already holds the rows `@@rate` allows it — graded when the outermost
 * write commits, so the write unit rolls back whole. `retryAt` (ISO) and
 * `retryAfter` (seconds) say when the window reopens; null for a cap with no
 * window.
 */
export declare class RateLimitError extends Error {
  model:      string
  key:        Record<string, unknown>
  max:        number
  per:        string | null
  retryAt:    string | null
  retryAfter: number | null
  errors:     Array<{ path: string[], message: string }>
  status:     409
  retryable:  false
}

/**
 * A row for a key and day its model's `@@retention(…, into:)` has already
 * folded into the rollup. Refused, `asSystem()` included, because the row
 * would count twice beside the total or never once the total is sealed.
 */
export declare class FoldedSpanError extends Error {
  model:     string
  into:      string | null
  /** The folded day, `YYYY-MM-DD` in UTC. */
  day:       string | null
  /** The rollup's key fields of the refused row. */
  key:       Record<string, unknown>
  data:      { model: string, into: string | null, day: string | null, key: Record<string, unknown> }
  status:    409
  retryable: false
}

/**
 * The caller asked this model for something its `.lite` never declared —
 * `search()` below `@@fts`, `restore()` below `@@softDelete`, `transition()`
 * below `@@transitions`, `due()` below `@@commitment`, or an `onlyDeleted`/`onlyTemplates` flag on a model
 * with no such category. A 400: nothing broke, and the identical request will
 * fail the identical way until the schema changes.
 */
export declare class CapabilityNotDeclaredError extends Error {
  model:     string
  /** What was asked for — `'search()'`, `'onlyDeleted'`, … */
  asked:     string
  /** The attribute that would make it legal — `'@@fts'`, `'@@softDelete'`, … */
  requires:  string
  status:    400
  retryable: false
}

// ─── Seeder / Factory ─────────────────────────────────────────────────────────

export interface FactoryRng {
  next(): number
  int(min: number, max: number): number
  pick<T>(arr: T[]): T
  bool(p?: number): boolean
  str(len?: number): string
}

export type FactoryRow       = Record<string, unknown>
export type FactoryOverrides = FactoryRow | ((seq: number, rng: FactoryRng | null) => FactoryRow)

/**
 * `TRow` is what `createOne` answers. `env.factories.user` carries the registered
 * client's `User`, so `me.id` is a string; a hand-built Factory answers a
 * FactoryRow.
 */
export declare class Factory<TRow = FactoryRow> {
  constructor(db: AnyLitestoneClient)

  /** Subclass fields. */
  model: string
  states?: Record<string, FactoryOverrides>
  afterCreate?: (row: FactoryRow, db: AnyLitestoneClient) => void | Promise<void>
  definition(seq: number, rng: FactoryRng | null): FactoryRow

  /** Chain methods — all return a CLONE, never `this`. */
  state(overrides: FactoryOverrides): this
  seed(n: number): this

  /** Run against a different client — the whole wired graph follows. */
  usingDb(db: AnyLitestoneClient): this
  /** Seed past the Data boundary — required for any schema declaring `@@gate`. */
  asSystem(): this
  /** Seed as a specific principal; gates and policies see it. */
  actingAs(user: unknown): this

  /**
   * Auto-create a parent row and inject its PK as `fk` (default `<name>Id`).
   * One parent is shared across a `createMany` unless `{ fresh: true }`.
   */
  withRelation(name: string, factory: Factory<any>, fk?: string | string[], pk?: string | string[], opts?: { fresh?: boolean }): this
  /** Use an existing parent row — no auto-create. */
  for(name: string, row: FactoryRow, fk?: string | string[], pk?: string | string[]): this

  /**
   * Auto-create a parent for every REQUIRED belongsTo the schema declares,
   * recursively. Needs the schema + registry from `makeTestClient({ autoFactories: true })`
   * or `factoryFrom()`. Relation cycles are skipped, not followed.
   */
  withParents(opts?: { depth?: number; optional?: boolean; fresh?: boolean; pins?: Record<string, FactoryRow> }): this

  /** Create hasMany children after the row, FK pointed back at it. */
  has(name: string, count?: number, opts?: {
    factory?:   Factory<any>
    overrides?: FactoryOverrides
    /** Name the FK when the child declares more than one relation to this model. */
    fk?:        string
    pk?:        string
  }): this

  /** Connect implicit many-to-many rows after the row is created. */
  attach(name: string, countOrRows?: number | FactoryRow[], opts?: {
    factory?:   Factory<any>
    overrides?: FactoryOverrides
  }): this

  buildOne(overrides?: FactoryOverrides): FactoryRow
  buildMany(count: number, overrides?: FactoryOverrides): FactoryRow[]
  createOne(overrides?: FactoryOverrides): Promise<TRow>
  createMany(count: number, overrides?: FactoryOverrides): Promise<TRow[]>

  /** Overloaded on the first argument: a number is a count, anything else is overrides. */
  build(overrides?: FactoryOverrides): FactoryRow
  build(count: number, overrides?: FactoryOverrides): FactoryRow[]
  create(overrides?: FactoryOverrides): Promise<TRow>
  create(count: number, overrides?: FactoryOverrides): Promise<TRow[]>

  truncate(): Promise<void>
}

export interface FactorySpec {
  /** Model name as the schema declares it — PascalCase singular. */
  model:        string
  definition:   (seq: number, rng: FactoryRng | null) => FactoryRow
  states?:      Record<string, FactoryOverrides>
  afterCreate?: (row: FactoryRow, db: AnyLitestoneClient) => void | Promise<void>
  [key: string]: unknown
}

/**
 * The Factory without the class ceremony. Returns a CLASS, so it drops straight
 * into `makeTestClient({ factories: { user: UserFactory } })`.
 */
export declare function defineFactory(spec: FactorySpec): new (db: AnyLitestoneClient) => Factory

export declare class Seeder {
  run(db: AnyLitestoneClient): Promise<void>
  /** Seeders that must run before this one. Each class runs at most once per call(). */
  static dependsOn?: Array<new () => Seeder>
  /** Run other seeders, dependencies first. */
  call(db: AnyLitestoneClient, seederClasses: Array<new () => Seeder>): Promise<void>
  once(db: AnyLitestoneClient, key: string, fn: () => Promise<void>): Promise<void>
  /** Un-record a `once()` key so its block runs again; a no-op on a database that never ran one. */
  forget(db: AnyLitestoneClient, key: string): Promise<void>
}

export declare function runSeeder(db: AnyLitestoneClient, SeederClass: new () => Seeder): Promise<void>

export interface LoadRowsOptions {
  /** A column whose value names a row: a repeat in the source is a reject, or the row to upsert. */
  key?:    string
  /** `insert` (default), `upsert` on `key`, or `replace` every stored row in one transaction. */
  mode?:   'insert' | 'upsert' | 'replace'
  /** Run the whole load and roll it back: what WOULD land, exactly. */
  dryRun?: boolean
  /** Values every loaded row carries — which load wrote it, and when. A source naming one is refused. */
  stamp?:  Record<string, unknown>
  /** Rows per write; a refused batch is retried a row at a time. Default 1000. */
  batch?:  number
  /**
   * An optional Json column (`Json?`) that keeps, per row, every header or key
   * naming no column, as it arrived. Without it the schema is frozen and such a
   * name throws before any row (DL L2).
   */
  overflow?: string
}

/** A row set aside, with where it was and why. `reason` never quotes the cell. */
export interface LoadReject {
  /** 0-based position in the source's records. */
  row:    number
  /** 1-based line the record starts on, header included — a text source only. */
  line?:  number
  key:    string | null
  field:  string | null
  reason: string
}

export interface LoadResult {
  /** `added + updated + unchanged`; with `rejects.length`, every input row. */
  loaded:    number
  /** Rows whose key no stored row held — under insert and replace, every row loaded. */
  added:     number
  /** Rows that changed a value of the stored row their key named — under upsert only. */
  updated:   number
  /** Rows whose every value matched the stored row their key named — under upsert only. */
  unchanged: number
  rejects:   LoadReject[]
}

/**
 * Data somebody else wrote — CSV text (tab-separated when the header line holds
 * a tab) or records, as an array or a (async) iterable such as an API's pages —
 * read against the schema row by row. A text
 * cell is parsed as its column's type; a bad one is a reject and the load goes
 * on. A header naming no column, or a required column the file lacks, throws
 * before any row is read. Rows are read as they are written, a `batch` at a time.
 */
export declare function loadRows(
  db:        LitestoneClient,
  modelName: string,
  source:    string | Iterable<Record<string, unknown>> | AsyncIterable<Record<string, unknown>>,
  opts?:     LoadRowsOptions,
): Promise<LoadResult>

export interface LoadFixtureOptions extends LoadRowsOptions {
  /** Write past gates and policies. */
  asSystem?: boolean
}

/**
 * Load authored reference data — a `.json` path, a `.csv` path, or an inline
 * array — through loadRows, throwing on any reject: a fixture is authored, so a
 * row that does not load is a bug.
 */
export declare function loadFixture(
  db:        LitestoneClient,
  modelName: string,
  source:    string | FactoryRow[],
  opts?:     LoadFixtureOptions,
): Promise<LoadResult>

/** RFC-4180 CSV → records of TEXT, `null` for an empty unquoted cell. What a cell means is its column's. */
export declare function parseCsv(text: string): Record<string, string | null>[]

// ─── JSON Schema ──────────────────────────────────────────────────────────────

export interface JsonSchemaOptions {
  format?:            'definitions' | 'flat'
  mode?:              'create' | 'update' | 'full'
  audience?:          'client' | 'system'
  includeTimestamps?: boolean
  includeDeletedAt?:  boolean
  inlineEnums?:       boolean
  /** Top-level document title. No CLI flag reaches this. */
  title?:             string
}

export declare function generateJsonSchema(schema: LitestoneSchema, options?: JsonSchemaOptions): Record<string, unknown>

// ─── TypeScript generation ────────────────────────────────────────────────────

export interface TypegenOptions {
  audience?: 'client' | 'system'
  /** Emit JSDoc comments on fields. */
  includeComments?: boolean
  /**
   * Also emit the module augmentation that carries the row types past the
   * server: with it, `client.service('posts')` in the browser answers the row
   * this schema declares. Named rather than implied — an augmentation names a
   * package, and an app that installed litestone alone must not be given a
   * declaration for one it does not have. With `audience: 'system'` it also
   * types junction's `app.db` and `$.db` as this client.
   */
  augment?: 'junction'
}

export declare function generateTypeScript(schema: LitestoneSchema, options?: TypegenOptions): string

// ─── Tenancy ──────────────────────────────────────────────────────────────────

export interface TenantResolution {
  kind: 'subdomain' | 'header' | 'claim'
  /** Header name, or the field on the principal. Null for subdomain. */
  name: string | null
}

export interface DatabaseTenancy {
  strategy: 'database'
  dir:      string
  registry: string
  maxOpen:  number
  key:      string | null
  resolve:  TenantResolution | null
  /** `place <name> "<dir>"` lines, each dir absolute. A tenant created with `meta.place` lives there. */
  places:   Record<string, string>
  /** `place <name> "<dir>" backup "<dest>"`: where a place's files may be copied, an absolute dir or a url. A place absent here is left out of `backup` and `replicate`. */
  backups:  Record<string, string>
}

export interface RowTenancy {
  strategy: 'row'
  column:   string
  claim:    string
  /** The claim a caller admitted without being a member carries instead of `claim`. */
  admission: string
  /** The claim an operator of the app carries, required by a junction method declared `tenant: false`. */
  platform: string
}

export type ResolvedTenancy = DatabaseTenancy | RowTenancy

/** The schema's `tenancy { }` block, with env vars read and paths resolved. */
export declare function resolveTenancy(
  schema: LitestoneSchema,
  opts?: { schemaPath?: string | null; overrides?: Record<string, unknown> },
): ResolvedTenancy | null

/** The claim name a caller admitted without being a member carries (`FJS-D1100`). */
export declare function tenantAdmission(claim: string): string

/** The claim name an operator of the app carries (`FJS-D2320`). */
export declare function tenantPlatform(claim: string): string

/** Which tenant a request names, per the declared `resolve`. */
export declare function tenantFrom(
  resolution: TenantResolution | null,
  from: { host?: string | null; headers?: Record<string, unknown> | null; principal?: Record<string, unknown> | null },
): string | null

// ─── Tenant registry ──────────────────────────────────────────────────────────

export interface TenantRegistryOptions {
  // Schema — same forms as createClient
  path?:          string
  schema?:        string
  parsed?:        ParseResult
  // Tenant directory — the schema's `tenancy { dir }`, else <schemaDir>/tenants
  dir?:           string
  // Registry db — the schema's `tenancy { registry }`, else <schemaDir>/tenants-registry.db
  registry?:      string
  maxOpen?:       number
  // String key or per-tenant function
  encryptionKey?: string | ((tenantId: string) => string | Promise<string>)
  migrationsDir?: string
  // ':memory:' — all tenant DBs in-memory (testing only)
  databases?:     ':memory:'
  // Forwarded to every createClient() call
  clientOptions?: Omit<CreateClientOptions, 'path' | 'schema' | 'parsed' | 'db' | 'encryptionKey'>
}

/**
 * Whether this process serves a read-only copy: FRONTIER_READ_ONLY_COPY=<as-of ISO time>,
 * set by Outpost. Null when unset; throws on a value that is not an ISO time, so a
 * malformed one refuses boot rather than serving writable (`FJS-D1996`).
 */
export declare function readOnlyCopy(env?: Record<string, string | undefined>): { asOf: Date } | null

export declare function createTenantRegistry(options: TenantRegistryOptions): Promise<{
  /** The parsed schema every tenant is built from — declarations only, no connection. */
  readonly schema: ParseResult['schema']
  get(id: string): Promise<LitestoneClient>
  create(id: string, meta?: Record<string, unknown>): Promise<void>
  delete(id: string): Promise<void>
  exists(id: string): boolean
  /** The tenant's file, in the directory of the place it was created in. */
  pathOf(id: string): string
  list(): string[]
  meta:  Map<string, Record<string, unknown>>
  migrate(opts?: { only?: string[]; concurrency?: number }): Promise<{ tenants: number; migrations: number; failed: Array<{ tenantId: string; error: string }> }>
  query<T>(fn: (db: LitestoneClient) => Promise<T>): Promise<Record<string, T>>
  close(): void
}>

// ─── Introspect ───────────────────────────────────────────────────────────────

export declare function generateLiteSchema(db: unknown, opts?: { camelCase?: boolean; database?: string | null }): string

// ─── Retention ────────────────────────────────────────────────────────────────

/** Answers milliseconds. `what` names the caller in the error message. */
export declare function parseDuration(str: string, what?: string): number
export declare function parseSize(str: string): number

/** One row per model in a retained database. */
export interface RetentionResult {
  model:    string
  /** The table, or for a jsonl database the file. */
  table:    string
  removed:  number
  error?:   string
  /** Why the model was not swept: it has no `createdAt DateTime`, so the window does not apply to it. */
  skipped?: string
}

/**
 * One row of `$retain()`: a RetentionResult and which database it swept. A
 * schema with two retained databases answers a row per model in each, so the
 * model name alone does not say which policy removed what.
 */
export interface RetainResult extends RetentionResult {
  database: string
  driver:   'sqlite' | 'jsonl' | 'trail'
}

// Both of these were declared with the wrong arity — `runSqliteRetention(db,
// retention)` against an implementation taking three arguments, so a caller
// reaching for the export wrote a call that swept nothing (`FJS-521`). Prefer
// `db.asSystem().$retain()`, which resolves every declared policy for you.
// `now` is the same option `createClient` takes and defaults to the wall clock;
// the client threads its own through, so a sweep measures from the clock a test
// froze rather than from today (`FJS-531`).
// A sweep is batches that yield to the event loop between them, so it resolves
// rather than returns; `batches` caps how many each table takes.
export declare function runSqliteRetention(
  db: unknown, models: unknown[], retention: string | null,
  opts?: {
    pluralize?:   boolean
    now?:         (() => Date | string | number) | Date | string | number
    hears?:       (model: string) => boolean
    onRemoved?:   (model: string, rows: Record<string, unknown>[], doomed: unknown) => Promise<void> | void
    doomedUnder?: (model: string, rows: Record<string, unknown>[]) => unknown
    batches?:     number
    stopped?:     () => boolean
  },
): Promise<RetentionResult[]>
export declare function compactJsonl(
  path: string, model: unknown, retention?: string | null, maxSize?: string | null,
  now?: (() => Date | string | number) | Date | string | number,
): { removed: number; remaining: number; reason: string } | null
