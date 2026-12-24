// migrations.js — migration file management + apply/status/verify
//
// Commands:
//   create(db, parseResult, label, dir)  → generate + write migrations/TIMESTAMP_label.sql
//   apply(db, dir)                       → apply all pending migration files in order
//   migrationStatus(db, dir)             → show applied + pending migrations
//   verify(db, parseResult, dir)         → check live db against pristine schema

// `#host` and not `fs`, which is the seam `FJS-D305` rests on: this module is
// in the browser client's import graph, and a bare `fs` there is a module a
// bundler replaces with something that throws on the first property ACCESS —
// so merely importing this file took the whole local database down, and the
// page said only that it had fallen back to the list cache (`FJS-1179`). The
// browser half answers `existsSync` with false, which is the true answer for a
// device that has no migrations directory.
import { readFileSync, writeFileSync, readdirSync, mkdirSync, existsSync } from '#host'
import { basename, resolve, join } from 'path'
import { slug } from '@frontierjs/toolbelt/inflect'
import { openDatabase } from './engine.js'
import {
  introspect, buildPristineForDatabase, diffSchemas,
  generateMigrationSQL, summarizeDiff, checksum, tableShape, splitStatements, normalizeTableDdl, normalizeDdl,
} from './migrate.js'
import { quoteIdent } from './query.js'
import { derivedOnce } from './schema-maps.js'
import { resolveOperations, checkAgainstHistory, renameStatements, carryStatements, describeOperation, guessRenames, trailOperations } from './operations.js'
import { generateDDLForDatabase, schemaForDatabase, detectM2MPairs, generateJoinTableDDL, planEdgeStorage, generateEdgeSideTableDDL } from './ddl.js'

// The copy an app's boot takes before it calls apply().
export { copyBeforeMigrating, declaredDatabasePaths, preMigrateDir, PRE_MIGRATE_KEEP } from './pre-migrate.js'

// ─── Constants ────────────────────────────────────────────────────────────────

const MIGRATIONS_TABLE = `_litestone_migrations`
const JOURNAL          = quoteIdent(MIGRATIONS_TABLE)
const MIGRATION_FILE   = /^(\d{14})_([a-z0-9_]+)\.(sql|js)$/
// Anything that was plausibly meant to be a migration. Only used to report what
// MIGRATION_FILE rejected — never to widen what runs.
const MIGRATION_CANDIDATE = /\.(sql|js)$/

// `apply`, `status` and `verify` run against ONE database's SQLite handle, since
// a client holds several and the caller must say which. `autoMigrate` beside
// them takes the client, so a client handed here is the likeliest mistake and
// would otherwise die in a query as `"run" is not a table in this schema`.
function requireRawHandle(db, fn) {
  if (db?.$rawDbs !== undefined) {
    throw new Error(
      `${fn}() takes a SQLite handle, not a Litestone client. ` +
      `Pass db.$rawDbs.main (or the named database's handle); autoMigrate() is the one that takes the client.`)
  }
}

// ─── Tracking table ───────────────────────────────────────────────────────────

function ensureTrackingTable(db) {
  db.run(`
    CREATE TABLE IF NOT EXISTS "${MIGRATIONS_TABLE}" (
      id          INTEGER PRIMARY KEY,
      name        TEXT    NOT NULL UNIQUE,
      applied_at  TEXT    NOT NULL,
      checksum    TEXT    NOT NULL,
      class       TEXT,
      accepted_at TEXT
    )
  `)
  // A journal an older Litestone wrote lacks these, and a read-only handle
  // cannot add them: its rows read as `unknown`, which is the safe answer.
  const has = new Set(db.query(`PRAGMA table_info(${JOURNAL})`).all().map(c => c.name))
  for (const column of ['class', 'accepted_at']) {
    if (has.has(column)) continue
    try { db.run(`ALTER TABLE ${JOURNAL} ADD COLUMN ${quoteIdent(column)} TEXT`) }
    catch (e) { if (!/duplicate column|readonly/i.test(e.message)) throw e }
  }
}

const hasJournal = (db) =>
  !!db.query(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(MIGRATIONS_TABLE)

export function appliedMigrations(db) {
  ensureTrackingTable(db)
  return db
    .query(`SELECT * FROM "${MIGRATIONS_TABLE}" ORDER BY name`)
    .all()
}

function recordMigration(db, name, sql) {
  ensureTrackingTable(db)
  db.query(`
    INSERT INTO "${MIGRATIONS_TABLE}" (name, applied_at, checksum, class)
    VALUES (?, ?, ?, ?)
  `).run(name, new Date().toISOString(), sql ? checksum(sql) : 'js-migration', stampedClass(sql))
}

// ─── Migration class ──────────────────────────────────────────────────────────
// Whether the release before a migration can still serve the database after it,
// in `classifyPivot`'s words (`FJS-D2041`). An older image cannot classify a file
// it does not hold, so the class is graded when the file is written, where the
// diff is in hand, and the journal row carries it.

const CLASS_LINE = /^--\s*Class:\s*(expand|contract|unknown)\s*$/

// Only the comment block before the first statement counts: a statement's own
// text can hold a line that reads like a stamp.
function stampedClass(sql) {
  for (const line of (sql ?? '').split('\n')) {
    const text = line.trim()
    if (text && !text.startsWith('--')) return null
    const hit = CLASS_LINE.exec(text)
    if (hit) return hit[1]
  }
  return null
}

const CLASS_RANK = { expand: 0, unknown: 1, contract: 2 }
const worseClass = (a, b) => CLASS_RANK[b] > CLASS_RANK[a] ? b : a

const columnChangeClass = ({ field, to }) => {
  if (field === 'default') return to === null ? 'unknown' : 'expand'
  return 'contract'
}

function tableDiffClass(t) {
  const required = (c) => !c.pk && !c.generated && c.notnull && c.default === null
  let grade = 'expand'
  if (t.cols.dropped.length || t.blockedAdds.length || t.cols.added.some(required)) grade = 'contract'
  for (const col of t.cols.modified)
    for (const change of col.changes) grade = worseClass(grade, columnChangeClass(change))
  if (t.indexes.added.some(i => i.unique) || t.uniques.added.length) grade = worseClass(grade, 'contract')
  if (t.fkChanged || t.strictChanged || t.autoincrementChanged || t.checksChanged || t.scalesChanged) grade = worseClass(grade, 'unknown')
  return grade
}

// What a trigger, an FTS index or a search index does to a table the diff is
// adding is part of adding it. On a table that already exists nothing here can
// say what an older release's writes will do, so only `unknown` is honest.
function derivedObjectsClass(diff) {
  const fresh = new Set((diff.newTables ?? []).map(t => t.name ?? t))
  const onFresh = (o) => fresh.has(o.table)
  const touched = (diff.changedViews?.length ?? 0) + (diff.droppedTriggers?.length ?? 0)
    + (diff.droppedFts?.length ?? 0) + (diff.searchBackfills?.length ?? 0)
  const unsettled = touched > 0 || diff.droppedSearch
    || (diff.changedTriggers ?? []).some(o => !onFresh(o))
    || (diff.changedFts ?? []).some(o => !onFresh(o))
  return unsettled ? 'unknown' : 'expand'
}

function migrationClass(diff, operations) {
  if (operations.length || diff.droppedTables?.length) return 'contract'
  let grade = derivedObjectsClass(diff)
  for (const t of diff.tableDiffs ?? []) grade = worseClass(grade, tableDiffClass(t))
  return grade
}

// ─── What a rebuild was planned from ──────────────────────────────────────────
// A rebuild copies the columns its author's branch knew. Merged beside a branch
// that added one, it runs over a table holding a column it does not name, and
// the values go with the old table in silence (`FJS-4951`). So `create` writes
// each table a file rebuilds or drops into its header, and every replay compares.
// A file with no such line was written by hand or before the stamp, and passes.

const PLANNED_FROM = /^--\s*"(.+)" ([0-9a-f]{16}) \((.*)\)$/

const plannedLine = (table, shape) => `--   ${quoteIdent(table)} ${shape.digest} (${shape.columns.join(', ')})`

function plannedFrom(filePath) {
  const out = []
  for (const line of loadMigrationSql(filePath).sql.split('\n')) {
    const text = line.trim()
    if (text && !text.startsWith('--')) break
    const hit = PLANNED_FROM.exec(text)
    if (hit) out.push({ table: hit[1], digest: hit[2], columns: hit[3].split(', ') })
  }
  return out
}

// The first table `file` rebuilds or drops that is not, in `db`, what it was
// planned from.
function staleStart(db, filePath) {
  for (const { table, digest, columns } of plannedFrom(filePath)) {
    const now = tableShape(db, table)
    if (now?.digest === digest) continue
    const known = new Set(columns.map(c => c.toLowerCase()))
    return {
      ok: false, reason: 'stale-start', file: basename(filePath), table, schema: null,
      unknownTo: (now?.columns ?? []).filter(c => !known.has(c.toLowerCase())),
      line: now && plannedLine(table, now),
    }
  }
  return null
}

function staleRefusal({ file, table, unknownTo, line }) {
  const change = unknownTo.length
    ? `another migration has since added ${unknownTo.join(', ')}, whose values it would delete`
    : line ? `another migration has since changed that table, which it would undo`
    : `there is no such table where it runs`
  return `${file} rebuilds or drops ${quoteIdent(table)} as it was when the file was written, and ${change}. ` +
    `Delete ${file} and run \`litestone migrate create\` again, which plans it over every migration here. ` +
    `If a database you keep has already run it, delete and recreate the migration it clashes with instead` +
    (line ? `. If you correct the file by hand, its header line becomes: ${line}` : '')
}

// ─── Naming a new migration ───────────────────────────────────────────────────
//
// Filename order IS apply order — `listMigrationFiles` sorts, and nothing else
// records when a file was written. The clock is second-granular, so two
// migrations created inside one second break that in two ways, both silent:
//
//   same label  — the second `writeFileSync` overwrites the first, and the
//                 change that was in it is simply gone
//   different   — they sort by LABEL, so `evolve` applies before `initial` and
//                 a migration runs against a table its predecessor creates
//
// Neither is hypothetical: `migrate create` twice in a script, a test that
// seeds and then evolves, a multi-database create loop. The fix is to name a
// migration after every one already in the directory rather than after the
// clock alone — the timestamp still says roughly when, and now also says after
// what.

const STAMP = /^(\d{14})_/

// UTC, and it is not a formatting preference: the stamp IS the apply order, and
// a local reading makes that order a fact about where each author sits. At one
// instant this answered 20260919103333 in Los Angeles, 20260919173333 in UTC,
// 20260919193333 in Berlin and 20260920053333 in Auckland — nineteen hours and
// a date boundary — so a migration written in Los Angeles up to nineteen hours
// AFTER one written in Auckland sorts, and applies, before it.
//
// The guard below sees only the files on THIS checkout, so it cannot catch the
// shape that actually bites: two branches, each internally ordered, merged.
function formatStamp(d) {
  const pad = n => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth()+1)}${pad(d.getUTCDate())}` +
         `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
}

