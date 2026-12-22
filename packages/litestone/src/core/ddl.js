// ddl.js — schema AST → SQLite DDL
// Takes the output of parse() and produces CREATE TABLE / CREATE INDEX / etc.

// The plural rules are @frontierjs/toolbelt's, not a copy — a table name and
// the model name a resolver derives back from it have to be the same rules run
// twice (Invariant 2). @@map is the escape hatch for anything they cannot reach.
import { pluralize as pluralizeWord } from '@frontierjs/toolbelt/inflect'

// One owner for the range a scaled column may hold — the validator's, because
// the boundary and the table have to refuse the same value.
import { EXACT_INT_MAX } from './validate.js'

// Four bytes a dimension, owned once — the query compiler and the boundary read
// the same constant, so a stored blob and the length this CHECK enforces cannot
// come to mean different numbers of floats.
import { BYTES_PER_DIM } from './vector.js'

// The one spelling of a quoted identifier (Invariant 8); query.js imports
// pointColumns from here, and both edges are call-time, so the cycle is inert.
import { quoteIdent, sqliteShiftModifier } from './query.js'
import { createStaleTriggers } from './stale.js'

// ─── Scale constraints ────────────────────────────────────────────────────────

const SCALE_NAME = /^(.+)_scale_(\d+)$/

/** The name of a `@scale(n)` column's CHECK — the one place the DDL records n. */
export function scaleConstraintName(column, places) {
  return `${column}_scale_${places}`
}

/** `{ column, places }` for a name `scaleConstraintName` wrote, or null. */
export function readScaleConstraint(name) {
  const m = SCALE_NAME.exec(name ?? '')
  return m ? { column: m[1], places: Number(m[2]) } : null
}

// ─── Bound constraints ────────────────────────────────────────────────────────

const BOUND_OPS = { lt: '<', lte: '<=', gt: '>', gte: '>=' }

/**
 * `@gt` `@gte` `@lt` `@lte` on a column → `[{ attr, expr }]`, one CHECK each
 * (`FJS-D506`).
 *
 * ONE owner, because three readers have to agree: the DDL that emits them, the
 * refusal that finds the declaration by the text SQLite echoes, and the write
 * operators, which are let through only where a CHECK holds the bound.
 *
 * Empty wherever the column does not store the number the rule grades: a list
 * is JSON text, a protected column is ciphertext, and a generated one is
 * nobody's write.
 */
export function boundChecks(field) {
  if (field.type.array || !['Int', 'Float'].includes(field.type.name) || !isStoredField(field)) return []
  if (field.attributes.some(a => NOT_THE_NUMBER.has(a.kind))) return []
  // Parenthesized because SQLite reports a CHECK that OPENS with a quoted name
  // by that name alone, which says neither which bound failed nor its value.
  return field.attributes
    .filter(a => BOUND_OPS[a.kind])
    .map(attr => ({ attr, expr: `(${quoteIdent(fieldToColumnName(field))}) ${BOUND_OPS[attr.kind]} ${attr.value}` }))
}

const NOT_THE_NUMBER = new Set(['generated', 'funcCall', 'encrypted', 'secret', 'hashed'])

// ─── Point columns ────────────────────────────────────────────────────────────

/**
 * The two columns a `@point` field derives, keyed by the JSON key each reads.
 *
 * ONE owner, because three readers have to agree on the spelling: the DDL that
 * emits them, the query compiler that names them in a WHERE, and the migration
 * differ that must not see a column it cannot account for. camelCase, like
 * every other identifier this schema language produces.
 */
export function pointColumnNames(fieldName, point) {
  const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1)
  return { [point.lat]: `${fieldName}${cap(point.lat)}`, [point.lng]: `${fieldName}${cap(point.lng)}` }
}

/** `[latColumn, lngColumn]` in that order — what an index and a box need. */
export function pointColumns(fieldName, point) {
  const names = pointColumnNames(fieldName, point)
  return [names[point.lat], names[point.lng]]
}

// ─── Type mapping ─────────────────────────────────────────────────────────────
// Prisma-style names → SQLite storage classes
// Json is stored as TEXT — SQLite has no native JSON type but json_extract() works on TEXT

const TYPE_MAP = {
  String:   'TEXT',
  Int:      'INTEGER',
  Float:    'REAL',
  Bytes:    'BLOB',
  Boolean:  'INTEGER',   // SQLite has no BOOLEAN — 0/1
  DateTime: 'TEXT',      // ISO8601 string — most portable
  Json:     'TEXT',      // json_extract() / json_each() work on TEXT
  File:     'TEXT',      // JSON reference object — bytes live in object storage
}

/** The collations `@collate` names — the three SQLite ships; bun:sqlite has no ICU. */
export const COLLATIONS = ['binary', 'nocase', 'rtrim']

/** A field's `@collate` name, or null when it declares none. */
export const columnCollation = (field) => field?.attributes?.find(a => a.kind === 'collate')?.name ?? null

// ─── Model name → table name / accessor ──────────────────────────────────────
//
// Model names are PascalCase singular (User, ServiceAgreement).
// Table names are snake_case of the model name, optionally pluralized.
// Client accessors are camelCase of the model name (always singular).
//
// @@map("custom_name") always wins over any derivation.

// PascalCase / camelCase → snake_case
// "ServiceAgreement" → "service_agreement"
// "userProfile"      → "user_profile"
function toSnakeCase(name) {
  return name
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z\d])([A-Z])/g,     '$1_$2')
    .toLowerCase()
}

// PascalCase → camelCase  ("ServiceAgreement" → "serviceAgreement")
function toCamelCase(name) {
  return name.charAt(0).toLowerCase() + name.slice(1)
}

/**
 * Derive the SQL table name from a model.
 *
 * Resolution order:
 *  1. @@map("custom_name") — always wins
 *  2. toSnakeCase(model.name) + optional pluralize
 *
 * @param {object} model    — parsed model AST node
 * @param {boolean} [pluralize=false] — pluralize the snake_case name
 */
export function modelToTableName(model, pluralize = false) {
  const mapAttr = model.attributes.find(a => a.kind === 'map')
  if (mapAttr?.name) return mapAttr.name
  const snake = toSnakeCase(model.name)
  return pluralize ? pluralizeWord(snake) : snake
}

/**
 * Derive the SQL column name from a field.
 *
 * The field-level counterpart of `modelToTableName`, and it has to be a
 * function rather than a read of `field.name`: `@map` parsed and was applied by
 * nothing, so a schema carrying `fullName @map("full_name")` described a table
 * it could not read (`FJS-761`). Everything that emits a column identifier goes
 * through here.
 */
export function fieldToColumnName(field) {
  const mapAttr = field?.attributes?.find(a => a.kind === 'map')
  return mapAttr?.name || field?.name
}

/**
 * A model's field name → column name, for the names that DIFFER.
 *
 * Empty for a model that maps nothing, which is what lets every caller skip the
 * translation entirely rather than walking a full identity map per statement.
 */
export function columnMapFor(model) {
  const map = {}
  for (const f of model?.fields ?? []) {
    const col = fieldToColumnName(f)
    if (col !== f.name) map[f.name] = col
  }
  return map
}

/** One name through a model's map. A field the map does not name is its own column. */
export const mapCol = (map, name) => (map && map[name]) || name

/**
 * Walk the identifiers in a SQL expression, leaving string literals alone.
 *
 * `fn` answers a replacement or `null` to keep the word as it stands. A word
 * inside `'…'` is a VALUE and is never offered — rewriting there turned
 * `'legacy'` into an identifier called legacy. Shared with the importer, which
 * runs it in the other direction: a column read out of a foreign database
 * becomes a field name there, and a field name becomes a column here.
 */
export function mapIdentifiers(expr, fn) {
  let out = '', i = 0
  while (i < expr.length) {
    const ch = expr[i]
    if (ch === "'") {
      const end = expr.indexOf("'", i + 1)
      const stop = end === -1 ? expr.length : end + 1
      out += expr.slice(i, stop); i = stop; continue
    }
    if (ch === '"') {
      const end = expr.indexOf('"', i + 1)
      const stop = end === -1 ? expr.length : end + 1
      const id = expr.slice(i + 1, end === -1 ? expr.length : end)
      const mapped = /^[a-z_]\w*$/i.test(id) ? fn(id) : null
      out += mapped ?? expr.slice(i, stop); i = stop; continue
    }
    const word = expr.slice(i).match(/^[a-z_][a-z0-9_]*/i)
    if (word) { out += fn(word[0]) ?? word[0]; i += word[0].length; continue }
    out += ch; i++
  }
  return out
}

/**
 * An author-written SQL expression, in COLUMN space.
 *
 * `@@check` is emitted verbatim and names FIELDS, so a model that renames one
 * with `@map` described a constraint over a column that is not there — the
 * table then fails to CREATE, naming the field (`FJS-761`).
 */
export function mapExprCols(expr, cmap) {
  if (!expr || !cmap || Object.keys(cmap).length === 0) return expr
  return mapIdentifiers(expr, (id) => {
    const c = cmap[id]
    if (!c) return null
    // BARE where the name allows it, and the reason is the error message rather
    // than the SQL. SQLite reports an unnamed CHECK by its own source text, and
    // an expression that OPENS with a quoted identifier is reported as that
    // identifier alone — `CHECK ("page_count" >= 0)` comes back as
    // `page_count`. `asCheckViolation` finds the declaration that owns the
    // message by matching that text, so quoting every mapped column turned
    // every violation on a mapped model into the generic sentence. An author
    // who quotes their own column already loses the message the same way, so
    // this keeps the two spellings symmetric rather than inventing a rule.
    return SAFE_BARE_IDENT.test(c) ? c : `"${c}"`
  })
}