// A stamp a person wrote by hand may not be a real clock reading (`99999999999999`
// is a legal filename and sorts last on purpose). Add the second numerically
// when it cannot be read as a date, so an unparseable stamp still yields a name
// that sorts after it.
//
// `Date.UTC` here has to move WITH `formatStamp` above rather than after it:
// building a local date and reading it back as UTC shifts the stamp by the
// offset, so east of Greenwich the bump goes BACKWARDS — from `20260615120000`
// in Auckland it answered `20260615000001` — and the guard on the next line
// then falls through to the numeric branch, which exists for a stamp that is
// not a clock reading at all.
function bumpStamp(ts) {
  const y = +ts.slice(0, 4), mo = +ts.slice(4, 6), d = +ts.slice(6, 8)
  const h = +ts.slice(8, 10), mi = +ts.slice(10, 12), s = +ts.slice(12, 14)
  const date = new Date(Date.UTC(y, mo - 1, d, h, mi, s + 1))
  if (!Number.isNaN(date.getTime()) && formatStamp(date) > ts) return formatStamp(date)
  return String(BigInt(ts) + 1n).padStart(14, '0')
}

function timestamp() {
  return formatStamp(new Date())
}

export function nextMigrationName(dir, label, ext = 'sql') {
  const abs   = resolve(dir)
  // `_` rather than the kit's default: this is a filename segment, and the
  // stamp it sits behind is already separated by one.
  const seg   = slug(label, { sep: '_' })
  const files = listMigrationFiles(abs)
  const last  = files.length ? files[files.length - 1].match(STAMP)?.[1] : null

  let ts = timestamp()
  if (last && ts <= last) ts = bumpStamp(last)
  // A directory can hold a file per label at one stamp; keep stepping until the
  // name is free rather than overwriting somebody's migration.
  while (existsSync(join(abs, `${ts}_${seg}.${ext}`))) ts = bumpStamp(ts)

  return `${ts}_${seg}.${ext}`
}

export function listMigrationFiles(dir) {
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter(f => MIGRATION_FILE.test(f))
    .sort()
}

// A `.sql`/`.js` file in the directory that MIGRATION_FILE does not match. The
// ordering guarantee comes from the 14-digit timestamp, so the pattern cannot be
// loosened — but a file it rejects has to be named, because the alternative is
// `apply()` reading "none matched" as "there are none" and a fresh deploy
// starting against an empty database while reporting success.
export function unmatchedMigrationFiles(dir) {
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter(f => MIGRATION_CANDIDATE.test(f) && !MIGRATION_FILE.test(f))
    .sort()
}

// One sentence, so apply/status/verify and the CLI all say the same thing about
// the same directory.
export function describeSkipped(skipped) {
  if (skipped.length === 0) return ''
  return `${skipped.length} file(s) skipped — a migration is named ` +
         `<14-digit timestamp>_<lower_snake_label>.sql|.js: ${skipped.join(', ')}`
}

// ─── SHADOW ───────────────────────────────────────────────────────────────────
//
// A fresh in-memory database with the migration HISTORY replayed into it, then
// introspected. It is what the files say the schema is, which is a different
// fact from what the live database holds and from what `schema.lite` declares —
// and until `FJS-D123` litestone could only compare the last two.
//
// One comparison was doing two jobs and doing neither: `create()` diffed the
// schema against the LIVE database, so a database developed with `db push`
// already matched and `migrate create` answered *already in sync — no migration
// needed*. The deploy then refused, correctly, and told the developer to run the
// command that had just declined to write anything. A closed loop with no way
// out from inside the tool (`FJS-388`).
//
// With the shadow there are two questions and two answers:
//
//   schema  <-> shadow  — what migration is missing        (create, the guard)
//   shadow  <-> live    — has somebody changed the db      (drift)
//
// Cheap: `create()` already opened a `:memory:` database to build a pristine
// one out of the schema, so this is the same move seeded from the files.
//
// **A `.js` file in the history is refused, never skipped** (`FJS-D518`). A
// data change is not a migration: a `.js` file could change the schema through
// `sys.sql` and cannot be replayed, so skipping it would answer a confident diff
// over a shadow missing part of its history. Callers are handed the files named
// and refuse with them.

// `after` is statements run once the files have been, as the file about to be
// written will run them. `create` asks the question *what is still missing once
// the operations I was given have happened*, and SQLite's own RENAME COLUMN is
// what carries a column's indexes, constraints and views to its new name.
export function buildShadow(dir = './migrations', only = null, after = []) {
  const files = listMigrationFiles(dir).filter(f => !only || only.has(f))
  return replay(dir, files, { after })
}

// The files in the order given. `before` sees the database ahead of each file and
// may answer a refusal; by default every file is graded against what it was
// planned from, so no caller can plan over a history that loses a column.
function replay(dir, files, { before = staleStart, after = [], read = introspect } = {}) {
  const js = files.filter(f => f.endsWith('.js'))
  if (js.length) return { ok: false, reason: 'js-migrations', files: js, schema: null }

  const db = openDatabase(':memory:')
  try {
    for (const file of files) {
      const filePath = join(resolve(dir), file)
      const refusal  = before(db, filePath)
      if (refusal) return refusal
      for (const stmt of migrationStatements(filePath)) {
        try { db.run(stmt + ';') }
        catch (e) {
          return { ok: false, reason: 'replay-failed', file, error: e.message, schema: null }
        }
      }
    }
    for (const stmt of after) {
      try { db.run(stmt) }
      catch (e) {
        return { ok: false, reason: 'replay-failed', file: 'the requested operations', error: e.message, schema: null }
      }
    }
    return { ok: true, schema: read(db), files }
  } finally {
    db.close()
  }
}

// tenants.migrate() asks this once per tenant over one directory, so the last
// answer is kept.
let lastOrder = null
function replayPending(dir, recorded, pending) {
  const order = [...recorded, ...pending]
  const key   = JSON.stringify([resolve(dir), recorded.length, order.map(f => [f, migrationChecksum(join(resolve(dir), f))])])
  if (lastOrder?.key === key) return lastOrder.answer

  const tables  = new Set(pending.flatMap(f => plannedFrom(join(resolve(dir), f)).map(p => p.table)))
  const columns = new Map()
  const result  = replay(dir, order, {
    read: () => null,
    before: (db, filePath) => {
      const file = basename(filePath)
      if (file === pending[0])
        for (const t of tables) columns.set(t, tableShape(db, t)?.columns)
      // What already ran is past refusing.
      return pending.includes(file) ? staleStart(db, filePath) : null
    },
  })
  lastOrder = { key, answer: { result, columns } }
  return lastOrder.answer
}

/**
 * The refusal `apply` owes the pending files of a database that has run
 * `applied` (names, in the order they ran), or null. The order is the database's
 * and not the directory's: a branch merged late runs its older file last.
 *
 * `live`, where there is one, is read for a column no migration added.
 */
export function stalePending(dir, applied, live = null) {
  const files    = listMigrationFiles(dir)
  const present  = new Set(files)
  const ran      = new Set(applied)
  const pending  = files.filter(f => !ran.has(f))
  const stamped  = pending.filter(f => plannedFrom(join(resolve(dir), f)).length)
  if (!stamped.length || files.some(f => f.endsWith('.js'))) return null

  const { result, columns } = replayPending(dir, applied.filter(f => present.has(f)), pending)
  if (!result.ok) return { file: result.file, reason: result.reason, message: shadowRefusal(result) }

  for (const file of live ? stamped : []) {
    for (const { table } of plannedFrom(join(resolve(dir), file))) {
      const known  = columns.get(table)
      const extras = known ? (tableShape(live, table)?.columns ?? []).filter(c => !known.some(k => k.toLowerCase() === c.toLowerCase())) : []
      if (extras.length) return {
        file, reason: 'stale-start',
        message: `${file} rebuilds or drops ${quoteIdent(table)}, and this database holds ${extras.map(c => `${table}.${c}`).join(', ')}, ` +
          `which no migration here added, so its values would be deleted. Declare it in the schema and create that migration ` +
          `before this one, or drop the column from the database if it is not wanted`,
      }
    }
  }
  return null
}

const appliedInOrder = applied => [...applied].sort((a, b) => a.id - b.id).map(m => m.name)

// What the history does NOT build that the schema declares — the deploy's
// question, asked of the repo alone. No database, no container, no network, so
// `fli deploy:doctor`, `fli check` and CI can ask it before an image is built
// and `migrate apply` can ask it again at container start (`FJS-D123` section 6).
//
// `{ ok }` when the history builds the declared schema, `{ pending }` with a
// summary when it does not, `{ unknown }` when the shadow could not be built —
// reported rather than folded into either, since *I cannot tell* is not *it is
// fine*.

export function historyGap(parseResult, dir = './migrations', { pluralize = false, dbName = 'main' } = {}) {
  const shadow = buildShadow(dir)
  // `ok` is deliberately absent here: *I cannot tell* is a third answer, and a
  // caller reading `.ok` on it would fold it into one of the other two.
  if (!shadow.ok) return { unknown: true, reason: shadow.reason, file: shadow.file, error: shadow.error, files: shadow.files, message: shadowRefusal(shadow) }

  const pristineDb = openDatabase(':memory:')
  let pristine
  try {
    pristine = buildPristineForDatabase(pristineDb, parseResult, dbName)
  } finally {
    pristineDb.close()
  }

  const diff = diffSchemas(pristine, shadow.schema, parseResult, dbName, { pluralize })
  if (!diff.hasChanges) return { ok: true, files: shadow.files }
  return { ok: false, pending: true, diff, summary: summarizeDiff(diff), files: shadow.files }
}

// ─── DRIFT + BASELINE ─────────────────────────────────────────────────────────
//
// The second of the shadow's two comparisons: shadow <-> live. *Has this
// database got what the files build?* Not the same question as *does the
// history build the schema* — one is about the database in front of you, the
// other about the repo — and conflating them is the defect `FJS-D123` closes.

//
// `appliedOnly` compares against the files this database RECORDS as applied,
// and returns the rest as `pending`. Without it a fresh clone — every file
// pending, no tables — reads as drift, and a database behind its history is
// refused with the advice for one ahead of it (`FJS-1455`). Baseline keeps the
// whole history: it is about to record every file as applied.

export function driftAgainstLive(rawDb, parseResult, dir = './migrations', { pluralize = false, dbName = 'main', appliedOnly = false } = {}) {
  const applied = appliedOnly ? new Set(appliedMigrations(rawDb).map(m => m.name)) : null
  const shadow  = buildShadow(dir, applied)
  if (!shadow.ok) return { unknown: true, reason: shadow.reason, file: shadow.file, error: shadow.error, files: shadow.files, message: shadowRefusal(shadow) }

  const pending = applied ? listMigrationFiles(dir).filter(f => !applied.has(f)) : []
  const diff = diffSchemas(shadow.schema, introspect(rawDb), parseResult, dbName, { pluralize })
  return diff.hasChanges
    ? { ok: false, drifted: true, diff, summary: summarizeDiff(diff), files: shadow.files, pending }
    : { ok: true, files: shadow.files, pending }
}

// Record migration files as applied WITHOUT running them.
//
// The way out for a database that is already correct and has no history to say
// so — every app developed through `db push`, and the developer's own database
// the moment `migrate create` writes the delta they had already pushed (an
// `ALTER TABLE ADD COLUMN` is not idempotent, so replaying it there fails with
// `duplicate column name`). Prisma calls this baselining and reaches it through
// `migrate resolve --applied`; the need is the same and so is the shape.
//
// **It refuses to record a lie.** Baselining says *this database already holds
// what these files build*, so that claim is CHECKED against the database first:
// anything the shadow builds and the live database lacks is named and nothing
// is written. Without that, one wrong baseline is a database that reports a
// complete history and is missing a column, which is the exact failure this
// ruling exists to make impossible.

export function baseline(rawDb, parseResult, dir = './migrations', { pluralize = false, dbName = 'main', through = null } = {}) {
  const shadow = buildShadow(dir)
  if (!shadow.ok) return { ok: false, blocked: true, message: shadowRefusal(shadow) }
  if (!shadow.files.length) return { ok: false, message: 'there are no migration files to baseline' }

  const applied = new Set(appliedMigrations(rawDb).map(m => m.name))
  let   pending = shadow.files.filter(f => !applied.has(f))

  // `through` states how far the database is ahead: the files up to and
  // including it, not the ones written after (`FJS-4000`). Without it, a pushed
  // file followed by one nothing has run can be neither applied (the pushed
  // file replays over its own columns) nor baselined (the unrun file makes the
  // whole claim false).
  if (through) {
    const named = shadow.files.filter(f => f === through || f.startsWith(through))
    if (named.length !== 1) return {
      ok: false,
      message: named.length
        ? `"${through}" names ${named.length} migration files (${named.join(', ')}) — give the whole file name`
        : `there is no migration file "${through}" in ${dir}`,
    }
    pending = pending.filter(f => f <= named[0])
  }
  if (!pending.length) return { ok: true, recorded: [], message: 'every migration is already recorded as applied' }

  // The claim being recorded, checked before it is recorded: the files already
  // recorded plus the ones about to be, against the database.
  const claim = buildShadow(dir, new Set([...applied, ...pending]))
  if (!claim.ok) return { ok: false, blocked: true, message: shadowRefusal(claim) }
  const diff = diffSchemas(claim.schema, introspect(rawDb), parseResult, dbName, { pluralize })
  if (diff.hasChanges) return {
    ok: false, blocked: true, diff, summary: summarizeDiff(diff),
    message: 'this database does not hold what those migrations build, so recording them as applied would record a lie',
  }

  const recorded = []
  for (const file of pending) {
    const sql = file.endsWith('.js') ? null : loadMigrationSql(join(resolve(dir), file)).sql
    recordMigration(rawDb, file, sql)
    recorded.push(file)
  }
  return { ok: true, recorded }
}

// ─── CREATE ───────────────────────────────────────────────────────────────────
// Diffs schema.lite (via pristine in-memory db) against live db.
// Writes a new timestamped migration file if there are changes.

export function create(db, parseResult, label = 'migration', dir = './migrations', { pluralize = false, operations = [] } = {}) {
  return createAgainstHistory(parseResult, 'main', label, dir, { pluralize, operations })
}

// The comparison `create` and `renameCandidates` both need: the declared schema
// against the history as it stands AFTER the given operations. A rename is
// therefore not a special case of the diff — it is a statement that has already
// happened by the time the diff is read, so the rebuild that follows has nothing
// to drop and the column's values never leave the table.
function planAgainstHistory(parseResult, dbName, dir, { pluralize = false, operations = [] } = {}) {
  const resolved = resolveOperations(parseResult, dbName, operations, { pluralize })
  if (!resolved.ok) return { created: false, blocked: true, message: resolved.message }
  const ops = resolved.ops

  let shadow = buildShadow(dir)
  if (!shadow.ok) return { created: false, blocked: true, message: shadowRefusal(shadow) }
  if (ops.length) {
    const refusal = checkAgainstHistory(ops, shadow.schema)
    if (refusal) return { created: false, blocked: true, message: refusal }
    shadow = buildShadow(dir, null, renameStatements(ops))
    if (!shadow.ok) return { created: false, blocked: true, message: shadowRefusal(shadow) }
  }

  const pristineDb = openDatabase(':memory:')
  let pristineSchema
  try {
    pristineSchema = buildPristineForDatabase(pristineDb, parseResult, dbName)
  } finally {
    pristineDb.close()
  }

  const diffResult = diffSchemas(pristineSchema, shadow.schema, parseResult, dbName, { pluralize })
  const trail = trailOperations(diffResult, parseResult, dbName, { pluralize, ops })
  return { blocked: false, diffResult, ops: [...ops, ...trail], files: shadow.files }
}

/**
 * The renames `migrate create` would ask about: a column the history has that
 * the schema no longer declares, beside one the schema declares that the
 * history lacks, of the same type. A guess, so it is only ever put as a
 * question (see `askRenames`).
 */
export function renameCandidates(parseResult, dir = './migrations', { dbName = 'main', pluralize = false, operations = [] } = {}) {
  const planned = planAgainstHistory(parseResult, dbName, dir, { pluralize, operations })
  if (planned.blocked) return []
  return guessRenames(planned.diffResult.tableDiffs, parseResult, { pluralize, ops: planned.ops })
}