// Quoting is what a name needs when it could be read as something else. A
// keyword or a name with punctuation in it is quoted and takes the generic
// message with it, which is the trade named in mapExprCols.
const SQL_KEYWORDS = new Set([
  'abort', 'action', 'add', 'all', 'alter', 'and', 'as', 'asc', 'between', 'by',
  'case', 'cast', 'check', 'collate', 'column', 'commit', 'constraint', 'create',
  'cross', 'default', 'delete', 'desc', 'distinct', 'drop', 'else', 'end',
  'escape', 'except', 'exists', 'filter', 'for', 'from', 'full', 'group',
  'having', 'if', 'in', 'index', 'inner', 'insert', 'intersect', 'into', 'is',
  'isnull', 'join', 'left', 'like', 'limit', 'match', 'natural', 'not',
  'notnull', 'null', 'of', 'offset', 'on', 'or', 'order', 'outer', 'primary',
  'references', 'regexp', 'right', 'select', 'set', 'table', 'then', 'to',
  'transaction', 'union', 'unique', 'update', 'using', 'values', 'view', 'when',
  'where', 'with',
])
const SAFE_BARE_IDENT = {
  test: (name) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !SQL_KEYWORDS.has(name.toLowerCase()),
}

/**
 * Derive the client accessor key from a model name.
 * Always camelCase singular — never pluralized.
 *
 * "User"              → "user"
 * "ServiceAgreement"  → "serviceAgreement"
 */
export function modelToAccessor(modelName) {
  return toCamelCase(modelName)
}


// A model has soft delete if it has @@softDelete (explicit).
// Cascade is opt-in: @@softDelete(cascade).

export function isSoftDelete(model) {
  return !!model.attributes.find(a => a.kind === 'softDelete')
}

export function isSoftDeleteCascade(model) {
  return !!model.attributes.find(a => a.kind === 'softDelete' && a.cascade)
}

// ─── Strict mode ─────────────────────────────────────────────────────────────
// STRICT is ON by default. Opt out with @@noStrict.
// This prevents the classic SQLite gotcha of storing "hello" in an INTEGER column.