// The body both create() and createForDatabase() run.
//
// It diffs the declared schema against the SHADOW — what the migration files
// build — and not against the live database (`FJS-D123`). The live database is
// where the developer has been working, so with `db push` it already matches
// the schema and the old comparison answered *nothing to write* precisely when
// a migration was most needed. The files are what a deploy replays, so the
// files are what the question has to be asked of.
//
// The live database is therefore not consulted here at all, which is what makes
// `migrate create` answerable with no database — and is why the same walk can
// run in `fli check` and before an image is built.
function createAgainstHistory(parseResult, dbName, label, dir, { pluralize = false, operations = [] } = {}) {
  const planned = planAgainstHistory(parseResult, dbName, dir, { pluralize, operations })
  if (planned.blocked) return planned
  const { diffResult, ops } = planned

  if (!diffResult.hasChanges && !ops.length) return {
    created: false,
    message: planned.files.length
      ? 'the migration history already builds the schema — no migration needed'
      : 'the schema declares nothing to build — no migration needed',
  }

  const sql     = generateMigrationSQL(diffResult, parseResult, {
    pluralize, first: renameStatements(ops), backfills: ops.filter(o => o.op === 'backfill'), carry: carryStatements(ops),
  })
  const name    = nextMigrationName(dir, label)
  const diffSummary = diffResult.hasChanges ? summarizeDiff(diffResult) : ''
  const summary = [...ops.map(o => `  ~ ${o.table}  ${describeOperation(o)}`), diffSummary].filter(Boolean).join('\n')

  // A dropped column is one line of the diff summary, sitting among the adds
  // and the index changes, and it is the only line that destroys something. The
  // file IS the review step here — that is the whole difference between this
  // and `autoMigrate`, which refuses outright — so the review is owed a banner
  // it cannot skim past rather than a `- col body` at the same weight as
  // everything else (`FJS-641`).
  //
  // A banner alone was a review nobody had to hold: `migrate dev` created the
  // file and applied it in one call, so a rename deleted 3 of 3 values with exit
  // 0 (`FJS-1784`). The box therefore ends in the answer apply reads, and it is
  // written `no` — accepting is an act on the file after it exists, and the file
  // is what a deploy replays, so a flag on any command could not carry it there.
  const loss   = carriedOff(describeDataLoss(diffResult), ops)
  const rename = loss.find(l => l.renameTo)
  const guess  = guessRenames(diffResult.tableDiffs, parseResult, { pluralize, ops })[0]
  const banner = loss.length ? [
    `-- ╔${'═'.repeat(74)}╗`,
    `-- ║ DESTRUCTIVE — applying this deletes the values in these columns and the rows of these tables:`,
    ...loss.map(l => `-- ║     ${lossLine(l)}`),
    `-- ║`,
    ...(rename ? [
      `-- ║ To keep them, replace the rebuild below with a rename, then delete this box:`,
      `-- ║     ALTER TABLE "${rename.table}" RENAME COLUMN "${rename.columns[0]}" TO "${rename.renameTo}";`,
      ...(guess ? [`-- ║ Or delete this file and create it again with:  --rename ${guess.model}.${guess.from}=${guess.to}`] : []),
    ] : [
      `-- ║ To keep them, copy the values before the old table is dropped, then delete this box.`,
    ]),
    `-- ║ To lose them, change the "no" below to "yes".`,
    `-- ║ migrate apply refuses this file until one of the two is done.`,
    `-- ║`,
    `-- ║ Accept data loss: no`,
    `-- ╚${'═'.repeat(74)}╝`,
  ].join('\n') : ''

  // Read before the operations run, since a rename is part of the file.
  const replaced = [
    ...(diffResult.droppedTables ?? []),
    ...diffResult.tableDiffs.filter(t => t.needsRebuild || t.blockedAdds.length).map(t => t.name),
  ]
  const startsFrom = replaced.length
    ? replay(dir, planned.files, { read: db => replaced.map(t => [t, tableShape(db, t)]).filter(([, shape]) => shape) }).schema
    : []

  const header = [
    `-- Litestone migration${dbName === 'main' ? '' : ` (database: ${dbName})`}`,
    `-- Created:   ${new Date().toISOString()}`,
    `-- Class:     ${migrationClass(diffResult, ops)}`,
    ...(startsFrom.length ? [`-- Planned from:`, ...startsFrom.map(([t, shape]) => plannedLine(t, shape))] : []),
    ...(ops.length ? [`-- Operations:`, ...ops.map(o => `--   ${describeOperation(o)}`)] : []),
    ...(diffSummary ? [`-- Changes:`, diffSummary.split('\n').map(l => `--   ${l}`).join('\n')] : []),
    ``,
    banner,
    ``,
  ].join('\n')

  mkdirSync(resolve(dir), { recursive: true })
  const filePath = join(resolve(dir), name)
  writeFileSync(filePath, header + sql, 'utf8')

  return { created: true, name, filePath, summary, sql, loss, operations: ops }
}

// The box create writes over a loss, and the line in it that answers the box.
// Read from the file and never recomputed, so the answer apply reads is the one
// the reviewer wrote — and a file whose rebuild became a rename says so by
// losing its box.
const LOSS_BOX      = /^--\s*║\s*DESTRUCTIVE\b/m
const LOSS_ACCEPTED = /^--\s*║\s*Accept data loss:\s*yes\s*$/mi

// The pending files whose loss nobody has accepted.
export function unacceptedLoss(dir, files) {
  return files.filter(f => {
    if (!f.endsWith('.sql')) return false
    const { sql } = loadMigrationSql(join(resolve(dir), f))
    return LOSS_BOX.test(sql) && !LOSS_ACCEPTED.test(sql)
  })
}

// The two lines create writes over a change it could not decide: a rebuild
// emitted commented out, and an ADD COLUMN with no value for existing rows.
// The rest of such a file runs fine, so applying it records a migration that
// did not build its schema and leaves the backfill nowhere to go.
const BLOCKED_SECTION = /^--\s*"[^"]+":\s*rebuild BLOCKED\b|^--\s*ALTER TABLE\b.*--\s*BLOCKED\s*$/m

// The pending files still holding a section create marked BLOCKED.
export function unresolvedBlocks(dir, files) {
  return files.filter(f => f.endsWith('.sql') && BLOCKED_SECTION.test(loadMigrationSql(join(resolve(dir), f)).sql))
}

export function blockedRefusal(files) {
  return `${files.join(', ')} ${files.length > 1 ? 'hold' : 'holds'} a section marked BLOCKED, so nothing was ` +
         `applied. Each names the column existing rows have no value for, or the object a rebuild ` +
         `would destroy: write the change by hand under it — a backfill, a value expression in the ` +
         `copy, a @default() — then delete the BLOCKED line`
}

export function lossRefusal(files) {
  return `${files.join(', ')} ${files.length > 1 ? 'delete' : 'deletes'} column values and nobody has accepted ` +
         `the loss, so nothing was applied. Read the DESTRUCTIVE box in the file: keep the values ` +
         `(a rename, then delete the box), or change its "Accept data loss: no" to "yes" — the line ` +
         `a deploy replays`
}

// A data change belongs in an app script chained after `migrate apply` and made
// idempotent by the rows it expects — said once, for apply and the shadow alike.
export function jsRefusal(files) {
  return `${files.join(', ')} is not a migration: migrations/ holds .sql only, because a ` +
         `.js file can change the schema through sys.sql and cannot be replayed. Move a ` +
         `data change to an app script run after \`migrate apply\`, idempotent by the rows it expects`
}

export function modifiedRefusal(files) {
  return `${files.join(', ')} ${files.length > 1 ? 'were' : 'was'} edited after being applied, so ` +
         `nothing was applied: the database ran the old text and lacks what the new one declares. ` +
         `Restore the applied text and put the change in a new migration ` +
         `(\`litestone migrate create\`), or rebuild a database nothing has shipped from`
}

// One sentence for every caller that could not build a shadow, so create, the
// guard and the doctor say the same thing about the same directory.
// An older image's boot, past a migration only a newer release has (`FJS-D2041`).
// An `expand` is left through: the older release serves it, and a start-first
// swap's old container restarts on exactly this database.
function unservableOrphans(applied, files) {
  const present = new Set(files)
  return applied.filter(m => !present.has(m.name) && !m.accepted_at && m.class !== 'expand')
}

function orphanRefusal(orphans) {
  const named = orphans.map(m => `${m.name} (${m.class ?? 'unknown'})`).join(', ')
  return `this database has migrations applied that this build does not have, and they may have changed what it needs: ${named}. ` +
    `Deploy a release that has them, or restore a copy of the database from before they ran. ` +
    `To start anyway: ${orphans.map(m => `litestone migrate accept ${m.name}`).join(' && ')}`
}

// An acceptance is about a file being absent, so it ends when the file returns:
// a later rollback past it has to be accepted again (`FJS-D2043`).
function clearAcceptances(db, applied, files) {
  const present = new Set(files)
  for (const m of applied) {
    if (!m.accepted_at || !present.has(m.name)) continue
    db.query(`UPDATE ${JOURNAL} SET accepted_at = NULL WHERE name = ?`).run(m.name)
    m.accepted_at = null
  }
}

/**
 * States that this database may start without a recorded migration's file
 * (`FJS-D2043`). An act on the database rather than an option, so a restart and
 * a hand-run `docker run` agree. The class is left as it was.
 */
export function accept(db, file, dir = './migrations') {
  requireRawHandle(db, 'accept')
  const row = appliedMigrations(db).find(m => m.name === file)
  if (!row) return { ok: false, message: `no migration named ${file} is recorded as applied in this database` }
  if (listMigrationFiles(resolve(dir)).includes(file))
    return { ok: false, message: `${file} is in ${dir}, so there is nothing to accept` }
  db.query(`UPDATE ${JOURNAL} SET accepted_at = ? WHERE name = ?`).run(new Date().toISOString(), file)
  return { ok: true, file, class: row.class ?? 'unknown', message: `this database may start without ${file}` }
}

function shadowRefusal(shadow) {
  if (shadow.reason === 'js-migrations')
    return jsRefusal(shadow.files)
  if (shadow.reason === 'stale-start')
    return staleRefusal(shadow)
  if (shadow.reason === 'replay-failed')
    return `the migration history does not replay — "${shadow.file}" failed: ${shadow.error}. ` +
           `A deploy applies these files in this order, so it would fail the same way`
  return 'the migration history could not be read'
}

// ─── CREATE FOR DATABASE ─────────────────────────────────────────────────────
// Like create() but scoped to a specific named database.
// Used by CLI multi-DB migrate create to write per-database migration files.

export function createForDatabase(rawDb, parseResult, dbName, label = 'migration', dir = './migrations', { pluralize = false, operations = [] } = {}) {
  return createAgainstHistory(parseResult, dbName, label, dir, { pluralize, operations })
}

// ─── APPLY ────────────────────────────────────────────────────────────────────
// Applies all pending migration files in chronological order.

// Parsed-SQL cache keyed by file path + the file's text. tenants.migrate()
// calls apply() once per tenant — without this, 500 tenants × 20 migration
// files means 10,000 redundant splitStatements passes over identical text.
// The key is the text, never the mtime: a file rewritten inside one mtime tick
// (a reviewer deleting a BLOCKED section, a test) reads back as its old text.
const _sqlFileCache = new Map()
function loadMigrationSql(filePath) {
  const sql = readFileSync(filePath, 'utf8')
  const hit = _sqlFileCache.get(filePath)
  if (hit && hit.sql === sql) return hit
  const execSQL = sql
    .split('\n')
    .filter(l => !l.trimStart().startsWith('--'))
    .join('\n')
  const stmts = splitStatements(execSQL).filter(s => s.length > 0)
  const entry = { sql, stmts }
  _sqlFileCache.set(filePath, entry)
  return entry
}

// What recordMigration stored for this text, so an unchanged file compares equal.
function migrationChecksum(filePath) {
  const entry = loadMigrationSql(filePath)
  return entry.checksum ??= entry.sql ? checksum(entry.sql) : 'js-migration'
}

// ─── Statement execution ─────────────────────────────────────────────────────
// apply() and autoMigrate() own the transaction. Generated migration files
// still carry `BEGIN;`/`COMMIT;` and the foreign_keys pragma pair so they can
// be read and run by hand in a sqlite shell — the runner strips those and
// provides the real thing: one transaction per migration, ROLLBACK on
// failure, FK pragma managed around the transaction. Trusting the in-file
// pair meant a mid-file failure left the connection inside an open
// transaction with foreign_keys still OFF, and no ROLLBACK ever ran.

const TXN_CONTROL = /^(BEGIN|COMMIT|ROLLBACK|END)\b/i
const FK_PRAGMA   = /^PRAGMA\s+foreign_keys\b/i

function executableStatements(stmts) {
  return stmts.filter(s => {
    const t = s.trim()
    return t.length > 0 && !TXN_CONTROL.test(t) && !FK_PRAGMA.test(t)
  })
}

// Runs statements inside one owned transaction. `record` (optional) runs as
// the final step INSIDE the transaction, so the migration bookkeeping commits
// atomically with the schema change itself.
// The executable statements of one migration file, comments and the in-file
// transaction control already removed. Exported so anything that replays a
// migration outside apply() — the test template builder — strips it the same
// way rather than carrying a second copy of a rule whose whole point is that
// getting it wrong leaves a connection inside an open transaction.
export function migrationStatements(filePath) {
  return executableStatements(loadMigrationSql(filePath).stmts)
}

// Records a file replayed outside apply() as applied, with the checksum apply()
// compares. Without it a template's clone has every table and no history, so
// an app that runs apply() at boot replays the files over their own tables, and
// the first one that is not idempotent (an ADD COLUMN) fails every test.
export function recordReplayed(db, filePath) {
  recordMigration(db, basename(filePath), loadMigrationSql(filePath).sql)
}

// Step 11 of SQLite's own 12-step ALTER procedure, and it was the missing one.
// A rebuild copies the rows the two tables share and runs with foreign_keys OFF
// throughout, so a copy that drops a parent row — or a column that becomes a
// relation over values that never pointed anywhere — commits orphans that the
// engine will never raise on its own: SQLite checks a foreign key when the CHILD
// row is written, so a violation created underneath a row surfaces at the next
// unrelated update of it, months later, as a refusal about a row somebody was
// only renaming. Measured on a real rebuild before this ran (`FJS-637`).
//
// Checked inside the transaction, so the answer is the state that is about to
// commit and a failure takes the whole migration back. It reports the database
// rather than the migration's own tables on purpose: rebuilding a PARENT is what
// orphans rows in a child the migration never names — which is also why it
// cannot be scoped to the tables this migration mentions.
//
// It is scoped by KIND instead. `PRAGMA foreign_key_check` walks every foreign
// key of every row, which on a 900-model schema is seconds — too much to spend
// on every boot of an app whose migration only added a column. Only a statement
// that writes, moves or removes ROWS can leave an orphan behind: an ADD COLUMN, a
// CREATE INDEX or a DROP TRIGGER cannot. An UPDATE counts as much as a rebuild's
// `INSERT … SELECT`: correcting a natural key strands every child of the old
// value, and it was the statement this list missed (`FJS-1473`). A `WITH` can
// lead any of them, so it counts too.
const ROW_MOVING = /^\s*(WITH\b|INSERT\b|REPLACE\b|UPDATE\b|DELETE\b|DROP\s+TABLE|ALTER\s+TABLE\s+.*\bRENAME\b)/i

function couldOrphan(stmts) {
  return stmts.some(s => ROW_MOVING.test(s))
}

// A rebuild is the one shape whose orphans have a known cause worth naming;
// anything else is told what it ran, because blaming a rebuild that never
// happened sends the reader to the wrong file.
function orphanCause(stmts) {
  const isRebuild = stmts.some(s => /^\s*DROP\s+TABLE/i.test(s)) &&
                    stmts.some(s => /^\s*ALTER\s+TABLE\s+.*\bRENAME\s+TO\b/i.test(s))
  if (isRebuild) {
    return `A rebuild copies only the columns the old and new tables share, so a row whose parent ` +
           `was not carried over is orphaned.`
  }
  const verbs = [...new Set(stmts.map(s => s.match(ROW_MOVING)?.[1].split(/\s+/)[0].toUpperCase()).filter(Boolean))]
  return `This migration ran ${verbs.join(', ')}: a row it wrote names a parent the database does ` +
         `not hold, or a key it moved or removed left children pointing at nothing.`
}

function assertNoOrphans(rawDb, stmts) {
  const rows = rawDb.query('PRAGMA foreign_key_check').all()
  if (!rows.length) return
  const shown = rows.slice(0, 5)
    .map(r => `  "${r.table}" rowid ${r.rowid} → "${r.parent}" (fk ${r.fkid})`)
    .join('\n')
  const more = rows.length > shown.split('\n').length ? `\n  …and ${rows.length - 5} more` : ''
  throw new Error(
    `Migration left ${rows.length} foreign key violation(s) and was rolled back:\n${shown}${more}\n` +
    `${orphanCause(stmts)} The check walks the whole database, so a violation can predate this ` +
    `migration. Repair the rows, or carry the parent, then migrate again.`,
  )
}

/**
 * Apply `stmts` atomically. Answers `true` when they ran and `false` when
 * `guard` declined after the write lock was taken.
 *
 * **`BEGIN IMMEDIATE`, not `BEGIN`.** A deferred transaction takes no write
 * lock until its first write, so two processes booting against one file both
 * read, both decide the same migration is needed, and the loser applies
 * statements the winner has already applied — `duplicate column name`, measured
 * in 5 of 10 runs (`FJS-642`). Taking the lock up front serializes them; the
 * `guard` is what makes the loser notice, because a lock alone only makes it
 * wait its turn to do the wrong thing.
 */
function runInTransaction(rawDb, stmts, record = null, guard = null) {
  rawDb.run('PRAGMA foreign_keys = OFF')
  rawDb.run('BEGIN IMMEDIATE')
  try {
    if (guard && guard() === false) { rawDb.run('ROLLBACK'); return false }
    for (const stmt of stmts) rawDb.run(stmt + ';')
    if (record) record()
    if (couldOrphan(stmts)) assertNoOrphans(rawDb, stmts)
    rawDb.run('COMMIT')
    return true
  } catch (e) {
    try { rawDb.run('ROLLBACK') } catch { /* no open txn — nothing to roll back */ }
    throw e
  } finally {
    try { rawDb.run('PRAGMA foreign_keys = ON') } catch { /* advisory */ }
  }
}

export async function apply(db, dir = './migrations') {
  requireRawHandle(db, 'apply')
  const absDir  = resolve(dir)
  const files   = listMigrationFiles(absDir)
  const skipped = unmatchedMigrationFiles(absDir)

  // Before the empty-directory answer: an image with no files at all is still an
  // older image on a database this history moved. A journal is not made here:
  // a tenant database reads an empty one as fresh, and builds from the schema.
  const applied = files.length || hasJournal(db) ? appliedMigrations(db) : []
  clearAcceptances(db, applied, files)
  const lacking = unservableOrphans(applied, files)
  if (lacking.length) {
    const message = orphanRefusal(lacking)
    return { applied: [], pending: 0, skipped, refused: true, failed: lacking[0].name, error: message, message, orphaned: lacking.map(m => m.name) }
  }

  if (files.length === 0) {
    // Files present but none matched is a REFUSAL, not an empty directory. The
    // two used to return the same "no migration files found" and the same exit
    // code, which is how a deploy applied nothing and reported ✓.
    if (skipped.length > 0) {
      return {
        applied: [], pending: 0, skipped, unmatched: true,
        message: `no migration files matched — ${describeSkipped(skipped)}`,
      }
    }
    return { applied: [], pending: 0, skipped, message: 'no migration files found' }
  }

  // Refused before anything runs: a history holding one cannot be replayed, so
  // applying the .sql around it would leave a database no guard can read.
  const js = files.filter(f => f.endsWith('.js'))
  if (js.length) {
    const message = jsRefusal(js)
    return { applied: [], pending: 0, skipped, refused: true, failed: js[0], error: message, message }
  }

  // The history matches files by name, so an applied file rewritten in place
  // reads as applied and the app boots against tables the database never
  // created. Refused whether or not anything is pending (`FJS-3578`).
  const recorded = new Map(applied.map(m => [m.name, m.checksum]))
  const modified = files.filter(f => recorded.has(f) && migrationChecksum(join(absDir, f)) !== recorded.get(f))
  if (modified.length) {
    const message = modifiedRefusal(modified)
    return { applied: [], pending: 0, skipped, refused: true, failed: modified[0], error: message, message, modified }
  }

  const pending = files.filter(f => !recorded.has(f))

  if (pending.length === 0) {
    return { applied: [], pending: 0, skipped, message: '✓ all migrations already applied' }
  }

  // Ahead of the loss and BLOCKED answers, since a file to be created again is
  // not worth editing first. A history that does not replay waits for them: the
  // section still BLOCKED is the likelier reason.
  const stale        = stalePending(absDir, appliedInOrder(applied), db)
  const refusedStale = () => ({ applied: [], pending: pending.length, skipped, refused: true, failed: stale.file, error: stale.message, message: stale.message, stale: stale.file })
  if (stale?.reason === 'stale-start') return refusedStale()

  // Refused for the whole run, not from that file on: the files before it would
  // apply and leave the database between two schemas nobody declared.
  const held = unacceptedLoss(absDir, pending)
  if (held.length) {
    const message = lossRefusal(held)
    return { applied: [], pending: pending.length, skipped, refused: true, failed: held[0], error: message, message, held }
  }
  const blocked = unresolvedBlocks(absDir, pending)
  if (blocked.length) {
    const message = blockedRefusal(blocked)
    return { applied: [], pending: pending.length, skipped, refused: true, failed: blocked[0], error: message, message, held: blocked }
  }
  if (stale) return refusedStale()

  const results = []
  // `pending` was read before the write lock, so a peer process applying the
  // same history may have recorded a file since; without this the loser re-ran
  // it and died on `already exists` or the journal's UNIQUE (`FJS-4762`).
  const unrecorded = file => () => !db.query(`SELECT 1 FROM ${quoteIdent(MIGRATIONS_TABLE)} WHERE name = ?`).get(file)

  for (const file of pending) {
    const filePath = join(absDir, file)
    const t0       = performance.now()

    try {
      const { sql, stmts } = loadMigrationSql(filePath)
      if (!runInTransaction(db, executableStatements(stmts), () => recordMigration(db, file, sql), unrecorded(file))) continue

      const elapsed = (performance.now() - t0).toFixed(0)
      results.push({ file, ok: true, elapsed })
    } catch (e) {
      results.push({ file, ok: false, error: e.message })
      return { applied: results, pending: pending.length, skipped, failed: file, error: e.message }
    }
  }

  // Auto-ANALYZE after successful migrations.
  // SQLite query planner uses sqlite_stat1/stat4 tables to choose indexes.
  // Without ANALYZE, the planner falls back to coarse heuristics that often
  // miss the optimal index for selective predicates. Running ANALYZE after a
  // batch of schema changes is cheap (milliseconds on a fresh table) and
  // gives subsequent queries the best plan immediately.
  // This is a SQLite-specific edge — Postgres does this automatically via
  // autovacuum, but SQLite has no equivalent.
  if (results.some(r => r.ok)) {
    // analysis_limit bounds the rows sampled per index — an unbounded ANALYZE
    // full-scans every index of every table, which on a multi-GB DB can add
    // minutes to the deploy path (and via tenants.migrate(), per tenant).
    // 400 is SQLite's own recommended value for this use.
    try { db.run('PRAGMA analysis_limit=400'); db.run('ANALYZE') } catch { /* analyze is advisory; never fail migrations on it */ }
  }

  return { applied: results, pending: pending.length, skipped }
}