export function isStrict(model) {
  if (model.attributes.find(a => a.kind === 'noStrict')) return false
  return true  // default: strict
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

export function sqlType(fieldType) {
  if (fieldType.array)           return 'TEXT'  // arrays stored as JSON text
  if (fieldType.kind === 'enum') return 'TEXT'
  return TYPE_MAP[fieldType.name] ?? 'TEXT'
}

function defaultExpr(attr) {
  if (!attr) return null
  const v = attr.value
  if (v.kind === 'string')  return `'${v.value.replace(/'/g, "''")}'`
  if (v.kind === 'number')  return String(v.value)
  if (v.kind === 'boolean') return v.value ? '1' : '0'
  if (v.kind === 'enum')     return `'${v.value}'`
  // An array column is JSON TEXT, so its default is the JSON text of the list.
  // An enum element is its member name — the same string the scalar enum
  // default emits, which is what makes a set and a single value comparable.
  if (v.kind === 'array')
    return `'${JSON.stringify(v.values.map(e => e.value)).replace(/'/g, "''")}'`
  if (v.kind === 'fieldRef') return null  // runtime-only — copied from sibling field at write time
  if (v.kind === 'call') {
    if (v.fn === 'auth') return null  // runtime-only — stamped from ctx.auth, not a SQL DEFAULT
    switch (v.fn) {
      case 'now':   return v.shift
        ? `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '${sqliteShiftModifier(v.shift)}'))`
        : `(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`
      case 'uuid':  return `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))),2) || '-' || substr('89ab',abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))),2) || '-' || lower(hex(randomblob(6))))`
      // No native SQLite equivalent for these three — the client generates them
      // at insert time, from core/ids.js (FJS-423).
      case 'cuid':   return null
      case 'ulid':   return null
      case 'nanoid': return null
      default:       return null
    }
  }
  return null
}

// ─── Column default ───────────────────────────────────────────────────────────
//
// Whether an INSERT that omits this column succeeds — which is the question
// `release.js` asks of a new required field, and it has to be the same answer
// the DDL gives or the two disagree about the same schema.
//
// `@updatedAt` implies DEFAULT now() and `@version` implies DEFAULT 1; a
// required array column defaults to '[]' unless it declares its own, and a
// `T[]?` defaults to NULL so "no list" stays distinct from `[]` (`FJS-D2114`).
// Everything else with no SQL expression (`auth()`, `cuid()`,
// a sibling field) is stamped by the client at write time and is therefore NOT
// a default as far as a hand-written INSERT is concerned.

export function columnDefaultExpr(field) {
  const attrs = field.attributes ?? []
  const expr  = defaultExpr(attrs.find(a => a.kind === 'default'))
    ?? (attrs.some(a => a.kind === 'updatedAt') ? `(strftime('%Y-%m-%dT%H:%M:%fZ','now'))` : null)
    ?? (attrs.some(a => a.kind === 'version')   ? '1' : null)

  if (field.type?.array && !field.type.optional) return expr ?? `'[]'`
  return expr
}

// ─── Column definition ────────────────────────────────────────────────────────

function columnDef(field, schema = null, compositePk = false, strict = true, cmap = null) {
  const col   = fieldToColumnName(field)
  const parts = [`  "${col}" ${sqlType(field.type)}`]

  // NOT NULL — unless optional, and not for GENERATED/funcCall columns
  // SQLite rejects NOT NULL on GENERATED ALWAYS AS columns
  const isGenerated = field.attributes.find(a => a.kind === 'generated' || a.kind === 'funcCall')
  if (!field.type.optional && !isGenerated) {
    parts.push('NOT NULL')
  }

  const collate = columnCollation(field)
  if (collate) parts.splice(1, 0, `COLLATE ${collate.toUpperCase()}`)

  // PRIMARY KEY (single-column only — a composite PK is emitted once at the
  // table level by tableConstraints, so suppress the per-column keyword then).
  const isId = field.attributes.find(a => a.kind === 'id')
  // A lone Int is SQLite's rowid alias; without AUTOINCREMENT the next id is
  // max(id)+1, so deleting the newest row hands its id to the next create and
  // a permalink comes to mean another row (FJS-D887).
  if (isId && !compositePk)
    parts.push(field.type.name === 'Int' && !field.type.array ? 'PRIMARY KEY AUTOINCREMENT' : 'PRIMARY KEY')

  // UNIQUE
  const isUnique = field.attributes.find(a => a.kind === 'unique')
  if (isUnique) parts.push('UNIQUE')

  // DEFAULT — one owner, columnDefaultExpr, because release.js asks the same
  // question of the same field and a second copy of the rule would drift
  const expr = columnDefaultExpr(field)
  if (expr) parts.push(`DEFAULT ${expr}`)

  if (field.type.array) {
    parts.push(`CHECK (json_valid("${col}") AND json_type("${col}") = 'array')`)
  }

  // GENERATED (computed column) — from explicit @generated
  const gen = field.attributes.find(a => a.kind === 'generated')
  if (gen) {
    const storage = gen.stored ? 'STORED' : 'VIRTUAL'
    // `{a}` names a FIELD; a @map'd one has a different column, and SQLite
    // reads the field's name as a string literal rather than failing.
    parts.push(`GENERATED ALWAYS AS (${mapExprCols(gen.expr, cmap)}) ${storage}`)
  }

  // GENERATED from a schema function call — @funcName(arg1, arg2)
  // Expands the function's @@expr template, substituting {param} → "field"
  const call = field.attributes.find(a => a.kind === 'funcCall')
  if (call && schema) {
    const fn = schema.functions?.find(f => f.name === call.fn)
    if (fn) {
      let expr = fn.expr
      fn.params.forEach((p, i) => {
        expr = expr.replaceAll(`{${p.name}}`, `"${mapCol(cmap, call.args[i])}"`)
      })
      parts.push(`GENERATED ALWAYS AS (${expr}) STORED`)
    }
  }

  // @scale / @money — the column holds minor units and the promise is that what
  // goes in comes back. The round trip goes through a JS number at both ends, so
  // it stops being exact at 2^53: past that the rounded double is stored and a
  // different number is read back, silently (`FJS-583`). A CHECK rather than the
  // validator alone because four writers never reach the boundary — a migration,
  // a seed, a raw statement and `asSystem()`, which drops every rule this package
  // owns and cannot drop this one.
  // A scale is named into the constraint because nothing else in the DDL
  // differs between @scale(9) and @scale(6), and the differ reads only the DDL
  // (`FJS-D1335`).
  const scale = field.attributes.find(a => a.kind === 'scale')
  if (scale || field.attributes.some(a => a.kind === 'money'))
    parts.push(`${scale ? `CONSTRAINT ${quoteIdent(scaleConstraintName(col, scale.places))} ` : ''}` +
               `CHECK ("${col}" BETWEEN -${EXACT_INT_MAX} AND ${EXACT_INT_MAX})`)

  // @big — and the CHECK is emitted only where STRICT is off, which is the
  // opposite of the pair above and is a measurement rather than a judgement.
  // @scale's bound is NARROWER than the column's own, so nothing but a CHECK can
  // hold it; @big's bound IS the column's own, and STRICT already refuses every
  // way past it — a value beyond int64 (which SQLite otherwise demotes to REAL
  // 9.22e+18), a non-numeric string, and a fraction, each measured. So on a
  // STRICT table the CHECK's message never appears, and a constraint that
  // cannot fire is worse than none. `@@noStrict` is the one shape that turned
  // that off, and there it is the only thing standing between a wide column and
  // a silent REAL.
  if (!strict && field.attributes.some(a => a.kind === 'big'))
    parts.push(`CHECK ("${col}" IS NULL OR typeof("${col}") = 'integer')`)

  // @gt / @gte / @lt / @lte — for the writers no validator sees, as above.
  for (const { expr } of boundChecks(field)) parts.push(`CHECK (${expr})`)

  // CHECK
  const chk = field.attributes.find(a => a.kind === 'check')
  if (chk) parts.push(`CHECK (${chk.expr})`)

  return parts.join(' ')
}

// ─── Table constraints ────────────────────────────────────────────────────────

function tableConstraints(model, schema, pluralize = false) {
  const lines = []
  const cmap  = columnMapFor(model)

  // Composite primary key — if more than one @id field.
  //
  // The ORDER is `@@id`'s field list where the model declares one, and field
  // declaration order otherwise. They are two different facts: a primary key
  // builds an implicit index and an implicit index is prefix-matched, so
  // `PRIMARY KEY (orgId, userId)` answers `WHERE orgId = ?` and the swap does
  // not. With field-level `@id` alone there is nowhere to say it, which is what
  // `@@id` is for (`FJS-561`).
  const idOrder  = model.attributes.find(a => a.kind === 'id')?.fields
  const pkFields = model.fields.filter(f => f.attributes.find(a => a.kind === 'id'))
  if (pkFields.length > 1) {
    const names = idOrder ?? pkFields.map(f => f.name)
    const cols  = names.map(n => `"${mapCol(cmap, n)}"`).join(', ')
    lines.push(`  PRIMARY KEY (${cols})`)
  }

  // @@unique constraints
  for (const attr of model.attributes) {
    if (attr.kind === 'uniqueIndex') {
      const cols = attr.fields.map(f => `"${mapCol(cmap, f)}"`).join(', ')
      lines.push(`  UNIQUE (${cols})`)
    }
  }

  // @@check — the row invariants, emitted verbatim.
  //
  // The expression is written straight through because it is the author's SQL
  // and nothing here can judge it. The migrator compares CHECK text between the
  // pristine schema and the live table, so an edited expression rebuilds; both
  // sides are this emitter's own output, which is what makes a string
  // comparison exact there.
  for (const attr of model.attributes) {
    if (attr.kind === 'check') lines.push(`  CHECK (${mapExprCols(attr.expr, cmap)})`)
  }

  // @required(where: …) — required in the rows the predicate admits.
  //
  // A CHECK because that is the reach a boundary rule cannot have: a migration,
  // a seed, `asSystem()` and a raw statement are all held to it, which is the
  // same argument `example` reaches for `@@check` with. The boundary refuses
  // FIRST and names the field, which is the half a table constraint cannot do —
  // SQLite reports a violation by the constraint's source text and has no field
  // to blame.
  //
  // `NOT (pred) OR col IS NOT NULL` and not an equivalent with the operands the
  // other way round: this is the shape whose text the migrator compares, and
  // both sides of that comparison are this emitter's output.
  //
  // **An UNKNOWN predicate passes**, which is SQL's own answer and is stated
  // rather than discovered: if the predicate's own column is NULL the test is
  // NULL, `NOT NULL` is NULL, and a CHECK admits a row it cannot judge. The
  // rule is *required in the rows the predicate ADMITS*, and a row it cannot
  // decide about is not one of them.
  for (const field of model.fields) {
    const req = field.attributes.find(a => a.kind === 'required')
    if (!req?.whereSql) continue
    const col = fieldToColumnName(field)
    lines.push(`  CHECK (NOT (${mapExprCols(req.whereSql, cmap)}) OR "${col}" IS NOT NULL)`)
  }

  // @@arc — exclusive foreign keys, counted.
  //
  // SQLite spells a boolean as 0 or 1, so summing the IS NOT NULL tests counts
  // the set members and the comparison is the whole constraint. Derived rather
  // than written by the author, which is what a renamed column can be caught
  // against at parse; the migrator's CHECK-text comparison stays exact because
  // both sides are this emitter's output.
  for (const attr of model.attributes) {
    if (attr.kind === 'arc') lines.push(`  CHECK (${arcCheckExpr(attr, cmap)})`)
  }

  // Foreign keys from @relation attributes
  for (const field of model.fields) {
    const rel = field.attributes.find(a => a.kind === 'relation')
    if (!rel?.fields) continue  // skip back-reference fields (no fields: [...])
    if (rel.unenforced) continue  // enforced: false, or a Provider's reference under @@mirror

    // Resolve the TARGET's actual table name — @@map / pluralize aware.
    // Referencing the raw model name broke every FK on @@map'd schemas.
    const targetModel = schema?.models.find(m => m.name === field.type.name)
    // Each side takes its OWN model's map. `references:` names fields on the
    // TARGET, so mapping them through this model's would resolve a name that
    // happens to exist on both and leave the rest alone.
    const targetMap = targetModel ? columnMapFor(targetModel) : null
    const fromCols = rel.fields.map(f => `"${mapCol(cmap, f)}"`).join(', ')
    const toCols   = rel.references.map(f => `"${mapCol(targetMap, f)}"`).join(', ')
    const targetTable = targetModel ? modelToTableName(targetModel, pluralize) : field.type.name
    let fk = `  FOREIGN KEY (${fromCols}) REFERENCES "${targetTable}" (${toCols})`
    if (rel.onDelete) fk += ` ON DELETE ${rel.onDelete.toUpperCase().replace('SETNULL', 'SET NULL').replace('NOACTION', 'NO ACTION')}`
    if (rel.onUpdate) fk += ` ON UPDATE ${rel.onUpdate.toUpperCase().replace('SETNULL', 'SET NULL').replace('NOACTION', 'NO ACTION')}`
    lines.push(fk)
  }

  return lines
}

// ─── Enum CHECK constraint ────────────────────────────────────────────────────
// SQLite has no ENUM type — enforce via CHECK constraint

function enumCheck(field, schema) {
  if (field.type.kind !== 'enum') return null
  // An enum ARRAY is JSON text. `IN (...)` would compare the whole document
  // against a single value, so every non-empty array fails the constraint.
  // Reading its elements needs json_each, and a CHECK may not contain the
  // subquery that would take — membership is checked at the client boundary.
  if (field.type.array) return null
  const enumDef = schema.enums.find(e => e.name === field.type.name)
  if (!enumDef) return null
  // A member may be a quoted string, so it may hold an apostrophe. SQL escapes
  // one by doubling it; without this a member like `Don't ship` closes the
  // literal and the whole CREATE TABLE stops parsing.
  const values = enumDef.values.map(v => `'${String(v.name).replace(/'/g, "''")}'`).join(', ')
  return `  CHECK ("${fieldToColumnName(field)}" IN (${values}))`
}

// ─── What becomes a column ────────────────────────────────────────────────────
//
// The one answer, because two of them drift: CREATE TABLE and the rebuild's
// INSERT … SELECT have to name the same set, and SQLite resolves an unknown
// double-quoted identifier as a STRING LITERAL rather than erroring — so a
// disagreement copies the column's own name into every row instead of failing.
//
// @generated fields ARE columns — they become GENERATED ALWAYS AS. The rest of
// the exclusions are values that live somewhere else: a relation's key is on
// the other side, an implicit m2m is a join table, @edge/@scoped is a side
// table, @computed/@from/@derived are read-side only, and @transient is a
// payload key that is never stored at all.
export function isStoredField(f) {
  if (f.type.kind === 'relation' || f.type.kind === 'implicitM2M') return false
  return !f.attributes.find(a =>
    a.kind === 'computed'  || a.kind === 'from' || a.kind === 'derived' ||
    a.kind === 'transient' || a.kind === 'edge')
}

/**
 * `@point` → two generated columns, an index and the constraints that make the
 * pair mean something.
 *
 * The columns are VIRTUAL: they store nothing and the INDEX holds the numbers,
 * which is the whole reason a coordinate can live in one JSON value and still
 * be pruned by a b-tree. A query names the COLUMNS — measured, a WHERE that
 * repeats `json_extract(...)` instead reads as a full SCAN even with the index
 * present, because SQLite matches the column and not the expression.
 *
 * **The CHECK is written with `coalesce()` and that is load-bearing.** A CHECK
 * fails only on FALSE, so the natural spelling —
 * `json_type(site,'$.lat') IN ('integer','real')` — evaluates to NULL for an
 * object that has no `lat` at all and the row is ACCEPTED: `{}`,
 * `{"lat": 40.7}` and `{"latitude": …, "longitude": …}` all stored as rows with
 * no location, which is the same shape as a row that legitimately has none.
 * Coalescing the unknown to a value outside the admitted set is what turns
 * *cannot judge* into *refuse*.
 */
function pointDefs(model, cmap) {
  const cols = []
  const checks = []
  for (const field of model.fields) {
    const pt = field.attributes.find(a => a.kind === 'point')
    if (!pt) continue
    const src = fieldToColumnName(field)
    const [latCol, lngCol] = pointColumns(field.name, pt)
    const latPath = `json_extract("${src}", '$.${pt.lat}')`
    const lngPath = `json_extract("${src}", '$.${pt.lng}')`

    cols.push(`  "${latCol}" REAL GENERATED ALWAYS AS (${latPath}) VIRTUAL`)
    cols.push(`  "${lngCol}" REAL GENERATED ALWAYS AS (${lngPath}) VIRTUAL`)

    // Shape, then range. Both are the database's because four writers never
    // reach the boundary — a migration, a seed, a raw statement and
    // `asSystem()` — and `@point`'s promise is that a row either has a usable
    // coordinate or has none.
    checks.push(
      `  CHECK ("${src}" IS NULL OR (` +
      `json_type("${src}") = 'object'` +
      ` AND coalesce(json_type("${src}", '$.${pt.lat}'), '-') IN ('integer', 'real')` +
      ` AND coalesce(json_type("${src}", '$.${pt.lng}'), '-') IN ('integer', 'real')` +
      ` AND ${latPath} BETWEEN -90 AND 90` +
      ` AND ${lngPath} BETWEEN -180 AND 180))`)
  }
  return { cols, checks }
}

// What a refused point says to a person: the rule, in the model's own key names.
export function pointDefaultMessage(pt) {
  return `must be an object with a numeric ${pt.lat} (-90 to 90) and ${pt.lng} (-180 to 180)`
}

/**
 * `@vector(n)` → the length CHECK, and nothing else.
 *
 * No generated column and no index, which is where this parts company with
 * `@point` above. There is no b-tree over a 1536-dimensional distance to build:
 * measured at 0.1.9, `sqlite-vec`'s own `vec0` virtual table is exact brute
 * force and came out SLOWER than a plain scan at 50k rows, which is why
 * `FJS-D332` refused the shadow-table shape outright. What prunes a similarity
 * read here is the caller's own `where` — and that measured 3-4x on a quarter
 * of the rows, so the gate and the row policies in front of it are a speed-up
 * rather than a cost.
 *
 * The CHECK is the database's rather than the boundary's for the usual reason:
 * a migration, a seed, a raw statement and `asSystem()` never reach the
 * boundary. `typeof(...) = 'blob'` rides along because `length()` counts
 * CHARACTERS on a text value and bytes on a blob — under `@@noStrict` a text
 * value of the right character count would otherwise pass and then be read as
 * the wrong number of floats.
 *
 * A NULL column passes: an un-embedded row is a legitimate state, and it is the
 * READ that has to drop it rather than fail (`core/vector.js`).
 */
function vectorChecks(model) {
  const out = []
  for (const field of model.fields) {
    const vec = field.attributes.find(a => a.kind === 'vector')
    if (!vec) continue
    const src = fieldToColumnName(field)
    out.push(
      `  CHECK ("${src}" IS NULL OR (` +
      `typeof("${src}") = 'blob' AND length("${src}") = ${vec.dim * BYTES_PER_DIM}))`)
  }
  return out
}

/** The composite index every declared point earns, without anybody writing `@@index`. */
function pointIndexes(model, tableName, softDelete = false) {
  const cmap = columnMapFor(model)
  const soft = softDelete ? ` WHERE "${mapCol(cmap, 'deletedAt')}" IS NULL` : ''
  const out  = []
  for (const field of model.fields) {
    const pt = field.attributes.find(a => a.kind === 'point')
    if (!pt) continue
    const [latCol, lngCol] = pointColumns(field.name, pt)
    out.push(`CREATE INDEX IF NOT EXISTS "idx_${tableName}_${field.name}" ON "${tableName}" ("${latCol}", "${lngCol}")${soft};`)
  }
  return out
}

// ─── CREATE TABLE ─────────────────────────────────────────────────────────────

function createTable(model, schema, tableName, pluralize = false) {  // schema needed for funcCall expansion; tableName pre-derived
  const strict = isStrict(model)

  const columnFields = model.fields.filter(isStoredField)

  const pkCount      = model.fields.filter(f => f.attributes.some(a => a.kind === 'id')).length
  const cmap         = columnMapFor(model)
  const colDefs      = columnFields.map(f => columnDef(f, schema, pkCount > 1, strict, cmap))
  const enumChecks   = columnFields.map(f => enumCheck(f, schema)).filter(Boolean)
  const constraints  = tableConstraints(model, schema, pluralize)
  const points       = pointDefs(model, columnMapFor(model))
  const vectors      = vectorChecks(model)
  const allDefs      = [...colDefs, ...points.cols, ...enumChecks, ...points.checks, ...vectors, ...constraints]

  const strictClause = strict ? ' STRICT' : ''
  const body = allDefs.join(',\n')

  return `CREATE TABLE IF NOT EXISTS "${tableName}" (\n${body}\n)${strictClause};`
}

// ─── CREATE INDEX ─────────────────────────────────────────────────────────────

function createIndexes(model, softDelete = false, tableName) {
  const lines = pointIndexes(model, tableName, softDelete)
  const cmap  = columnMapFor(model)
  const soft  = softDelete ? `"${mapCol(cmap, 'deletedAt')}" IS NULL` : null

  for (const attr of model.attributes) {
    if (attr.kind !== 'index') continue
    // A direction is part of what the index IS. SQLite walks a b-tree in either
    // direction, so `DESC` earns its place on a COMPOSITE index whose columns
    // disagree — which is the shape a caller declares it for. The index NAME is
    // derived from the field list and not from this, so adding a direction does
    // not rename an existing index; the migrator sees the change through
    // `indexKey`, which carries the sorts.
    const cols = attr.fields
      .map((f, i) => `"${mapCol(cmap, f)}"${attr.sorts?.[i] ? ` ${attr.sorts[i]}` : ''}`)
      .join(', ')

    // Partial indexes on soft-delete tables — only index live rows. Smaller
    // index, better cache fit, and reachable because every read on such a model
    // carries the same clause.
    //
    // A DECLARED predicate (@@index(where:)) is ANDed with it rather than
    // replacing it: the soft-delete clause is what makes the index reachable on
    // such a model at all, so honouring the declaration by dropping it would
    // silently un-optimize every read. `whereSql` is the parser's own compiled
    // output — the same compiler a query goes through — which is what makes the
    // two byte-identical and therefore matchable.
    //
    // Not on the index retention derives (FJS-D849): the sweep reads
    // soft-deleted rows too, so a partial one never serves it.
    const parts = [attr.generated === 'retention' ? null : soft, mapExprCols(attr.whereSql, cmap)].filter(Boolean)
    const where = parts.length === 0 ? ''
                : parts.length === 1 ? ` WHERE ${parts[0]}`
                : ` WHERE ${parts.map(p => `(${p})`).join(' AND ')}`

    lines.push(`CREATE INDEX IF NOT EXISTS "idx_${tableName}_${attr.fields.join('_')}" ON "${tableName}" (${cols})${where};`)
  }

  // @@unique([cols], where: …) — a CREATE UNIQUE INDEX, never a table
  // constraint, because no dialect takes a predicate on one.
  //
  // The soft-delete clause is NOT ANDed in, and that is the one line this
  // feature turns on. On an @@index the AND is an optimization — the clause is
  // what makes the index reachable on such a model. On a UNIQUE index the
  // predicate IS the constraint, so ANDing it is FJS-204's rejected derivation
  // arriving through the back door: the deleted row stops holding its @unique
  // slot, and SoftDeletedUniqueError can never fire because the index no longer
  // covers the row that would raise it. An author who wants uniqueness among
  // live rows writes `deletedAt == null` themselves, and then they have said it.
  for (const attr of model.attributes) {
    if (attr.kind !== 'partialUnique') continue
    const cols = attr.fields.map(f => `"${mapCol(cmap, f)}"`).join(', ')
    // `uniq_` and not `idx_`, because the two are different KINDS of thing over
    // the same columns and both are legitimate on one model: `@@index([a])` is
    // the ordinary lookup and `@@unique([a], where: …)` is *at most one row
    // where the predicate holds*. Sharing the derivation made the second
    // undeclarable, and the refusal offered two ways out — different columns,
    // or one predicate covering both — neither of which exists for that pair
    // (`FJS-614`). A partial unique covers only the rows its predicate admits,
    // so it cannot stand in for the lookup, which is why `advise` counts one as
    // foreign-key coverage only over the predicate every `@@index` here carries.
    //
    // The prefix IS the ownership test in `migrate.js`, so a new one has to be
    // recognized there or litestone stops dropping its own index.
    lines.push(`CREATE UNIQUE INDEX IF NOT EXISTS "uniq_${tableName}_${attr.fields.join('_')}" ON "${tableName}" (${cols}) WHERE ${mapExprCols(attr.whereSql, cmap)};`)
  }

  // Auto-generate a partial index on deletedAt itself for soft-delete tables.
  // Makes WHERE deletedAt IS NULL counts and existence checks very fast.
  if (softDelete) {
    const dc = mapCol(cmap, 'deletedAt')
    lines.push(`CREATE INDEX IF NOT EXISTS "idx_${tableName}_deletedAt" ON "${tableName}" ("${dc}") WHERE "${dc}" IS NULL;`)
  }

  return lines
}

// ─── CREATE VIRTUAL TABLE (FTS5) ──────────────────────────────────────────────

function createFts(model, tableName) {
  const fts = model.attributes.find(a => a.kind === 'fts')
  if (!fts) return null

  const cmap = columnMapFor(model)
  // COLUMN names, not field names: external content reads the source table by
  // the FTS table's own column names, so a field name under @map failed every
  // read and every rebuild with `no such column: T.<field>` (FJS-1467).
  // search() addresses the index by position and rowid, never by name.
  // QUOTED, like every other identifier this file emits: a column named for a
  // keyword — a message's `from` and `to` — was a syntax error in the trigger
  // bodies, and the whole migration failed on it (FJS-1952).
  const contentCols   = fts.fields.map(f => `"${mapCol(cmap, f)}"`).join(', ')
  // Keyed on the source row's real rowid, never on `id`: an FTS5 rowid is an
  // integer, so a String id (uuid/ulid, which @@sync needs) failed every INSERT
  // with `datatype mismatch`. Holds because litestone emits no WITHOUT ROWID table.
  const rowidCol      = 'rowid'
  const hasSoftDelete = model.attributes.some(a => a.kind === 'softDelete')
  // unicode61 is FTS5's implicit default — only emit a tokenize clause when
  // the user picked something else. Keeps the DDL clean for the common case
  // and avoids relying on us hardcoding the same default FTS5 uses internally.
  const tokenize = fts.tokenize && fts.tokenize !== 'unicode61'
    ? `,\n  tokenize='${fts.tokenize}'`
    : ''
  const oldVals = fts.fields.map(f => `old."${mapCol(cmap, f)}"`).join(', ')
  const newVals = fts.fields.map(f => `new."${mapCol(cmap, f)}"`).join(', ')

  // The index mirrors the table row for row, soft-deleted rows included, and
  // the ONE reader — search() — excludes them in its own WHERE, which is also
  // what makes its withDeleted/onlyDeleted options mean anything.
  //
  // Keeping deleted rows out of the index instead costs a second owner of the
  // same decision, and that is what made @@softDelete + @@fts unusable: this
  // unconditional AFTER UPDATE trigger and an AFTER UPDATE OF "deletedAt" one
  // BOTH fired on a soft delete, issuing two 'delete' commands for one docid.
  // FTS5 answers that with `database disk image is malformed` — a message
  // naming neither the model, the FTS table, nor the two attributes that
  // cannot both be declared, so every remove() on such a model read as a
  // corrupt database file.
  const parts = [
    `CREATE VIRTUAL TABLE IF NOT EXISTS "${tableName}_fts" USING fts5(`,
    `  ${contentCols},`,
    `  content="${tableName}",`,
    `  content_rowid=${rowidCol}${tokenize}`,
    `);`,
    ``,
    `-- Triggers to keep FTS index in sync.`,
    `-- Dropped first: IF NOT EXISTS keeps a stale body forever, and a trigger is`,
    `-- cheap to recreate, so re-applying the DDL repairs a wrong trigger set.`,
    `DROP TRIGGER IF EXISTS "${tableName}_fts_insert";`,
    `DROP TRIGGER IF EXISTS "${tableName}_fts_delete";`,
    `DROP TRIGGER IF EXISTS "${tableName}_fts_update";`,
    ...(hasSoftDelete ? [
      `DROP TRIGGER IF EXISTS "${tableName}_fts_soft_delete";`,
      `DROP TRIGGER IF EXISTS "${tableName}_fts_restore";`,
    ] : []),
    `CREATE TRIGGER "${tableName}_fts_insert" AFTER INSERT ON "${tableName}" BEGIN`,
    `  INSERT INTO "${tableName}_fts"(rowid, ${contentCols}) VALUES (new.${rowidCol}, ${newVals});`,
    `END;`,
    `CREATE TRIGGER "${tableName}_fts_delete" AFTER DELETE ON "${tableName}" BEGIN`,
    `  INSERT INTO "${tableName}_fts"("${tableName}_fts", rowid, ${contentCols}) VALUES ('delete', old.${rowidCol}, ${oldVals});`,
    `END;`,
    `CREATE TRIGGER "${tableName}_fts_update" AFTER UPDATE ON "${tableName}" BEGIN`,
    `  INSERT INTO "${tableName}_fts"("${tableName}_fts", rowid, ${contentCols}) VALUES ('delete', old.${rowidCol}, ${oldVals});`,
    `  INSERT INTO "${tableName}_fts"(rowid, ${contentCols}) VALUES (new.${rowidCol}, ${newVals});`,
    `END;`,
  ]

  return parts.join('\n')
}

// ─── The shared search index (FJS-D970) ──────────────────────────────────────
//
// One FTS5 table holding every @@fts model's rows, so bm25 ranks them on one
// scale: the same text scored −0.981 as an issue title and −3.287 as a comment
// body on two per-model indexes, and −6.925 as both on this one. Membership is
// `@@fts`, the title is the `@@label` column, the body is the @@fts columns
// joined. Mirrors the table row for row — soft-deleted rows included — and
// `$search` grades each hit through its model's own `visibleWhere`, the same
// reason the per-model index above keeps them.
//
// Not external-content: the rows span tables, so there is no one content table
// to point at. That is why a migration backfills with `searchBackfillSql` where
// a per-model index says 'rebuild'.

export const SEARCH_TABLE   = '_search'
export const SEARCH_COLUMNS = Object.freeze(['model', 'rid', 'title', 'body'])
// 10, not the 3 the gate first chose: under trigram a corpus of 40 rows sharing
// one word let a bare body edge a title carrying four other words at 3 (−2.046
// against −2.036); 5 and 10 hold, and 10 is the margin the paper measured.
// `model` is 0: it is indexed only so `$search({ models })` can narrow inside
// the MATCH, and a model's name is not evidence a row is about the words.
export const SEARCH_WEIGHTS = Object.freeze({ model: 0, title: 10 })

// bm25() takes one weight PER DECLARED COLUMN, UNINDEXED ones included, so the
// title's weight is the third argument. `bm25(_search, 3, 1)` weights `model`
// and not the title, which is what the gate's first run did. Placed by name.
export function searchRankExpr() {
  return `bm25(${quoteIdent(SEARCH_TABLE)}, ${SEARCH_COLUMNS.map(c => (SEARCH_WEIGHTS[c] ?? 1).toFixed(1)).join(', ')})`
}

// The one reader of `multisearch: false` (FJS-D2301): every trigger, backfill
// and `$search` branch goes through here, so a second reader is a model half in.
export function isSearchModel(model) {
  return model.attributes.some(a => a.kind === 'fts' && a.multisearch !== false) &&
    !model.attributes.some(a => a.kind === 'external')
}

export function searchModels(schema) {
  return schema.models.filter(isSearchModel)
}

// The one own column a consumer that needs a single column reads off `@@label`
// (the shared search index's title, the column an `open` set writes typed text
// to): the first part that is not a hop.
export function labelColumn(attr) {
  return attr?.parts?.find(p => !p.via)?.field ?? null
}

// The title column and the body columns of one model, as SQL column names.
export function searchColumnsFor(model) {
  const cmap  = columnMapFor(model)
  const fts   = model.attributes.find(a => a.kind === 'fts')
  const label = model.attributes.find(a => a.kind === 'labelField')
  if (!isSearchModel(model) || !labelColumn(label)) return null
  return { title: mapCol(cmap, labelColumn(label)), body: fts.fields.map(f => mapCol(cmap, f)) }
}

// trigram whatever the models' own tokenizers: a short word is then a match
// rather than FJS-2332's scan, and the gate ranked the same under unicode61.
// `model` is indexed: UNINDEXED, a filter on it runs after the MATCH has walked
// every model's postings, so one small model paid for the largest (FJS-2845).
export function createSearchIndex() {
  return [
    `CREATE VIRTUAL TABLE IF NOT EXISTS ${quoteIdent(SEARCH_TABLE)} USING fts5(`,
    `  model, rid UNINDEXED, title, body,`,
    `  tokenize='trigram'`,
    `);`,
  ].join('\n')
}

const searchBodyExpr = (prefix, cols) =>
  cols.map(c => `COALESCE(${prefix}${quoteIdent(c)}, '')`).join(` || ' ' || `)

export function searchTriggerNames(tableName) {
  return ['insert', 'delete', 'update'].map(v => `${tableName}_search_${v}`)
}

function createSearchTriggers(model, tableName) {
  const cols = searchColumnsFor(model)
  if (!cols) return null
  const accessor = modelToAccessor(model.name)
  const [ins, del, upd] = searchTriggerNames(tableName)
  // Dropped first for the same reason the per-model triggers are: IF NOT EXISTS
  // keeps a stale body forever.
  return [
    `DROP TRIGGER IF EXISTS ${quoteIdent(ins)};`,
    `DROP TRIGGER IF EXISTS ${quoteIdent(del)};`,
    `DROP TRIGGER IF EXISTS ${quoteIdent(upd)};`,
    `CREATE TRIGGER ${quoteIdent(ins)} AFTER INSERT ON ${quoteIdent(tableName)} BEGIN`,
    `  INSERT INTO ${quoteIdent(SEARCH_TABLE)}(model, rid, title, body) VALUES ('${accessor}', new.rowid, new.${quoteIdent(cols.title)}, ${searchBodyExpr('new.', cols.body)});`,
    `END;`,
    `CREATE TRIGGER ${quoteIdent(del)} AFTER DELETE ON ${quoteIdent(tableName)} BEGIN`,
    `  DELETE FROM ${quoteIdent(SEARCH_TABLE)} WHERE model = '${accessor}' AND rid = old.rowid;`,
    `END;`,
    `CREATE TRIGGER ${quoteIdent(upd)} AFTER UPDATE ON ${quoteIdent(tableName)} BEGIN`,
    `  DELETE FROM ${quoteIdent(SEARCH_TABLE)} WHERE model = '${accessor}' AND rid = old.rowid;`,
    `  INSERT INTO ${quoteIdent(SEARCH_TABLE)}(model, rid, title, body) VALUES ('${accessor}', new.rowid, new.${quoteIdent(cols.title)}, ${searchBodyExpr('new.', cols.body)});`,
    `END;`,
  ].join('\n')
}

// Re-index one model's rows: after a rebuild renumbered its rowids, after its
// title or body columns changed, or when the index itself is new.
export function searchBackfillSql(model, tableName) {
  const cols = searchColumnsFor(model)
  if (!cols) return []
  const accessor = modelToAccessor(model.name)
  return [
    `DELETE FROM ${quoteIdent(SEARCH_TABLE)} WHERE model = '${accessor}';`,
    `INSERT INTO ${quoteIdent(SEARCH_TABLE)}(model, rid, title, body) SELECT '${accessor}', rowid, ${quoteIdent(cols.title)}, ${searchBodyExpr('', cols.body)} FROM ${quoteIdent(tableName)};`,
  ]
}


// ─── The stamp columns ────────────────────────────────────────────────────────
// A field carrying `@updatedAt` is stamped by the CLIENT, on create and on
// update alike, from the clock that client was given (`FJS-531`). It used to be
// an AFTER UPDATE trigger, which could only ever read SQLite's own clock — so a
// suite that froze the clock still got today, and the crossing a frozen clock
// exists to stage could not be staged. `litestone migrate` retires an existing
// trigger; the walk that does it is `droppedTriggers` in `migrate.js`.
//
// The ATTRIBUTE decides, and the name `updatedAt` is a fallback for a schema
// relying on it. Binding to the name alone made the attribute decorative
// wherever the two agreed and a silent no-op wherever they did not: a second
// stamp column compiled, read as though it worked and never moved, while the
// DEFAULT on insert left every row carrying a plausible timestamp that had
// simply stopped advancing (FJS-394).
//
// The column DEFAULT stays and is the floor for a write that does not come
// through the client: a raw INSERT still stamps. A raw UPDATE does not, and
// that is the price of the clock being readable.
//
// `@@external` answers none: generateDDL emits nothing for that table, so the
// client must not stamp a column litestone does not own.

// One field's answer, so the client can ask it per field while `updatedAtFields`
// asks it per model.
export function isUpdatedAtField(field) {
  return (field.attributes ?? []).some(a => a.kind === 'updatedAt') ||
         (field.name === 'updatedAt' && field.type?.name === 'DateTime')
}

export function updatedAtFields(model) {
  if ((model.attributes ?? []).some(a => a.kind === 'external')) return []
  return (model.fields ?? []).filter(isUpdatedAtField)
}

// ─── Topological sort ─────────────────────────────────────────────────────────
// Emit tables in FK dependency order so FOREIGN KEY references are always valid
// Uses Kahn's algorithm — also detects circular references

function topoSort(models) {
  const nameToModel = new Map(models.map(m => [m.name, m]))
  const deps = new Map(models.map(m => {
    const foreignRefs = m.fields
      .filter(f => f.type.kind === 'relation' && f.attributes.find(a => a.kind === 'relation' && a.fields))
      .map(f => f.type.name)
      .filter(name => nameToModel.has(name) && name !== m.name)
    return [m.name, new Set(foreignRefs)]
  }))

  const sorted  = []
  const ready   = models.filter(m => deps.get(m.name).size === 0).map(m => m.name)
  const inDegree = new Map([...deps.entries()].map(([k, v]) => [k, v.size]))

  // Build reverse graph: who depends on me
  const dependents = new Map(models.map(m => [m.name, []]))
  for (const [name, d] of deps) {
    for (const dep of d) dependents.get(dep)?.push(name)
  }

  while (ready.length) {
    const name = ready.shift()
    sorted.push(nameToModel.get(name))
    for (const dep of dependents.get(name) ?? []) {
      inDegree.set(dep, inDegree.get(dep) - 1)
      if (inDegree.get(dep) === 0) ready.push(dep)
    }
  }

  if (sorted.length !== models.length) {
    // Circular FK references (e.g. Account.ownerId → User, User.accountId →
    // Account) are legal in SQLite: CREATE TABLE may reference a table that
    // doesn't exist yet — FKs resolve lazily at DML time. Emit the models
    // stuck in the cycle in declaration order instead of failing. Kahn's
    // output above still orders everything OUTSIDE the cycle correctly.
    const emitted = new Set(sorted.map(m => m.name))
    const cyclic  = models.filter(m => !emitted.has(m.name))
    if (typeof console !== 'undefined') {
      console.warn(
        `[litestone] Circular foreign key reference between: ${cyclic.map(m => m.name).join(', ')} — ` +
        `emitting in declaration order (SQLite resolves FKs lazily, so this is safe).`
      )
    }
    sorted.push(...cyclic)
  }

  return sorted
}

// ─── Implicit M2M ─────────────────────────────────────────────────────────────
// Detect mutual Model[] fields (no @relation) and generate a join table for each.
// Join table name: _modela_modelb (alphabetical, lowercase)
// Columns:        modelaId, modelbId (camelCase of model name + "Id")

// Detect implicit many-to-many relations — one entry per RELATION, not per
// model pair. Labeled relations (@relation("members") / @relation(name: "members"))
// pair by label, so two models can carry several m2m relations side by side,
// including self-relations (Tag ↔ Tag).
//
// Join table naming (Prisma parity for labeled relations):
//   unlabeled, distinct models →  _modela_modelb   cols: modelaId / modelbId  (legacy)
//   labeled                    →  _<label>          cols: "A" / "B"            (Prisma layout)
//   self (labeled or not)      →  cols "A" / "B"    ("A" = first-declared field's far side)
//
// "A" is the alphabetically-first model (Prisma convention), so existing
// Prisma SQLite files line up byte-for-byte with labeled relations.

const relLabel = (field) => field.attributes?.find(a => a.kind === 'relation')?.name ?? null

// The @id field of a model, as { name, type } for the join table's FK column.
//
// Both are carried on the pair rather than assumed. The join table used to
// declare `"postId" INTEGER … REFERENCES "post"("id")` whatever the models
// said, so a schema whose ids are `String @id @default(uuid())` — which is
// every app in this repo — got a STRICT table that refused its own keys:
// `cannot store TEXT value in INTEGER column _post_tag.postId`, on the first
// connect, naming a table nobody wrote.
function joinKeyOf(model, modelName) {
  const pk = model?.fields.find(f => f.attributes.some(a => a.kind === 'id'))
  if (!pk) return { name: 'id', type: 'INTEGER' }
  return { name: pk.name, type: sqlType(pk.type) }
}

export function detectM2MPairs(schema, pluralize = false) {
  const rels = []
  const seen = new Set()

  for (const model of schema.models) {
    for (const field of model.fields) {
      if (field.type.kind !== 'implicitM2M') continue
      const label  = relLabel(field)
      const target = schema.models.find(m => m.name === field.type.name)
      if (!target) continue
      const self   = target.name === model.name

      // Find the mirror field: same label (or both unlabeled), pointing back.
      const mirror = self
        ? model.fields.find(f => f !== field && f.type.kind === 'implicitM2M' && f.type.name === model.name && relLabel(f) === label)
        : target.fields.find(f => f.type.kind === 'implicitM2M' && f.type.name === model.name && relLabel(f) === label)
      if (!mirror) continue   // parser validation reports this — skip here

      // Dedupe: one entry per relation (label + sorted models, or self field pair)
      const [a, b] = [model.name, target.name].sort()
      const key = self
        ? `${a}__${a}__${label ?? [field.name, mirror.name].sort().join('~')}`
        : `${a}__${b}__${label ?? ''}`
      if (seen.has(key)) continue
      seen.add(key)

      const mA = schema.models.find(m => m.name === a)
      const mB = schema.models.find(m => m.name === b)
      const tableA = mA ? modelToTableName(mA, pluralize) : a
      const tableB = mB ? modelToTableName(mB, pluralize) : b
      const keyA   = joinKeyOf(mA, a)
      const keyB   = joinKeyOf(mB, b)

      if (self) {
        // Deterministic direction: first-DECLARED field is the "A end" —
        // traversing it returns ids stored in column "A".
        const fields   = model.fields.filter(f => f.type.kind === 'implicitM2M' && f.type.name === model.name && relLabel(f) === label)
        const [f1, f2] = fields          // declaration order
        rels.push({
          relName: label, self: true,
          modelA: a, modelB: b, tableA, tableB,
          pkA: keyA.name, pkB: keyB.name, typeA: keyA.type, typeB: keyB.type,
          joinTable: label ? `_${label}` : `_${a.toLowerCase()}_${b.toLowerCase()}`,
          colA: 'A', colB: 'B',
          fieldA: f2?.name ?? null,   // field on modelA whose join column is colA…
          fieldB: f1?.name ?? null,   // …see buildRelationMap for the self mapping
          selfFields: { [f1.name]: { selfKey: 'B', targetKey: 'A' },
                        ...(f2 ? { [f2.name]: { selfKey: 'A', targetKey: 'B' } } : {}) },
        })
      } else {
        const fieldOnA = (model.name === a ? field : mirror).name
        const fieldOnB = (model.name === a ? mirror : field).name
        const labeled  = label != null
        rels.push({
          relName: label, self: false,
          modelA: a, modelB: b, tableA, tableB,
          pkA: keyA.name, pkB: keyB.name, typeA: keyA.type, typeB: keyB.type,
          joinTable: labeled ? `_${label}` : `_${a.toLowerCase()}_${b.toLowerCase()}`,
          colA: labeled ? 'A' : a.charAt(0).toLowerCase() + a.slice(1) + 'Id',
          colB: labeled ? 'B' : b.charAt(0).toLowerCase() + b.slice(1) + 'Id',
          fieldA: fieldOnA,
          fieldB: fieldOnB,
        })
      }
    }
  }
  return rels
}

export function generateJoinTableDDL(pair, ifNotExists = true) {
  const ie = ifNotExists ? 'IF NOT EXISTS ' : ''
  // @edge columns decorating this join (added by collectEdges via generateDDL).
  const edgeCols = (pair.edgeColumns ?? []).map(c => `${c},`)
  return [
    `CREATE TABLE ${ie}"${pair.joinTable}" (`,
    `  "${pair.colA}" ${pair.typeA ?? 'INTEGER'} NOT NULL REFERENCES "${pair.tableA ?? pair.modelA}"("${pair.pkA ?? 'id'}") ON DELETE CASCADE,`,
    `  "${pair.colB}" ${pair.typeB ?? 'INTEGER'} NOT NULL REFERENCES "${pair.tableB ?? pair.modelB}"("${pair.pkB ?? 'id'}") ON DELETE CASCADE,`,
    ...edgeCols,
    `  PRIMARY KEY ("${pair.colA}", "${pair.colB}")`,
    `) STRICT;`,
    `CREATE INDEX IF NOT EXISTS "${pair.joinTable}_${pair.colB}_idx" ON "${pair.joinTable}"("${pair.colB}");`,
  ].join('\n')
}

// ─── @edge / @scoped storage ──────────────────────────────────────────────────
// An @edge value lives on a relationship, never on its host row. Two shapes:
//   decorate   — columns added to an existing implicit-m2m join table (the ref
//                already has a mutual Model[] relation to the host)
//   create-own — a dedicated side table (hostId, dimId, <cols>) when no such
//                relation exists (the @scoped / personalization case)
// Both are byte-for-byte the explicit join model you'd hand-write, so eject is
// a rename with no data migration.

const _lowerFirst = s => s.charAt(0).toLowerCase() + s.slice(1)

// Every @edge field across the schema, with its resolved descriptor.
export function collectEdges(schema) {
  const edges = []
  for (const model of schema.models) {
    for (const field of model.fields) {
      const e = field.attributes.find(a => a.kind === 'edge')
      if (!e) continue
      edges.push({ hostModel: model, hostName: model.name, field, ...e })
    }
  }
  return edges
}

// Classify each edge as decorate (matches an m2m pair) or create-own (its own
// side table), returning { pairs, ownGroups } ready for DDL. Mutates pairs by
// attaching `.edgeColumns`.
export function planEdgeStorage(schema, m2mPairs, pluralize = false) {
  const ownGroups = new Map()   // sideTable → { sideTable, hostTable, dimTable, hostCol, dimCol, cols }
  for (const edge of collectEdges(schema)) {
    const refModel = schema.models.find(m => m.name === edge.ref)
    const pair = m2mPairs.find(p => {
      const set = new Set([p.modelA, p.modelB])
      return set.has(edge.hostName) && set.has(edge.ref)
    })
    const colDef = columnDef(edge.field, schema)
    if (pair) {
      (pair.edgeColumns ??= []).push(colDef)
    } else {
      const hostTable = modelToTableName(edge.hostModel, pluralize)
      const dimTable  = refModel ? modelToTableName(refModel, pluralize) : edge.ref
      const hostCol   = `${_lowerFirst(edge.hostName)}Id`
      const dimCol    = edge.key
      const [la, lb]  = [edge.hostName, edge.ref].map(_lowerFirst).sort()
      const sideTable = `_${la}_${lb}`
      // Same rule as the m2m join table: the FK takes the referenced model's
      // own @id name and type, never the literal `id INTEGER`.
      const hostKey   = joinKeyOf(edge.hostModel, edge.hostName)
      const dimKey    = joinKeyOf(refModel, edge.ref)
      const g = ownGroups.get(sideTable) ?? {
        sideTable, hostTable, dimTable, hostCol, dimCol, cols: [],
        hostPk: hostKey.name, dimPk: dimKey.name, hostType: hostKey.type, dimType: dimKey.type,
      }
      g.cols.push(colDef)
      ownGroups.set(sideTable, g)
    }
  }
  return { pairs: m2mPairs, ownGroups: [...ownGroups.values()] }
}

// Runtime edge map: per-model, per-field storage descriptor the client uses to
// read/write/filter edge values. Naming here is authoritative — it MUST match the
// DDL (join columns from detectM2MPairs, side tables from planEdgeStorage), so
// both derive from the same helpers.
//   decorate → { storage, table: <joinTable>, hostCol, dimCol, col, ... }
//   own      → { storage, table: <sideTable>, hostCol, dimCol, col, hostTable, dimTable, ... }
export function buildEdgeMap(schema, pluralize = false) {
  const m2mPairs = detectM2MPairs(schema, pluralize)
  const map = {}
  for (const edge of collectEdges(schema)) {
    const host     = edge.hostName
    const refModel = schema.models.find(m => m.name === edge.ref)
    const pair = m2mPairs.find(p => {
      const s = new Set([p.modelA, p.modelB])
      return s.has(host) && s.has(edge.ref)
    })
    let desc
    if (pair) {
      const hostCol = host      === pair.modelA ? pair.colA : pair.colB
      const dimCol  = edge.ref  === pair.modelA ? pair.colA : pair.colB
      desc = { storage: 'decorate', table: pair.joinTable, hostCol, dimCol }
    } else {
      const hostTable = modelToTableName(edge.hostModel, pluralize)
      const dimTable  = refModel ? modelToTableName(refModel, pluralize) : edge.ref
      const [la, lb]  = [host, edge.ref].map(_lowerFirst).sort()
      desc = { storage: 'own', table: `_${la}_${lb}`, hostCol: `${_lowerFirst(host)}Id`, dimCol: edge.key, hostTable, dimTable }
    }
    const defAttr = edge.field.attributes.find(a => a.kind === 'default')
    desc = {
      ...desc,
      field: edge.field.name, col: edge.field.name, type: edge.field.type,
      ref: edge.ref, key: edge.key, as: edge.as, onMissing: edge.onMissing, auth: edge.auth,
      default: defAttr ? defAttr.value : undefined,
    }
    ;(map[host] ??= {})[edge.field.name] = desc
  }
  return map
}

export function generateEdgeSideTableDDL(g, ifNotExists = true) {
  const ie = ifNotExists ? 'IF NOT EXISTS ' : ''
  return [
    `CREATE TABLE ${ie}"${g.sideTable}" (`,
    `  "${g.hostCol}" ${g.hostType ?? 'INTEGER'} NOT NULL REFERENCES "${g.hostTable}"("${g.hostPk ?? 'id'}") ON DELETE CASCADE,`,
    `  "${g.dimCol}" ${g.dimType ?? 'INTEGER'} NOT NULL REFERENCES "${g.dimTable}"("${g.dimPk ?? 'id'}") ON DELETE CASCADE,`,
    ...g.cols.map(c => `${c},`),
    `  PRIMARY KEY ("${g.hostCol}", "${g.dimCol}")`,
    `) STRICT;`,
    `CREATE INDEX IF NOT EXISTS "${g.sideTable}_${g.dimCol}_idx" ON "${g.sideTable}"("${g.dimCol}");`,
  ].join('\n')
}

// ─── CREATE VIEW ─────────────────────────────────────────────────────────────
// Regular (non-materialized) views — pure SQL sugar, read-only.
// The @@sql body is embedded verbatim into CREATE VIEW.
// View fields are not used for DDL — they're just for the schema AST / type info.

function createView(view) {
  const sql = view.sql.trim().replace(/;$/, '')  // strip trailing semicolon if present
  return `CREATE VIEW IF NOT EXISTS "${view.name}" AS\n${sql};`
}

// ─── MATERIALIZED VIEW ────────────────────────────────────────────────────────
// Materialized views are real tables. TWO refresh strategies, and the schema
// already says which without a second word for it: `@@refreshOn` names source
// models and installs triggers, and its absence means the table is rebuilt when
// `refresh()` is called.
//
// Either way the refresh is a full rebuild — DELETE + re-INSERT from `@@sql`.
// Simpler and safer than incremental updates for aggregation queries.
//
// What the trigger strategy costs is why the other one exists: SQLite fires a
// ROW trigger, so a `createMany` of 10,000 rows re-aggregates the source 10,000
// times, synchronously, inside the write's own transaction (`FJS-971`).
//
// DDL emitted:
//   CREATE TABLE "viewName" (field columns...) STRICT;
//   CREATE TRIGGER "viewName_refresh_on_source_insert" AFTER INSERT ON "source" ...
//   CREATE TRIGGER "viewName_refresh_on_source_update" AFTER UPDATE ON "source" ...
//   CREATE TRIGGER "viewName_refresh_on_source_delete" AFTER DELETE ON "source" ...

function createMaterializedView(view) {
  const lines = []

  // ── Table definition ──────────────────────────────────────────────────────

  const colDefs = view.fields.map(f => {
    const sqlT = TYPE_MAP[f.type.name] ?? 'TEXT'
    const notNull = !f.type.optional ? ' NOT NULL' : ''
    return `  "${f.name}" ${sqlT}${notNull}`
  })

  lines.push(
    `-- Materialized view: ${view.name}`,
    view.refreshOn.length
      ? `-- Kept in sync with: ${view.refreshOn.join(', ')}`
      : `-- Refreshed on demand: db.${view.name}.refresh()`,
    `CREATE TABLE IF NOT EXISTS "${view.name}" (`,
    colDefs.join(',\n'),
    `) STRICT;`,
  )

  // ── Refresh triggers — one set per @@refreshOn source ────────────────────
  // Each trigger does a full DELETE + re-INSERT from the @@sql query.

  const refreshSql = view.sql.trim().replace(/;$/, '')

  for (const source of view.refreshOn) {
    const base = `"${view.name}_refresh_on_${source}`

    lines.push(
      ``,
      `-- Refresh ${view.name} on any write to ${source}`,
      `CREATE TRIGGER IF NOT EXISTS ${base}_insert" AFTER INSERT ON "${source}" BEGIN`,
      `  DELETE FROM "${view.name}";`,
      `  INSERT INTO "${view.name}" ${refreshSql};`,
      `END;`,
      `CREATE TRIGGER IF NOT EXISTS ${base}_update" AFTER UPDATE ON "${source}" BEGIN`,
      `  DELETE FROM "${view.name}";`,
      `  INSERT INTO "${view.name}" ${refreshSql};`,
      `END;`,
      `CREATE TRIGGER IF NOT EXISTS ${base}_delete" AFTER DELETE ON "${source}" BEGIN`,
      `  DELETE FROM "${view.name}";`,
      `  INSERT INTO "${view.name}" ${refreshSql};`,
      `END;`,
    )
  }

  return lines.join('\n')
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Generate full SQLite DDL from a parsed schema.
 *
 * @param {object} schema  — output of parse()
 * @param {object} options
 * @param {boolean} options.foreignKeys  — emit PRAGMA foreign_keys = ON (default true)
 * @param {boolean} options.ifNotExists  — use CREATE TABLE IF NOT EXISTS (default true)
 * @returns {string}  complete DDL script
 */
export function generateDDL(schema, { foreignKeys = true, pluralize = false } = {}) {
  const sections = []

  if (foreignKeys) {
    sections.push('PRAGMA foreign_keys = ON;')
  }

  const sorted = topoSort(schema.models)

  // Before the tables: each @@fts model's triggers write into it.
  if (searchModels(schema).length) sections.push(createSearchIndex())

  for (const model of sorted) {
    // @@external — table managed outside Litestone, skip DDL entirely
    if (model.attributes.some(a => a.kind === 'external')) continue

    const _tableName = modelToTableName(model, pluralize)
    const parts = []

    // Doc comment
    if (model.comments.length) {
      parts.push(model.comments.map(c => `-- ${c}`).join('\n'))
    }

    parts.push(generateModelDDL(model, schema, { pluralize }))

    sections.push(parts.join('\n'))
  }

  // Implicit m2m join tables (generated after all models so FKs resolve).
  // @edge columns decorate these; @edge/@scoped with no relation get side tables.
  const m2mPairs = detectM2MPairs(schema, pluralize)
  const { ownGroups } = planEdgeStorage(schema, m2mPairs, pluralize)
  for (const pair of m2mPairs) {
    sections.push(generateJoinTableDDL(pair))
  }
  for (const g of ownGroups) {
    sections.push(generateEdgeSideTableDDL(g))
  }

  // After every table: a @stale trigger sits on a source table that may sort
  // after the model declaring it.
  const stale = createStaleTriggers(schema, pluralize)
  if (stale) sections.push(stale)

  // Views — after all tables since they reference them
  for (const view of (schema.views ?? [])) {
    if (view.materialized) {
      sections.push(createMaterializedView(view))
    } else {
      sections.push(createView(view))
    }
  }

  return sections.join('\n\n')
}

/**
 * Generate DDL scoped to a single named database.
 * Used by the migration engine to produce per-database DDL files.
 *
 * Models with @@db(name) matching dbName are included.
 * Models with no @@db are included only when dbName === 'main'.
 * Views follow the same rule.
 *
 * @param {object} schema   — output of parse()
 * @param {string} dbName   — database name (e.g. 'main', 'logs', 'analytics')
 * @param {object} options
 */
export function generateDDLForDatabase(schema, dbName, { foreignKeys = true, pluralize = false } = {}) {
  return generateDDL(schemaForDatabase(schema, dbName), { foreignKeys, pluralize })
}

/**
 * The slice of a schema one database holds. Anything derived per database —
 * DDL, a migration's implicit m2m join tables — starts here: a join table
 * emitted from the whole schema lands beside models whose tables exist only in
 * another file (`FJS-2076`).
 */
export function schemaForDatabase(schema, dbName) {
  const models = schema.models.filter(m => {
    const dbAttr = m.attributes.find(a => a.kind === 'db')
    return (dbAttr?.name ?? 'main') === dbName
  })
  const views = (schema.views ?? []).filter(v => (v.db ?? 'main') === dbName)
  return { ...schema, models, views }
}

/**
 * Generate DDL for a single view — useful for migrations.
 */
export function generateViewDDL(view) {
  return view.materialized ? createMaterializedView(view) : createView(view)
}

/**
 * Generate DDL for a single model — useful for migrations.
 */
export function generateTableDDL(model, schema, { pluralize = false } = {}) {
  return createTable(model, schema, modelToTableName(model, pluralize), pluralize)
}

/**
 * Generate just the indexes for a model.
 */
// `softDelete` defaulted to `false`, which made the `?? isSoftDelete(model)`
// beside it unreachable for every caller — `false ?? x` is `false` — so this
// function never emitted a partial index for anyone, and the migrator's rebuild
// path used it to recreate the indexes of a @@softDelete model as FULL ones
// (FJS-577, the same shape as FJS-443 in a branch its fix did not reach).
// Absent now means ask the model, which is the only answer a caller who does
// not state one can have meant.
export function generateIndexDDL(model, softDelete, { pluralize = false } = {}) {
  return createIndexes(model, softDelete ?? isSoftDelete(model), modelToTableName(model, pluralize))
}

/**
 * Everything one model emits — the table, its indexes and its FTS index. No
 * updatedAt trigger: the client owns that clock (FJS-D152).
 *
 * generateDDL calls this rather than repeating the three, because a caller
 * assembling them by hand gets whichever ones it knew about when it was
 * written: asking for a model's DDL and receiving the table and the indexes
 * alone is a silently partial answer, and the two it drops are exactly the ones
 * an attribute adds.
 */
export function generateModelDDL(model, schema, { pluralize = false } = {}) {
  const tableName = modelToTableName(model, pluralize)
  const parts     = [createTable(model, schema, tableName, pluralize)]

  const indexes = createIndexes(model, isSoftDelete(model), tableName)
  if (indexes.length) parts.push(indexes.join('\n'))

  const fts = createFts(model, tableName)
  if (fts) parts.push(fts)

  const search = createSearchTriggers(model, tableName)
  if (search) parts.push(search)

  return parts.join('\n')
}

// The SQL an @@arc compiles to, and the one place it is spelt.
//
// The emitter writes it into the table and client.js matches SQLite's reported
// CHECK text back against it to find the declaration that owns the message. A
// second spelling would not fail — it would fall through to "this record is not
// valid", which is the generic sentence the message exists to replace.
export function arcCheckExpr(attr, cmap = null) {
  const terms = attr.fields.map(f => `("${mapCol(cmap, f)}" IS NOT NULL)`).join(' + ')
  return `(${terms}) ${attr.optional ? '<=' : '='} 1`
}

// What a violated arc says to a person, when the author wrote no message.
// Column names rather than labels: a model-level rule spans columns and marks no
// box, so the only useful thing to name is which columns are in the choice.
export function arcDefaultMessage(attr) {
  const list = attr.fields.join(', ')
  return attr.optional
    ? `at most one of ${list} may be set`
    : `exactly one of ${list} must be set`
}