// ─── STATUS ───────────────────────────────────────────────────────────────────
// Returns a row per migration file showing applied/pending/orphaned state.

export function migrationStatus(db, dir = './migrations') {
  requireRawHandle(db, 'migrationStatus')
  const absDir     = resolve(dir)
  const files      = listMigrationFiles(absDir)
  const applied    = appliedMigrations(db)
  const appliedMap = new Map(applied.map(m => [m.name, m]))

  const rows = []

  for (const file of files) {
    const isJs   = file.endsWith('.js')
    const sql    = isJs ? null : readFileSync(join(absDir, file), 'utf8')
    const record = appliedMap.get(file)
    if (record) {
      const tampered = !isJs && checksum(sql) !== record.checksum
      rows.push({ file, state: tampered ? 'modified' : 'applied', applied_at: record.applied_at, tampered, sql })
    } else {
      rows.push({ file, state: 'pending', applied_at: null, tampered: false, sql })
    }
  }

  // Applied but file no longer exists → orphaned (sql unavailable)
  for (const record of applied) {
    if (!files.includes(record.name)) {
      rows.push({ file: record.name, state: 'orphaned', applied_at: record.applied_at, tampered: false, sql: null })
    }
  }

  // A .sql/.js the name pattern rejected. migrationStatus(), apply() and verify() read
  // one list, so a file invisible to one is invisible to none of the others.
  for (const file of unmatchedMigrationFiles(absDir)) {
    rows.push({ file, state: 'skipped', applied_at: null, tampered: false, sql: null })
  }

  return rows
}

// ─── VERIFY ───────────────────────────────────────────────────────────────────
// Diffs live db against pristine schema.
// Returns: { state: 'in-sync' | 'pending' | 'drift', ... }

export function verify(db, parseResult, dir = './migrations', { pluralize = false, dbName = 'main' } = {}) {
  requireRawHandle(db, 'verify')
  const pristineDb     = openDatabase(':memory:')
  const pristineSchema = buildPristineForDatabase(pristineDb, parseResult, dbName)
  pristineDb.close()

  const liveSchema = introspect(db)
  const diffResult = diffSchemas(pristineSchema, liveSchema, parseResult, dbName, { pluralize })

  // A residue is not drift the migration system can resolve, so the state stays
  // `in-sync` and the leftovers ride along — a caller that does not read them
  // is where it was, and one that does can say what the differ could not.
  if (!diffResult.hasChanges) return diffResult.residue.length
    ? { state: 'in-sync', message: summarizeDiff(diffResult), residue: diffResult.residue }
    : { state: 'in-sync', message: '✓ schema is in sync' }

  // Check if there are pending migrations that would explain the diff
  const rows    = migrationStatus(db, dir)
  const pending = rows.filter(r => r.state === 'pending')

  if (pending.length > 0) {
    return {
      state:   'pending',
      message: `${pending.length} migration${pending.length > 1 ? 's' : ''} not yet applied`,
      pending: pending.map(r => r.file),
      diff:    summarizeDiff(diffResult),
    }
  }

  // A migration the name pattern rejected is the likeliest explanation for a
  // drift nothing else accounts for, so it is named here rather than left for
  // whoever thinks to run `migrate status`.
  const skipped = rows.filter(r => r.state === 'skipped').map(r => r.file)

  return {
    state:   'drift',
    message: '⚠  live db has drifted from schema.lite',
    diff:    summarizeDiff(diffResult),
    ...(skipped.length ? { skipped, note: describeSkipped(skipped) } : {}),
  }
}

// ─── AUTO-MIGRATE ─────────────────────────────────────────────────────────────
// Applies schema changes directly to the live DB without writing migration files.
// Intended for development, tests, and single-file servers where you just want
// the tables to exist and match the schema.
//
// Safe to call on every startup — no-ops if the DB is already in sync.
//
//   import { createClient, autoMigrate } from '@frontierjs/litestone'
//   const db = await createClient('./app.db', './schema.lite')
//   await autoMigrate(db)
//
// For production use the file-based migration system (create / apply / status).

const AUTO_META_TABLE  = '_litestone_meta'
const AUTO_HASH_KEY    = 'autoMigrate.ddlHash'
const AUTO_RESIDUE_KEY = 'autoMigrate.residue'

// Keyed by database name, because under `strategy database` every sqlite
// database of a tenant is one file: a shared key let each name read the
// other's hash and run the full diff on every boot.
const autoKey = (key, dbName) => dbName === 'main' ? key : `${key}:${dbName}`

function readAutoHash(rawDb, dbName) {
  try {
    return rawDb.query(`SELECT value FROM ${quoteIdent(AUTO_META_TABLE)} WHERE key = ?`).get(autoKey(AUTO_HASH_KEY, dbName))?.value ?? null
  } catch { return null }   // meta table doesn't exist yet
}

function writeAutoHash(rawDb, dbName, hash) {
  try {
    rawDb.run(`CREATE TABLE IF NOT EXISTS ${quoteIdent(AUTO_META_TABLE)} (key TEXT PRIMARY KEY, value TEXT NOT NULL)`)
    rawDb.run(
      `INSERT INTO ${quoteIdent(AUTO_META_TABLE)} (key, value) VALUES (?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      autoKey(AUTO_HASH_KEY, dbName), hash
    )
  } catch { /* advisory — a read-only DB just skips the fast path next time */ }
}

// The residue is recorded beside the hash rather than withholding it. The hash
// is what makes "call this on every startup" free, and it is also the guard two
// replicas race on, so a state that suppresses it buys an announcement with a
// double migration. Recorded, the fast path can re-announce for the price of
// one SELECT — which is what a difference nothing can migrate needs: saying it
// once and going quiet is how it stops being known.
function readAutoResidue(rawDb, dbName) {
  try {
    const v = rawDb.query(`SELECT value FROM ${quoteIdent(AUTO_META_TABLE)} WHERE key = ?`).get(autoKey(AUTO_RESIDUE_KEY, dbName))?.value
    const parsed = v ? JSON.parse(v) : null
    return Array.isArray(parsed) && parsed.length ? parsed : null
  } catch { return null }
}

function writeAutoResidue(rawDb, dbName, residue) {
  const key = autoKey(AUTO_RESIDUE_KEY, dbName)
  try {
    rawDb.run(`CREATE TABLE IF NOT EXISTS ${quoteIdent(AUTO_META_TABLE)} (key TEXT PRIMARY KEY, value TEXT NOT NULL)`)
    if (!residue?.length) { rawDb.run(`DELETE FROM ${quoteIdent(AUTO_META_TABLE)} WHERE key = ?`, key); return }
    rawDb.run(
      `INSERT INTO ${quoteIdent(AUTO_META_TABLE)} (key, value) VALUES (?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      key, JSON.stringify(residue)
    )
  } catch { /* advisory */ }
}

// Under `strategy database` every sqlite database of a tenant is one file and
// one handle, so each name's live schema holds its siblings' tables, and a
// diff against its own slice alone planned to drop every one of them
// (`FJS-4034`). What a sibling's pristine declares and this name's does not is
// taken out of the live side before the diff sees it.
function withoutSiblings(live, own, siblings) {
  const theirs = new Set(), views = new Set()
  let search = false
  for (const p of siblings) {
    for (const k of Object.keys(p)) if (!k.startsWith('__') && !(k in own)) theirs.add(k)
    for (const v of Object.keys(p.__views ?? {})) if (!own.__views?.[v]) views.add(v)
    for (const [n, f] of Object.entries(p.__fts ?? {})) if (!own.__fts?.[n]) theirs.add(f.table)
    if (p.__search && !own.__search) search = true
  }
  const keep = (o, test) => Object.fromEntries(Object.entries(o ?? {}).filter(test))
  const out  = keep(live, ([k]) => !theirs.has(k))
  out.__views    = keep(live.__views,    ([n]) => !views.has(n))
  out.__triggers = keep(live.__triggers, ([, t]) => !theirs.has(t.table))
  out.__fts      = keep(live.__fts,      ([, f]) => !theirs.has(f.table))
  out.__search   = search ? null : live.__search
  out.__sql      = keep(live.__sql,      ([k, s]) => !theirs.has(s.table) && !(k.startsWith('view:') && views.has(k.slice(5))))
  return out
}

// One owner of the sentence, because the fast path and the full diff both say
// it and a difference worded two ways reads as two different problems.
function announceResidue(dbName, residue) {
  const lines = residue.slice(0, 4).map(r =>
    `              ${r.type} ${r.name}\n` +
    `                declared: ${r.pristine ?? '(absent)'}\n` +
    `                live    : ${r.live ?? '(absent)'}`)
  console.warn(
    `[litestone] Database "${dbName}" is in sync on every dimension the migration differ reads, and ` +
    `${residue.length} object(s) still differ:\n` +
    lines.join('\n') +
    (residue.length > 4 ? `\n              … ${residue.length - 4} more` : '') +
    `\n            Nothing was applied — a difference the differ cannot name is one it cannot write a ` +
    `migration for. Either the schema cannot express what the database has (a collation, WITHOUT ROWID, ` +
    `a hand-written index), in which case pass { acceptResidue: true }, or the differ is missing a ` +
    `dimension, which is a defect in litestone.`)
}

// A column that leaves the schema takes its values with it, and a RENAME is a
// drop plus an add — `diffColumns` is a name-set diff with no rename detection,
// so the rebuild copies the columns the two tables share and the old table goes.
// Measured: `body String?` → `content String?` on a populated database answered
// `state: 'migrated', applied: 7` and the data was gone. The row-count guard
// passed, because it counts rows and not values (`FJS-641`).
//
// Graded per table so the message can ask the question that is usually the
// right one. One column out and one in, of the same type, is a rename far more
// often than it is a coincidence — and the heuristic only ever changes the
// SENTENCE, never the decision, so a wrong guess costs a reader nothing.
// Answers the FACTS and never the advice: the two callers are a refusal and a
// banner inside the very file the refusal tells you to write, so a shared
// sentence is wrong in one of them whichever way it is worded.
//
// A model leaving the schema is the same loss at the size of the table, and
// takes the same approval: its DROP TABLE used to be written commented out,
// where nobody was asked and the orphan failed every later diff (`FJS-2758`).
function describeDataLoss({ tableDiffs, droppedTables = [] }) {
  const out = droppedTables.map(table => ({ table, columns: [], renameTo: null, wholeTable: true }))
  for (const d of tableDiffs) {
    const dropped = d.cols?.dropped ?? []
    if (!dropped.length) continue
    const added = d.cols?.added ?? []
    out.push({
      table:    d.name,
      columns:  dropped.map(c => c.name),
      renameTo: dropped.length === 1 && added.length === 1 && dropped[0].type === added[0].type
        ? added[0].name
        : null,
    })
  }
  return out
}

// A column a split copies out before the rebuild drops it is not lost, and
// neither is a trail's id array; a box over either would ask the reviewer to
// accept a loss the file does not cause.
function carriedOff(loss, ops) {
  const split = new Set([
    ...ops.filter(o => o.op === 'split').map(o => `${o.table}.${o.column}`),
    ...ops.filter(o => o.entries).map(o => `${o.table}.${o.from}`),
  ])
  return loss
    .map(l => ({ ...l, columns: l.columns.filter(c => !split.has(`${l.table}.${c}`)) }))
    .filter(l => l.wholeTable || l.columns.length)
}

const lossLine = (l) => l.wholeTable ? `${l.table} (the whole table)` : `${l.table}.${l.columns.join(', ')}` +
  (l.renameTo ? ` (renamed to "${l.renameTo}"?)` : '')

/**
 * Does this diff only take things away?
 *
 * The signature of *the database is ahead of this schema*. It cannot prove it —
 * an author who removed a column and changed nothing else produces the same
 * diff — which is why both readings are printed rather than one being chosen.
 * What it rules out is the common case where a schema is being edited forward,
 * since that adds something.
 */
function onlyDrops(diffResult) {
  // Not `needsRebuild`: SQLite cannot drop a column in place, so a rebuild is
  // what a drop LOOKS like and testing it here would answer false in the one
  // case this exists for. The question is whether anything arrives.
  if (diffResult.newTables?.length)      return false
  if (diffResult.newJoinTables?.length)  return false
  if (diffResult.newJoinColumns?.length) return false
  if (diffResult.newMatViews?.length)    return false
  if (diffResult.newViews?.length)       return false
  if (diffResult.changedViews?.length)   return false
  if (diffResult.changedTriggers?.length) return false
  if (diffResult.changedFts?.length)      return false
  if (diffResult.changedSearch)           return false
  if (diffResult.searchBackfills?.length) return false
  for (const t of diffResult.tableDiffs ?? []) {
    if (t.cols?.added?.length)     return false
    if (t.cols?.modified?.length)  return false
    if (t.indexes?.added?.length)  return false
    // A constraint that changed is an edit, not a removal.
    if (t.fkChanged || t.strictChanged || t.autoincrementChanged || t.checksChanged || t.uniquesChanged) return false
  }
  return true
}

// The DDL a schema generates, and the pristine schema built from it, are pure
// functions of the parse. A tenant registry boots every tenant over one parse,
// and rebuilding both per tenant is the whole cost of a miss that is not
// SQLite (FJS-3819). Shared between callers, so the pristine side is frozen:
// a diff that wrote into it would corrupt the next tenant's comparison.
const autoDdl = (schema, dbName, pluralize) =>
  derivedOnce(schema, `autoDdl:${dbName}:${pluralize}`, [], () =>
    generateDDLForDatabase(schema, dbName, { foreignKeys: true, pluralize }))

function deepFreeze(v) {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) {
    Object.freeze(v)
    for (const k of Object.keys(v)) deepFreeze(v[k])
  }
  return v
}

const pristineOf = (parseResult, dbName) =>
  derivedOnce(parseResult.schema, `pristine:${dbName}`, [], () => {
    const pristineDb = openDatabase(':memory:')
    try {
      pristineDb.run('PRAGMA foreign_keys = ON')
      return deepFreeze(buildPristineForDatabase(pristineDb, parseResult, dbName, autoDdl(parseResult.schema, dbName, false)))
    } finally { pristineDb.close() }
  })

export function autoMigrate(db, parseResultOrSchema, { pluralize = false, force = false, acceptDataLoss = false, acceptResidue = false } = {}) {
  // Accept either a parseResult or pull it from db.$schema
  const parseResult = parseResultOrSchema ?? { schema: db.$schema, valid: true, errors: [] }

  // Multi-db: iterate every database in the registry.
  // Single-db (no database blocks in schema): only 'main' is present — backward compat.
  const rawDbs = db.$rawDbs ?? { main: db.$db }

  const results = {}

  const liveOf = (dbName, rawDb, own) => {
    const siblings = Object.entries(rawDbs).filter(([n, r]) => r === rawDb && n !== dbName)
    const live = introspect(rawDb)
    return siblings.length ? withoutSiblings(live, own, siblings.map(([n]) => pristineOf(parseResult, n))) : live
  }

  for (const [dbName, rawDb] of Object.entries(rawDbs)) {
    // Skip non-sqlite databases (jsonl) and disabled databases (access: false)
    if (!rawDb) {
      results[dbName] = { state: 'skipped', reason: rawDb === null ? 'jsonl or disabled' : 'no raw handle' }
      continue
    }

    // Fast path: hash the generated DDL and compare to the hash recorded after
    // the last successful sync. On match, skip the pristine :memory: build and
    // the double introspection entirely — this is what makes "call on every
    // startup" actually free. Pass { force: true } to run the full diff anyway
    // (e.g. after out-of-band DDL changes to the live DB).
    const ddlHash = checksum(autoDdl(parseResult.schema, dbName, pluralize) + `|pluralize=${pluralize}`)
    if (!force && readAutoHash(rawDb, dbName) === ddlHash) {
      // Re-graded, not replayed. A residue recorded by an older reading stays
      // recorded while the schema hash holds still, so a comparison that learned
      // better (`FJS-1092`: column POSITION) would go on announcing the old
      // verdict on every boot of every database that heard it once.
      //
      // And re-graded against the database as it is NOW, not as it was when the
      // residue was stored. A file migration (`migrate apply`) changes the live
      // tables without changing this hash, so the one that fixed a residue went
      // on hearing it announced on every boot — measured on an app whose
      // AUTOINCREMENT rebuild had landed. One SELECT per held object.
      const stored = acceptResidue ? null : readAutoResidue(rawDb, dbName)
      const held   = (stored ?? []).filter(r => {
        const now = r.type === 'table' || r.type === 'index' || r.type === 'trigger'
          ? (rawDb.query(`SELECT sql FROM sqlite_master WHERE type = ? AND name = ?`).get(r.type, r.name)?.sql ?? null)
          : r.live
        const norm = r.type === 'table' ? normalizeTableDdl : normalizeDdl
        const same = (live) => r.pristine && live && norm(r.pristine) === norm(live)
        return !(same(r.live) || same(now))
      })
      if (acceptResidue || (stored && held.length !== stored.length)) writeAutoResidue(rawDb, dbName, held)
      if (held.length) announceResidue(dbName, held)
      results[dbName] = held.length ? { state: 'in-sync', applied: 0, residue: held } : { state: 'in-sync', applied: 0 }
      continue
    }

    const pristineSchema = pristineOf(parseResult, dbName)
    const liveSchema     = liveOf(dbName, rawDb, pristineSchema)
    const diffResult     = diffSchemas(pristineSchema, liveSchema, parseResult, dbName, { pluralize })

    // Join tables (and @edge/@scoped side tables) are built even when the model
    // diff is in sync. An @edge column added to one that exists is the diff's
    // `newJoinColumns`; ALTERed here too, the migration's own ALTER would then
    // fail on a duplicate column.
    try {
      const scoped = schemaForDatabase(parseResult.schema, dbName)
      const m2mPairs = detectM2MPairs(scoped, pluralize)
      const { ownGroups } = planEdgeStorage(scoped, m2mPairs, pluralize)
      for (const pair of m2mPairs) {
        for (const stmt of splitStatements(generateJoinTableDDL(pair, true)))
          if (stmt.trim()) rawDb.run(stmt)
      }
      for (const g of ownGroups) {
        for (const stmt of splitStatements(generateEdgeSideTableDDL(g, true)))
          if (stmt.trim()) rawDb.run(stmt)
      }
    } catch { /* advisory — migration files remain the source of truth */ }

    if (!diffResult.hasChanges) {
      writeAutoHash(rawDb, dbName, ddlHash)
      const residue = acceptResidue ? [] : diffResult.residue
      writeAutoResidue(rawDb, dbName, residue)
      if (residue.length) {
        announceResidue(dbName, residue)
        results[dbName] = { state: 'in-sync', applied: 0, residue }
        continue
      }
      results[dbName] = { state: 'in-sync', applied: 0 }
      continue
    }

    // Same rule as file migrations: a rebuild that adds a NOT NULL column
    // with no DEFAULT has no value for existing rows. Refuse loudly instead
    // of applying commented-out SQL and marking the db in-sync — the hash is
    // NOT written, so this surfaces on every startup until the schema is fixed.
    //
    // BOTH paths, and for a long time only the rebuild one. A plain column
    // add does not need a rebuild, so `blockedAdds` was collected by the diff
    // and read by nobody: `generateMigrationSQL` wrote the ALTER out as a
    // COMMENT, `executableStatements` correctly ran none of it, and this
    // reported `state: 'migrated', applied: 0` — with the reason visible only
    // inside a SQL string the caller usually discards. The application then
    // ran against a table missing a column its own seed declares, and every
    // write of that column was stripped by mass-assignment protection, so a
    // required field read back `undefined` with nothing anywhere saying why
    // (`FJS-604`).
    const blockedCols = diffResult.tableDiffs.flatMap(d =>
      (d.needsRebuild
        ? (d.cols?.added ?? []).filter(c => c.notnull && c.default == null)
        : (d.blockedAdds ?? [])
      ).map(c => `${d.name}.${c.name}`))
    if (blockedCols.length) {
      const reason = `adds NOT NULL column(s) with no DEFAULT: ${blockedCols.join(', ')} — ` +
                     `add a @default() or make the field optional (?)`
      // Announced as well as returned. The state is honest and the hash is
      // not written, so it surfaces on every startup — but only to a caller
      // that reads the result, and the app that found this discards it, as
      // most do. A schema and a table that disagree is exactly the class the
      // directory announcement in `db-path.js` exists for.
      console.warn(
        `[litestone] Migration BLOCKED for database "${dbName}" — the schema and the table now disagree.\n` +
        `            ${reason}\n` +
        `            Nothing was applied and nothing else in this migration ran; a write to a blocked ` +
        `column is silently dropped, so the value reads back as undefined.`)
      results[dbName] = { state: 'blocked', reason }
      continue
    }

    // The other half of the same rule (FJS-183). A rebuild drops the table,
    // taking any trigger or index the APP created — litestone did not write
    // them and cannot restate them, so applying the rebuild here would delete
    // behavior with nothing recording that it had. The generated file blocks
    // for this too; the hash is not written, so it surfaces on every startup
    // until the schema or the database says what should happen.
    const blockedObjects = diffResult.tableDiffs.flatMap(d => d.needsRebuild
      ? [...(d.foreignTriggers ?? []).map(n => `trigger ${n}`),
         ...(d.indexes?.foreign ?? []).map(i => `index ${i.name}`)]
      : [])
    if (blockedObjects.length) {
      results[dbName] = {
        state:  'blocked',
        reason: `a rebuild would destroy ${blockedObjects.join(', ')} — litestone did not create ` +
                `these and cannot restate them. Move each into the schema, drop it by hand, or ` +
                `write the migration as a file and recreate it there`,
      }
      continue
    }

    // The third blocked rule, and the one with the worst consequence: a
    // column leaving the schema takes its values with it, and nothing said so.
    // `acceptDataLoss: true` is the caller stating it — Prisma's `db push`
    // demands `--accept-data-loss` for exactly this shape, and this mechanism
    // is modeled on it. The hash is withheld like the other two, so a schema
    // left this way re-announces on every boot rather than going quiet.
    //
    // The message names TWO readings because the diff cannot tell them apart
    // and they want opposite actions. *You removed these* is the one the
    // option is for. *Something else migrated this database forward and you
    // are older than it* produces an identical drops-only diff — two
    // processes on one file, which under `strategy database` is the ordinary
    // shape: a long-running API, and a drive or a seed run from the app root
    // after the schema moved (`FJS-566`). Taking the option there deletes the
    // column the newer build is writing to. `only` is the tell and is stated
    // rather than left to be noticed: a diff that ADDS nothing is not a
    // schema being edited, it is a schema that is behind.
    const trail    = trailOperations(diffResult, parseResult, dbName, { pluralize })
    const dataLoss = carriedOff(describeDataLoss(diffResult), trail)
    if (dataLoss.length && !acceptDataLoss) {
      const rename = dataLoss.find(l => l.renameTo)
      const only   = onlyDrops(diffResult)
      const reason = `drops column(s) or table(s) and the values in them: ${dataLoss.map(lossLine).join('; ')}`
      console.warn(
        `[litestone] Migration BLOCKED for database "${dbName}" — it would destroy data.\n` +
        `            ${reason}\n` +
        (rename
          ? `            A rename is a drop plus an add here, so keep the values with a file migration:\n` +
            `            ALTER TABLE "${rename.table}" RENAME COLUMN "${rename.columns[0]}" TO "${rename.renameTo}"\n`
          : '') +
        `            Nothing was applied.\n` +
        (only
          ? `            This diff only REMOVES things, so there are two readings and they want\n` +
            `            opposite actions:\n` +
            `              • you removed them from the schema  → { acceptDataLoss: true }\n` +
            `              • this database was migrated by a NEWER schema than the one this\n` +
            `                process holds → do not pass it; run the current build instead.\n` +
            `            Two processes on one database file is the ordinary way to reach the second.`
          : `            Pass { acceptDataLoss: true } to autoMigrate() to say the loss is intended.`))
      results[dbName] = { state: 'blocked', reason, dataLoss, onlyDrops: only }
      continue
    }

    const sql   = generateMigrationSQL(diffResult, parseResult, { pluralize, backfills: trail, carry: carryStatements(trail) })
    const stmts = executableStatements(splitStatements(sql))

    // A rebuild copies every surviving value through `INSERT … SELECT`, and
    // SQLite is entitled to refuse one: a STRICT table takes no TEXT into an
    // INTEGER column, so `String` → `Int` over a populated table threw
    // `SQLITE_CONSTRAINT_DATATYPE` out of here and killed the app at boot,
    // naming a temporary table nobody wrote (`FJS-645`). The transaction has
    // already rolled back, so the database is untouched — what was missing is
    // that the caller was told in the vocabulary of the other two refusals
    // rather than in SQLite's.
    let ran
    try {
      // The hash is stamped INSIDE this transaction, and re-read inside it
      // too. Written after the commit, there is a window where the winner has
      // applied its statements and not yet said so, and a second replica that
      // takes the lock in that window applies them again. Both halves have to
      // be in the transaction or the guard is guessing.
      ran = runInTransaction(rawDb, stmts,
        () => writeAutoHash(rawDb, dbName, ddlHash),
        () => readAutoHash(rawDb, dbName) !== ddlHash)
    } catch (err) {
      const reason = `SQLite refused the rebuild: ${err?.message ?? err}`
      // Two causes and the operator's next move is different for each, so the
      // hint reads which one this was rather than naming the commoner one and
      // leaving the other to be guessed at. A CHECK refusing the rebuild is a
      // RULE the existing rows do not satisfy — `@required(where: …)`,
      // `@@check`, `@@arc`, a scaled bound — and the answer is to correct the
      // rows, not to convert a column that is already the right type.
      const byCheck = /CHECK constraint failed/i.test(String(err?.message ?? err))
      console.warn(
        `[litestone] Migration FAILED for database "${dbName}" — nothing was applied and the ` +
        `database is unchanged.\n            ${reason}\n` +
        (byCheck
          ? `            Existing rows do not satisfy a rule this schema declares. Nothing is wrong with the ` +
            `column's type — find the rows the constraint names and correct them in a file migration first.`
          : `            A type change is the usual cause: the existing values have to satisfy the new ` +
            `column, so convert them in a file migration first.`))
      results[dbName] = { state: 'failed', reason, error: err }
      continue
    }

    // The guard declined: another process migrated this database while this
    // one was diffing. Nothing was applied because nothing was left to apply,
    // which is `in-sync` and not a failure — a second replica booting is the
    // normal shape, not an error condition.
    if (!ran) {
      results[dbName] = { state: 'in-sync', applied: 0, note: 'another process migrated it first' }
      continue
    }

    results[dbName] = { state: 'migrated', applied: stmts.length, sql }

    // The residue is re-derived AFTER applying, not carried over from the
    // diff that planned it: the statements just run are what the enumeration
    // had to say, so what is left over is only knowable once they have. It
    // costs one more introspection on the boot that migrated, which is the
    // boot that was never the cheap one.
    try {
      const after = diffSchemas(pristineSchema, liveOf(dbName, rawDb, pristineSchema), parseResult, dbName, { pluralize })
      const residue = acceptResidue ? [] : after.residue
      writeAutoResidue(rawDb, dbName, residue)
      if (residue.length) { announceResidue(dbName, residue); results[dbName].residue = residue }
    } catch { /* advisory — the migration applied, and this only names leftovers */ }

    // Auto-ANALYZE (bounded) — see migrations.apply() for rationale.
    try { rawDb.run('PRAGMA analysis_limit=400'); rawDb.run('ANALYZE') } catch { /* advisory */ }
  }

  return results
}
