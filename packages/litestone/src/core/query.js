// @ts-check
// query.js — SQL clause builders + row serialization + select parsing

import { ValidationError } from './validate.js'

// The boxes a radius reduces to, and the column names a @point derives. Both
// are owned elsewhere on purpose: the browser grades an arriving row against
// the same boxes this compiles into SQL (`@frontierjs/toolbelt/geo`), and the
// DDL that emitted the columns names them with the same function the WHERE has
// to name them with.
import { boundingBox, isPoint } from '@frontierjs/toolbelt/geo'
import { parseLength } from '@frontierjs/toolbelt/units'
import { parseCell } from '@frontierjs/toolbelt/cells'
import { pointColumns } from './ddl.js'

// What a vector IS, and the refusals a query vector shares with a stored one.
// Same argument as `boundingBox` above: the browser scores an arriving row with
// this function and the server compiles the extension's, so the two have to
// agree about the layout and about which vectors are unusable.
import { toVectorBytes } from './vector.js'
import { fieldPolicyOf } from './schema-maps.js'

// ─── identifier quoting ───────────────────────────────────────────────────────
//
// Invariant 8 — a caller-supplied name never enters a SQL pattern. Two failures
// if one does, and the second is not the obvious one. A name carrying a `"`
// closes the quote: `id" = 2) OR ("id` is enough to unbalance the parentheses a
// row policy is ANDed inside and lift it off the query, which is a scoped
// client answering somebody else's rows. And SQLite resolves a double-quoted
// identifier it cannot bind as a STRING LITERAL rather than raising, so a name
// that merely does not exist compares two constants and answers nothing.
//
// Doubling is SQL's own escape, and this is where it happens — but the
// invariant is held UPSTREAM, by refusal, and not here. Every door a caller
// names a column through grades that name against the model and throws by name
// (`checkWhereKeys`, `collectOrderByKeyProblems`, the select and groupBy
// checks, and `checkIncludeArgs` for the nested copies of all three), so a name
// this function has to defend against is one that already got past a refusal.
// `test/identifier-refusals.test.ts` is where that is asserted, door by door,
// each refusal paired with the legal name one hop away.
//
// Reading the coverage here as the mechanism is the mistake to avoid, and it
// has a cost: everything this package emits is schema-derived, the parser pins
// a name to `[a-zA-Z_][a-zA-Z0-9_]*`, and quoting a name that cannot carry a
// quote buys nothing — while a door with no refusal buys a caller the whole
// statement. `FJS-1015` was exactly that: four nested doors with no refusal,
// and quoting was doing its job at three of them.

/** @import { ModelDef, FieldDef, LitestoneSchema } from '../index.d.ts' */

/**
 * One key of a cursor's ordering, as `findManyCursor` resolves it: the column,
 * its direction, and for a `near` order the two columns the distance is over.
 * @typedef {{ col: string, dir: string, nulls?: string | null, nullable?: boolean, near?: any, latCol?: string, lngCol?: string }} CursorField
 */

/** @param {string} name */
export function quoteIdent(name) {
  const s = String(name)
  return '"' + (s.includes('"') ? s.replace(/"/g, '""') : s) + '"'
}

// ─── IN lists ─────────────────────────────────────────────────────────────────
//
// A list of N values as `IN (?, …, ?)` is a different statement for every N:
// each length churns the 500-entry statement cache, and past 65,535 values Bun
// answers *expected 34464 values* (the count wraps at 16 bits) while the wasm
// engine stops at 32,766. Past `IN_INLINE` values the list is ONE bound JSON
// array and the statement text is the same at every length (`FJS-620` M5).
//
// The two forms disagree unless the subquery casts. A bound list takes the
// column's affinity, so `"name" IN (1)` matches the text `'1'`; a json_each
// value does not, so the same row was missed. `CAST(value AS TEXT)` hands the
// column the text form and its own affinity converts it back: exact for TEXT,
// INTEGER and REAL columns, float precision included. An expression has no
// affinity and a cast would turn `1` into `'1'` there, so `affinity: false`
// keeps the value as it is. `test/in-list.test.ts` holds both forms to one
// answer, column by column.
//
// A value JSON cannot carry exactly — bytes, a non-finite number, an object, a
// string with a lone surrogate — keeps the bound list.
const IN_INLINE = 4

/** @param {unknown} v */
function jsonCarries(v) {
  if (v === null || typeof v === 'boolean' || typeof v === 'bigint') return true
  if (typeof v === 'number') return Number.isFinite(v)
  return typeof v === 'string' && v.isWellFormed()
}

/**
 * `lhs IN (…)` over `values`, its binds pushed onto `params`.
 * @param {string} lhs
 * @param {readonly unknown[]} values  non-empty
 * @param {unknown[]} params
 * @param {{ not?: boolean, affinity?: boolean }} [opts]
 */
export function inList(lhs, values, params, { not = false, affinity = true } = {}) {
  const op = not ? 'NOT IN' : 'IN'
  if (values.length <= IN_INLINE || !values.every(jsonCarries)) {
    for (const v of values) params.push(v)
    return `${lhs} ${op} (${values.map(() => '?').join(', ')})`
  }
  let json = '['
  for (let i = 0; i < values.length; i++) {
    const v = values[i]
    json += (i ? ',' : '') + (typeof v === 'bigint' ? v.toString() : JSON.stringify(v))
  }
  params.push(json + ']')
  return `${lhs} ${op} (SELECT ${affinity ? 'CAST(value AS TEXT)' : 'value'} FROM json_each(?))`
}

// ─── Relation keys of more than one column ───────────────────────────────────
//
// A relation's key is index-aligned pairs (`FJS-2790`), and these join, match
// and group on every pair. Joined on the first alone, a key of
// `(scheduleId, personId)` answers every row sharing a scheduleId.

// `a = b AND …` for each index-aligned pair. Each qualifier is the prefix
// written before a quoted column — `t.`, `"orders".` or `''` — and each `col`
// maps a field name to its column, for a caller under `@map`.
/** @param {string[]} aCols @param {string} aQual @param {string[]} bCols @param {string} bQual @param {(c: string) => string} [aCol] @param {(c: string) => string} [bCol] */
export function pairsOn(aCols, aQual, bCols, bQual, aCol = c => c, bCol = c => c) {
  return aCols.map((a, i) => `${aQual}"${aCol(a)}" = ${bQual}"${bCol(bCols[i])}"`).join(' AND ')
}

// One value per row for a key that may span columns, for a Map or a Set. A key
// with a NULL in it references nothing — SQLite's MATCH SIMPLE — and answers null.
/** @param {Record<string, any> | null | undefined} row @param {string[]} cols */
export function tupleOf(row, cols) {
  if (cols.length === 1) return row?.[cols[0]] ?? null
  const vals = cols.map(c => row?.[c])
  return vals.some(v => v == null) ? null : JSON.stringify(vals)
}

// The distinct non-null keys of `rows` over `cols`, each an array of values.
/** @param {Record<string, any>[]} rows @param {string[]} cols @returns {any[][]} */
export function tuplesOf(rows, cols) {
  /** @type {Map<unknown, any[]>} */
  const out = new Map()
  for (const r of rows) {
    const k = tupleOf(r, cols)
    if (k != null && !out.has(k)) out.set(k, cols.map(c => r[c]))
  }
  return [...out.values()]
}

// `inList` over a key of one or more columns: `cols` are quoted SQL names with
// any qualifier, `tuples` arrays index-aligned with them. A composite key is a
// row value, which SQLite compares pair by pair.
/** @param {string[]} cols @param {any[][]} tuples @param {unknown[]} params */
export function keyIn(cols, tuples, params) {
  if (cols.length === 1) return inList(cols[0], tuples.map(t => t[0]), params)
  if (!tuples.length) return '0 = 1'
  const lhs = `(${cols.join(', ')})`
  if (tuples.length > IN_INLINE && tuples.every(t => t.every(jsonCarries))) {
    params.push(JSON.stringify(tuples.map(t => t.map(v => typeof v === 'bigint' ? v.toString() : v))))
    return `${lhs} IN (SELECT ${cols.map((_, i) => `CAST(json_extract(value, '$[${i}]') AS TEXT)`).join(', ')} FROM json_each(?))`
  }
  for (const t of tuples) params.push(...t)
  const row = `(${cols.map(() => '?').join(', ')})`
  return `${lhs} IN (VALUES ${tuples.map(() => row).join(', ')})`
}

// ─── sql tagged template ──────────────────────────────────────────────────────
//
// Safe parameterized raw SQL for use inside where: { $raw: sql`...` }.
// Interpolated values are extracted as params — never concatenated into the SQL string.
//
// Usage:
//   import { sql } from '@frontierjs/litestone'
//
//   db.product.findMany({
//     where: { $raw: sql`price > IF(state = ${state}, ${minPrice}, 100)` }
//   })
//
// Returns a RawClause: { _litestoneRaw: true, sql: string, params: any[] }

/** @param {TemplateStringsArray} strings @param {...any} values */
export function sql(strings, ...values) {
  let sqlStr   = ''
  const params = []
  for (let i = 0; i < strings.length; i++) {
    sqlStr += strings[i]
    if (i >= values.length) continue
    const value = values[i]
    // A fragment is litestone's own SQL, not a caller's — the only thing that
    // may reach the pattern rather than the parameter list (Invariant 8). Its
    // own operands are still bound, and pushed HERE so they keep their place in
    // the positional order. A branded raw clause (another `sql` tag) is the same
    // trust: bound as a parameter it ran as `WHERE ?` and answered no rows
    // (FJS-3916); the brand cannot come off a wire, so splicing it is safe. It
    // is parenthesised so an `a OR b` keeps its grouping beside an AND.
    if (isSqlFragment(value))   { sqlStr += value.sql;           params.push(...value.params) }
    else if (isRawClause(value)) { sqlStr += `(${value.sql})`;    params.push(...value.params) }
    else                        { sqlStr += '?';                 params.push(value) }
  }
  assertNoBareClock(sqlStr)
  return rawClause(expandNowTokens(sqlStr).trim(), params)
}

// ─── the brand ────────────────────────────────────────────────────────────────
//
// A raw clause is the one value that may reach the SQL PATTERN rather than the
// parameter list, so what identifies one is a security boundary rather than a
// convenience. It was the plain property below, which is a shape `JSON.parse`
// can produce: a request body carrying
// `{ _litestoneRaw: true, sql: '…' }` passed `isRawClause` and its text was
// interpolated verbatim, which took a `FILTER (WHERE …)` clause and dumped a
// whole @guarded column in one request (`FJS-955`). The guard that refused a
// plain string existed for exactly that reason and could not tell the two
// apart, because the thing it tested for was forgeable.
//
// A symbol cannot appear in JSON, so the brand is unreachable from any wire.
// `Symbol.for` rather than a module-private symbol: two copies of this package
// in one process would otherwise each refuse the other's fragments, and a
// forger who can run JS in this process has already won.
const RAW = Symbol.for('litestone.rawClause')

/**
 * The only place a RawClause is made.
 *
 * `_litestoneRaw` stays on the object because it is the declared public shape
 * (`index.d.ts`, and the `$raw` type typegen writes into an app) and it reads
 * as what the object is. It identifies nothing — `isRawClause` tests the brand.
 */
/** @param {string} sql @param {any[]} [params] */
export function rawClause(sql, params = []) {
  // Cast, or the declaration emit names the private RAW symbol and fails.
  return /** @type {{ _litestoneRaw: true, sql: string, params: any[] }} */ ({ [RAW]: true, _litestoneRaw: true, sql, params })
}

/**
 * A raw clause built from SCHEMA text — a declaration, never a caller's input.
 *
 * The same trust `@from(where:)` and an `@@allow` expression already have:
 * the string was written by whoever wrote the schema, so it may reach the
 * pattern (Invariant 8 is about CALLER-supplied names). It still gets the clock
 * check a hand-written fragment gets, because `datetime('now')` is wrong here
 * for exactly the reason it is wrong there (`FJS-226`).
 */
/** @param {string} text */
export function schemaRaw(text) {
  assertNoBareClock(text)
  return rawClause(expandNowTokens(text).trim())
}

// Is this a RawClause litestone itself made? The brand, never the property —
// see `rawClause`.
/** @param {unknown} val */
export function isRawClause(val) {
  return val !== null && typeof val === 'object' && /** @type {any} */ (val)[RAW] === true
}

// ─── now() — the clock, spelled so it can match a stored DateTime ────────────
//
// `DateTime` is stored as ISO-8601 TEXT with a `T` and a `Z`
// (2026-08-13T07:38:31.984Z) and every comparison against it is string-wise.
// SQLite's own `datetime('now')` answers `2026-08-13 07:38:31` — space
// separator, no milliseconds, no zone — and `'T'` (0x54) sorts ABOVE a space
// (0x20), so every value stored TODAY compares greater than a same-day
// `datetime('now')`. A predicate written with it is right for yesterday's rows
// and wrong for this morning's, which is why nobody notices: a demo seeded with
// last week's data passes (FJS-226).
//
//   where: { $raw: sql`dueAt < ${now()} AND completedAt IS NULL` }
//   where: { $raw: sql`startedAt > ${now('-7 days')}` }
//
// It emits SQLite's clock rather than a JS timestamp, so every occurrence in
// one statement is the SAME instant — SQLite fixes `'now'` for the duration of
// a statement, which two `new Date()` calls cannot promise. The consequence is
// that `createClient({ now })` does NOT reach it: that clock is the policy
// evaluator's, and a test that needs a frozen instant here binds its own ISO
// string instead.
//
// Modifiers are BOUND, not spliced. `strftime` takes them as parameters, so a
// caller-supplied '-7 days' never enters the SQL pattern.
const SQL_FRAGMENT = Symbol.for('litestone.sqlFragment')

// ─── the fragment ─────────────────────────────────────────────────────────────
//
// A fragment is SQL text and its binds, TOGETHER. It is the one shape a clause
// builder answers and a verb assembles, because the failure it removes is a
// placeholder and its value travelling apart: `FJS-262` and `FJS-216` were a
// filter's binds pushed in one order and its text spliced in another, and no
// test can see that until a value lands in the wrong column's slot. A fragment
// nested in a fragment keeps its binds beside its text, so the positional order
// is the order of the text and nothing else.
//
// The brand is a security boundary, like the raw clause's above it: a fragment
// is litestone's OWN SQL, built from schema-derived names and generated text,
// and never from caller text (Invariant 8). Nothing a request body can carry is
// one, because `JSON.parse` cannot produce a symbol key.

/**
 * @typedef {{ sql: string, params: any[] }} SqlFragment
 */

/**
 * @param {string} sqlText
 * @param {any[]} [params]
 * @returns {SqlFragment}
 */
export function sqlFragment(sqlText, params = []) {
  return /** @type {SqlFragment} */ ({ [SQL_FRAGMENT]: true, sql: sqlText, params })
}

/** @param {unknown} val @returns {val is SqlFragment} */
export function isSqlFragment(val) {
  return val !== null && typeof val === 'object' && /** @type {any} */ (val)[SQL_FRAGMENT] === true
}

/**
 * An identifier as a fragment. `quoteIdent` stays the one owner of quoting
 * (`FJS-D169`); this is the spelling that lets a name sit in a `sql` template
 * or a `join()` beside bound values without being mistaken for one.
 * @param {string} name
 * @returns {SqlFragment}
 */
export function ident(name) {
  return sqlFragment(quoteIdent(name), [])
}

/**
 * Fragments concatenated with `sep`, binds in the order of the text. A null or
 * empty fragment is skipped, so a clause that had nothing to say costs the
 * assembler no branch.
 * @param {ReadonlyArray<SqlFragment | null | undefined>} frags
 * @param {string} sep
 * @returns {SqlFragment}
 */
export function join(frags, sep) {
  let sqlText = ''
  const params = []
  let first = true
  for (const f of frags) {
    if (!f || !f.sql) continue
    if (!first) sqlText += sep
    first = false
    sqlText += f.sql
    if (f.params.length) params.push(...f.params)
  }
  return sqlFragment(sqlText, params)
}

/**
 * @param {string} op
 * @param {ReadonlyArray<SqlFragment | null | undefined>} frags
 * @returns {SqlFragment | null}
 */
function conjoin(op, frags) {
  /** @type {SqlFragment[]} */
  const live = []
  for (const f of frags) if (f && f.sql) live.push(f)
  if (!live.length) return null
  if (live.length === 1) return live[0]
  // Every operand is parenthesized, because an operand is any clause another
  // builder wrote and `a OR b AND c` reads as `a OR (b AND c)` whatever the
  // builder meant.
  let sqlText = ''
  const params = []
  for (let i = 0; i < live.length; i++) {
    if (i) sqlText += ` ${op} `
    sqlText += `(${live[i].sql})`
    if (live[i].params.length) params.push(...live[i].params)
  }
  return sqlFragment(sqlText, params)
}

/**
 * The conjunction of what is there: nulls and empty fragments skipped, one
 * operand answered as itself, none answered as `null` so a caller can tell
 * *no WHERE* from an empty one.
 * @param {...(SqlFragment | null | undefined)} frags
 * @returns {SqlFragment | null}
 */
export function and(...frags) { return conjoin('AND', frags) }

/** @param {...(SqlFragment | null | undefined)} frags @returns {SqlFragment | null} */
export function or(...frags) { return conjoin('OR', frags) }

/** @param {...string} modifiers */
export function now(...modifiers) {
  for (const m of modifiers) {
    if (typeof m !== 'string')
      throw new Error(`now(): a modifier is a SQLite date modifier string like '-7 days' or 'start of month' — got ${typeof m}`)
  }
  return sqlFragment(
    `strftime('%Y-%m-%dT%H:%M:%fZ','now'${modifiers.map(() => ',?').join('')})`,
    modifiers,
  )
}

// ─── The spellings that can never match ──────────────────────────────────────
//
// Each of these produces a format no stored DateTime can equal, so a comparison
// against one is not a filter that returns too few rows — it is a filter that
// answers a different question. Refused rather than warned: the wrong answer is
// plausible, which is the case where a warning is read after the bug ships.
//
// `julianday('now')` and `unixepoch()` are NOT here: they produce numbers, and
// `julianday(dueAt) - julianday('now') < 7` compares like with like. Nor is
// `strftime`, whose format string is the caller's to get right — and getting it
// right is what `now()` is.
/** @type {[RegExp, string][]} */
const BARE_CLOCK = [
  // `\bdate(` also matches the tail of `datetime(`, so datetime is tested first
  // and each name is anchored on a word boundary.
  [/\bdatetime\s*\(\s*'now'/i, "datetime('now')"],
  [/\bdate\s*\(\s*'now'/i,     "date('now')"],
  [/\btime\s*\(\s*'now'/i,     "time('now')"],
  [/\bCURRENT_TIMESTAMP\b/i,    'CURRENT_TIMESTAMP'],
  [/\bCURRENT_DATE\b/i,         'CURRENT_DATE'],
  [/\bCURRENT_TIME\b/i,         'CURRENT_TIME'],
]

// `now()` written as a TOKEN rather than interpolated. A `@from(where: …)` is a
// string in the schema with no interpolation, so without this the refusal below
// would name a spelling that caller cannot write. Litestone's own text replaces litestone's own token — nothing reaches
// the pattern that was not already in it.
const NOW_TOKEN     = /\bnow\s*\(\s*\)/gi
const NOW_TOKEN_ARG = /\bnow\s*\(/gi
export const NOW_SQL = `strftime('%Y-%m-%dT%H:%M:%fZ','now')`

// A `@derived` is static SQL compiled before any client exists, so it cannot
// carry `createClient({ now })` as a bind. The marker is valid SQL that reads
// SQLite's clock; a client given a clock swaps it for that instant as the
// statement is prepared (`clockedDb`), and one given none runs it as written.
export const DERIVED_NOW_ARG = `'now'/*clock*/`

// `now() + 2d` as a SQLite date modifier. The value is a whole number the
// grammar parsed and the unit comes from a closed table, so the modifier is
// spliced as a literal: a derived field and a column DEFAULT are static SQL and
// have no parameters to bind it to. `mo` and `yr` are SQLite's calendar months
// and years, which clamp nothing -- Jan 31 + 1mo is Mar 3.
/** @type {Record<string, [string, number]>} */
const SQLITE_MODIFIER = {
  ms: ['seconds', 0.001], s: ['seconds', 1], min: ['minutes', 1], h: ['hours', 1],
  d: ['days', 1], wk: ['days', 7], mo: ['months', 1], yr: ['years', 1],
}

/** @param {{ sign: number, value: number, unit: string }} shift */
export function sqliteShiftModifier({ sign, value, unit }) {
  const [word, per] = SQLITE_MODIFIER[unit]
  const amount = +(sign * value * per).toFixed(3)
  return `${amount > 0 ? '+' : ''}${amount} ${word}`
}

/** @param {string} sqlText */
export function expandNowTokens(sqlText) {
  if (!sqlText || !/\bnow\s*\(/i.test(sqlText)) return sqlText
  // Empty first: the second pattern would otherwise leave a trailing comma.
  return sqlText
    .replace(NOW_TOKEN, NOW_SQL)
    .replace(NOW_TOKEN_ARG, `strftime('%Y-%m-%dT%H:%M:%fZ','now',`)
}

/** @param {string} sqlText @param {string} [where] */
export function assertNoBareClock(sqlText, where = 'raw SQL') {
  if (!sqlText) return
  for (const [re, name] of BARE_CLOCK) {
    if (!re.test(sqlText)) continue
    throw new Error(
      `${where}: \`${name}\` cannot match a stored DateTime.\n\n` +
      `litestone writes DateTime as ISO-8601 TEXT — 2026-08-13T07:38:31.984Z — and SQLite answers\n` +
      `\`${name}\` in its own format. The comparison is string-wise and 'T' sorts above a space, so\n` +
      `every row stored today compares GREATER than a same-day ${name}: the predicate is right for\n` +
      `older rows and wrong for recent ones, with nothing raised.\n\n` +
      `Use now(), which emits the spelling that matches:\n\n` +
      `    import { sql, now } from '@frontierjs/litestone'\n` +
      `    where: { $raw: sql\`dueAt < \${now()} AND completedAt IS NULL\` }\n` +
      `    where: { $raw: sql\`startedAt > \${now('-7 days')}\` }\n\n` +
      `Comparing whole days rather than instants is \`now('start of day')\`. For arithmetic on a\n` +
      `duration, julianday() is untouched — it answers a number, so it compares like with like.`
    )
  }
}

// ─── Typed JSON helpers ──────────────────────────────────────────────────────
// When a Where clause traverses a Json @type(T) column, we compile sub-key
// references to json_extract() paths. This lets users filter inside JSON
// columns using the same Where shape they use on real columns:
//
//   where: { addr: { city: 'NYC', coords: { lat: { gte: 40 } } } }
//   →
//   WHERE json_extract("addr", '$.city') = ?
//     AND json_extract("addr", '$.coords.lat') >= ?
//
// Type info from the type declaration drives:
//   - Which keys are valid (unknown keys throw at query-build time)
//   - Sub-key types for the WHERE-op coercion (Boolean → 0/1, etc.)
//   - Whether to recurse into a nested type (Json @type(Other))

const JSON_LEAF_OPS = new Set([
  'gt', 'gte', 'lt', 'lte', 'not', 'in', 'notIn',
  'contains', 'startsWith', 'endsWith',
])

// Operators that read the column as a JSON array. Asking one of a scalar column
// is a caller error, not a SQLite error — see the guard in buildWhere.
const ARRAY_OPS = new Set(['has', 'hasEvery', 'hasSome', 'hasNone', 'isEmpty'])

// Operators whose operand is a list. A string has a `.length`, so the empty-list
// guards let `?priority[in]=urgent,high` through to a `.map` TypeError — a 500
// in the engine's words for what is a caller's malformed value.
const LIST_OPS = new Set(['in', 'notIn', 'hasEvery', 'hasSome', 'hasNone'])

// Operators that compile to LIKE, which asks a question about TEXT.
const TEXT_OPS = new Set(['contains', 'startsWith', 'endsWith'])

// The operand of contains/startsWith/endsWith is TEXT to find, not a pattern.
// Handed to LIKE raw, a person's `50%` or `snake_case` is a wildcard and
// `contains: '_'` matches every row. `\`, `%` and `_` are escaped and the clause
// says so with ESCAPE; a caller who wants a pattern has `$raw`.
export const LIKE_SQL = `LIKE ? ESCAPE '\\'`
/** @param {string} op @param {unknown} operand */
export function likePattern(op, operand) {
  const text = String(operand).replace(/[\\%_]/g, '\\$&')
  return op === 'contains' ? `%${text}%` : op === 'startsWith' ? `${text}%` : `%${text}`
}

// `search()`'s text is WORDS to find, not an FTS5 query, for the reason above.
// Handed to MATCH raw, `mini-redis` is a column filter, `c++` and `(512)` are
// syntax, and the 500 that answers names a word the person typed (FJS-1440).
// Each word becomes a quoted phrase, FTS5's literal, and all are required; a
// phrase the person quoted stays one, and a quote left open only separates.
// `prefix` widens the last word for a box searched as it is typed, unless that
// word ends in punctuation: `"c++"*` tokenizes to `c*`, which is every c-word.
//
// Under `tokenize: trigram` an index entry is three characters, so a word of
// one or two has nothing to look up and MATCH answers no rows for it: `jo`,
// `Li`, a state code, what a person types first (FJS-2332). Trigram MATCH is
// substring search, so the same question is a GLOB over the indexed columns,
// which FTS5 answers on a trigram table by a scan; such a word comes back in
// `scan` rather than in `match`.
const FTS_WORD = /"([^"]*)"|[^\s"]+/g
const TRIGRAM  = 3
/**
 * @param {string} text @param {{ prefix?: boolean, trigram?: boolean }} [opts]
 * @returns {{ match: string | null, scan: string[] } | null} null when no word is left
 */
export function ftsWords(text, { prefix = false, trigram = false } = {}) {
  const words = [], scan = []
  let open = false
  for (const m of text.matchAll(FTS_WORD)) {
    const word = m[1] === undefined ? m[0] : m[1].trim()
    if (!word) continue
    if (trigram && [...word].length < TRIGRAM) { scan.push(substringGlob(word)); open = false; continue }
    words.push('"' + word + '"')   // an FTS5 phrase, which the regex left no quote inside
    open = m[1] === undefined && /[\p{L}\p{N}]$/u.test(word)
  }
  if (!words.length && !scan.length) return null
  if (prefix && open) words[words.length - 1] += '*'
  return { match: words.length ? words.join(' ') : null, scan }
}

// GLOB rather than LIKE because LIKE folds only ASCII case and the tokenizer
// folds all of it, so `Ö` would miss `ö`. Each letter is a class of its cases
// and each metacharacter a class of one, so nothing typed is a wildcard.
const GLOB_META = new Set(['*', '?', '['])
/** @param {string} word */
function substringGlob(word) {
  let out = '*'
  for (const ch of word) {
    const cases = [...new Set([ch, ch.toLowerCase(), ch.toUpperCase()])].filter(c => [...c].length === 1)
    out += cases.length > 1 ? `[${cases.join('')}]` : GLOB_META.has(ch) ? `[${ch}]` : ch
  }
  return out + '*'
}

// A column whose stored text is not the value cannot answer one, and the way it
// fails is a plausible answer rather than an error: on an array column `contains`
// substring-matches the stored JSON, so `contains: '['` matches every row and
// `contains: '","'` matches every array of two or more elements — it looks like
// `has` and is not `has`. On a Boolean the value is 0/1, so `contains: 'tru'`
// answers nothing at all.
//
// On a number SQLite coerces the value to text, so `{ qty: { contains: '1' } }`
// answers 1, 10 and 214 — a list, not a refusal, for a question a quantity cannot
// be asked.
//
// DateTime is deliberately NOT here: it is stored as ISO text, so
// `{ when: { contains: '2024-01' } }` is a genuinely useful way to ask for a month.
/** @type {Record<string, ((k: string, op: string) => string) | undefined>} */
const TEXT_OP_REFUSALS = {
  array:   (/** @type {string} */ k, /** @type {string} */ op) => `"${k}" holds a JSON array, so "${op}" would substring-match the stored document rather than its elements — ` +
                      `use "has" for an element, or "hasSome"/"hasEvery" for several`,
  json:    (/** @type {string} */ k, /** @type {string} */ op) => `"${k}" holds a JSON document, so "${op}" would match its serialized text, punctuation included — ` +
                      `declare @type(...) on the column to filter by a path`,
  file:    (/** @type {string} */ k, /** @type {string} */ op) => `"${k}" holds a file reference document, so "${op}" would match its serialized text rather than anything about the file`,
  boolean: (/** @type {string} */ k, /** @type {string} */ op) => `"${k}" is a Boolean, stored as 0/1, so "${op}" can never match — compare it to true or false`,
  number:  (/** @type {string} */ k, /** @type {string} */ op) => '"' + k + '" is a number, so "' + op + '" would substring-match its digits (1 matches 10 and 214) — ' +
                      'use "equals", or "gte"/"lte" for a range',
}

// A DateTime or `@date` column is ISO text, and SQLite compares any string
// against it as text: `{ gte: '@today-6' }` sorts above every stored date and
// answers nothing, `{ lte: '@today-6' }` answers every row (FJS-3583). The
// relative day token is the client's to resolve, so one that leaks this far is
// refused by name. An ISO prefix stays a valid bound — `{ gte: '2024-01' }`
// asks from January. `contains` is not checked: a month is a real substring.
const DATE_COMPARE_OPS = new Set(['equals', 'not', 'gt', 'gte', 'lt', 'lte', 'in', 'notIn'])
const ISO_DATE_PREFIX  = /^\d{4}(-\d{2}(-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?)?)?$/

/** @param {string} key @param {'instant' | 'day'} kind @param {any} val @param {string} op */
function refuseNonDate(key, kind, val, op) {
  if (typeof val === 'string') {
    if (ISO_DATE_PREFIX.test(val)) return
    throw new ValidationError([{ path: ['where', key], message:
      `'${key}' is ${kind === 'day' ? 'a @date day' : 'a DateTime'} and ${JSON.stringify(val.slice(0, 40))} is not an ISO date or instant, ` +
      `so '${op}' would compare it as text and answer the wrong rows — a relative day such as @today-6 is resolved ` +
      `before the query (resolveDayTokens, @frontierjs/toolbelt/query)` }])
  }
  if (Array.isArray(val)) { for (const v of val) refuseNonDate(key, kind, v, op === 'equals' ? 'in' : op); return }
  if (val !== null && typeof val === 'object' && !(val instanceof Date))
    for (const [o, operand] of Object.entries(val)) if (DATE_COMPARE_OPS.has(o)) refuseNonDate(key, kind, operand, o)
}

/**
 * The great-circle distance between a point column pair and a literal center,
 * as a SQL expression in metres.
 *
 * The haversine rather than the spherical law of cosines, for the same reason
 * `@frontierjs/toolbelt/geo` uses it: the two agree at city scale and the law
 * of cosines loses precision for points a few metres apart, which is the scale
 * a delivery and a technician are measured at. Both SQL engines carry the math
 * functions this needs — measured, not assumed, and neither compiles them in by
 * default in every build, which is why it is written down here.
 *
 * `lat` and `lng` are SQL expressions — the generated columns, normally. Each
 * may instead be a BIND, passed as `{ sql: '?', param: v }`, which is how a
 * cursor compares the row's distance against the distance of the point it is
 * carrying: same text, same engine, same inputs, so the two agree to the bit.
 * Comparing against a distance computed in JS does not — SQLite's `power`,
 * `asin` and `radians` are a different libm associating in a different order,
 * and one ulp is enough to make `d > ?` true for the cursor's own row, which
 * serves it twice, or false for the next one, which loses it.
 *
 * Binds land in the order the `?`s appear in the text, which is the only
 * ordering positional parameters have.
 */
/** @param {any} lat  a column, as a SQL string or `{ sql, param }` @param {any} lng @param {any} center @param {any[]} params */
function haversineSql(lat, lng, center, params) {
  const A = typeof lat === 'string' ? { sql: lat } : lat
  const B = typeof lng === 'string' ? { sql: lng } : lng
  const push = (/** @type {unknown} */ v) => { if (v !== undefined) params.push(v) }
  push(center.lat); push(A.param); push(A.param)
  push(center.lat); push(center.lng); push(B.param)
  return `(2 * 6371008.8 * asin(min(1.0, sqrt(` +
    `power(sin((radians(?) - radians(${A.sql})) / 2), 2) + ` +
    `cos(radians(${A.sql})) * cos(radians(?)) * ` +
    `power(sin((radians(?) - radians(${B.sql})) / 2), 2)` +
    `))))`
}

/**
 * A center as the caller stated it → two numbers, or `null` when it is not one.
 *
 * A numeric STRING is a center. `@frontierjs/toolbelt/query` reads a query
 * string with no model in the room, so a coordinate becomes a number only if it
 * round-trips — and `?site[near][lat]=51.507400`, which is what `toFixed(6)`
 * writes and what almost every GPS reading in a URL looks like, does not. The
 * kit's stated rule for exactly that case is that the model has the last word,
 * and `@point(lat, lng)` is the model saying these two keys are Floats.
 *
 * An empty string is not zero here: `Number('')` is 0, so a caller who sent
 * `?site[near][lat]=` would otherwise be searching the Gulf of Guinea.
 */
/** @param {any} spec  a `near` order's argument */
export function centerOf(spec) {
  const num = (/** @type {unknown} */ v) => {
    if (typeof v === 'number') return Number.isFinite(v) ? v : null
    if (typeof v !== 'string' || v.trim() === '') return null
    const n = Number(v)
    return Number.isFinite(n) ? n : null
  }
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return null
  const lat = num(spec.lat)
  const lng = num(spec.lng)
  return lat === null || lng === null ? null : { lat, lng }
}

/**
 * `where: { site: { near: { lat, lng, within: '5mi' } } }` → SQL.
 *
 * Box first, then the exact measurement — the same two steps in the same order
 * as the browser's `isNear`, so a live list and the server cannot disagree
 * about a row on the edge.
 *
 * **The box is a LIST.** A radius crossing ±180° is two boxes ORed together;
 * one box with `west > east` matches nothing and reports nothing, which is the
 * defect this shape exists to make unwritable. A box that reaches a pole says
 * `full` and the longitude clause is DROPPED rather than emitted as a
 * tautology — an index on (lat, lng) prunes on the leading column anyway, and a
 * clause that admits everything only costs the planner.
 */
/** @param {{ prefix: string }} col @param {string} field @param {any} point @param {any} spec @param {any[]} params */
function nearSql(col, field, point, spec, params) {
  const where = ['where', field]
  if (!spec || typeof spec !== 'object' || Array.isArray(spec))
    throw new ValidationError([{ path: where, message:
      `"near" takes { lat, lng, within } — got ${Array.isArray(spec) ? 'an array' : typeof spec}` }])

  const center = centerOf(spec)
  if (!center)
    throw new ValidationError([{ path: where, message:
      `"near" needs a numeric lat and lng — got ${JSON.stringify({ lat: spec.lat, lng: spec.lng })}` }])
  const { lat, lng } = center
  const { within } = spec
  if (within == null)
    throw new ValidationError([{ path: where, message:
      `"near" needs a radius: { lat, lng, within: '5mi' }` }])

  let metres
  try { metres = parseLength(within) }
  catch (/** @type {any} */ e) { throw new ValidationError([{ path: where, message: e.message }]) }

  let boxes
  try { boxes = boundingBox({ lat, lng }, metres) }
  catch (/** @type {any} */ e) { throw new ValidationError([{ path: where, message: e.message }]) }

  const [latName, lngName] = pointColumns(field, point)
  const latCol = `${col.prefix}${quoteIdent(latName)}`
  const lngCol = `${col.prefix}${quoteIdent(lngName)}`

  const boxSql = boxes.map((b) => {
    const parts = [`${latCol} BETWEEN ? AND ?`]
    params.push(b.south, b.north)
    if (!b.full) { parts.push(`${lngCol} BETWEEN ? AND ?`); params.push(b.west, b.east) }
    return `(${parts.join(' AND ')})`
  }).join(' OR ')

  const exact = `${haversineSql(latCol, lngCol, { lat, lng }, params)} <= ?`
  params.push(metres)
  return `(${latCol} IS NOT NULL AND (${boxSql}) AND ${exact})`
}

// Every operator `buildWhere` answers, in one set. Read by the typed-JSON walk,
// which cannot tell a sub-key from an operator without it and reported an
// operator as a missing field (FJS-206).
const WHERE_OPS = new Set([...JSON_LEAF_OPS, ...ARRAY_OPS, ...TEXT_OPS, 'equals'])

// Decides whether the object value on a typed-JSON field is a path traversal
// (recurse into sub-keys) or a leaf operator block (apply directly to the
// whole JSON value — currently a no-op since we always traverse). The signal
// is "any key that isn't a known operator" → it's a path. If all keys are
// operators, fall through to the regular WhereOp handling at the column level.
/** @param {unknown} val */
function isTypedJsonPath(val) {
  for (const k of Object.keys(/** @type {object} */ (val))) {
    if (!JSON_LEAF_OPS.has(k)) return true
  }
  return false
}

// An operator that excludes nothing — `notIn: []`, `not: []`, `hasEvery: []`,
// `hasNone: []`. Pushed as a clause, never skipped: skipping one drops its
// branch from an OR and turns `NOT` into no WHERE at all, so a `deleteMany`
// reached every row (FJS-4813). Spelled without spaces because search and the
// vector paths compare the whole where to '1=1' to know it filters nothing.
const ALWAYS = '1=1'

// One value-or-operator block compared against a JSON value. `at()` returns
// the SQL expression for the value and pushes any bind it carries, so it is
// called in the order its text lands: a bound path precedes the operand beside
// it. A typed path inlines its (schema-written) path and pushes nothing; an
// extensible key's path is the caller's text and binds (Invariant 8).
/**
 * @param {() => string} at
 * @param {any} val
 * @param {any[]} params
 * @param {string} label  where the value lives, for an unknown-operator message
 * @returns {string[]}
 */
function jsonLeafClauses(at, val, params, label) {
  /** @type {string[]} */
  const clauses = []

  // Coerce primitive values for SQLite: booleans → 0/1, Date → ISO 8601 string.
  const coerce = (/** @type {any} */ v) => {
    if (typeof v === 'boolean') return v ? 1 : 0
    if (v instanceof Date) return v.toISOString()
    return v
  }

  // Text predicates (LIKE) need explicit CAST AS TEXT — json_extract returns
  // SQLite-native types, and LIKE on a number or NULL silently misbehaves.
  const text = () => `CAST(${at()} AS TEXT)`

  if (val === null) return [`${at()} IS NULL`]

  // A null member is IS NULL beside the rest, as on a column (FJS-3580).
  /** @param {any[]} list @param {boolean} not */
  const membership = (list, not) => {
    const rest = list.filter(v => v !== null)
    if (!rest.length) return `${at()} IS ${not ? 'NOT ' : ''}NULL`
    const sql = inList(at(), rest.map(coerce), params, { not, affinity: false })
    return (rest.length < list.length) === not ? sql : `(${sql} OR ${at()} IS NULL)`
  }

  if (typeof val !== 'object' || Array.isArray(val)) {
    // Direct equality. Boolean fields stored as 0/1 by Litestone — coerce.
    if (Array.isArray(val)) {
      if (!val.length) return ['0 = 1']
      return [membership(val, false)]
    }
    const lhs = at()
    params.push(coerce(val))
    return [`${lhs} = ?`]
  }

  // Operator block — supports the same ops as regular WHERE
  for (const [op, operand] of Object.entries(val)) {
    switch (op) {
      case 'gt':         { const c = at(); params.push(coerce(operand)); clauses.push(`${c} > ?`);  break }
      case 'gte':        { const c = at(); params.push(coerce(operand)); clauses.push(`${c} >= ?`); break }
      case 'lt':         { const c = at(); params.push(coerce(operand)); clauses.push(`${c} < ?`);  break }
      case 'lte':        { const c = at(); params.push(coerce(operand)); clauses.push(`${c} <= ?`); break }
      case 'contains':
      case 'startsWith':
      case 'endsWith':   { const c = text(); params.push(likePattern(op, operand)); clauses.push(`${c} ${LIKE_SQL}`); break }
      case 'in':
        clauses.push(operand?.length ? membership(operand, false) : '0 = 1')
        break
      case 'notIn':
        clauses.push(operand?.length ? membership(operand, true) : ALWAYS)
        break
      case 'not': {
        if (operand === null) { clauses.push(`${at()} IS NOT NULL`); break }
        if (Array.isArray(operand)) { clauses.push(operand.length ? membership(operand, true) : ALWAYS); break }
        const c = at()
        params.push(coerce(operand))
        clauses.push(`(${c} != ? OR ${at()} IS NULL)`)
        break
      }
      default:
        throw new Error(`Unknown WHERE operator '${op}' inside typed JSON path on field ${label}`)
    }
  }
  return clauses
}

/**
 * A tenant's declared key as a JSON path, quoted so a dot or a quote in the
 * name is part of the key. Always bound, never written into SQL (Invariant 8).
 * @param {string} key
 * @returns {string}
 */
export function blobKeyPath(key) {
  return '$."' + key.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'
}

/**
 * The clauses for one extensible key that holds no slot: `json_extract(col, ?)`
 * with the key bound as a path, so a tenant's declared name never enters the
 * pattern (Invariant 8). Binds are pushed onto `params` in text order.
 * @param {string} colExpr  the blob column, alias-qualified
 * @param {string} key
 * @param {any} val
 * @param {any[]} params
 * @returns {string[]}
 */
export function blobKeyClauses(colExpr, key, val, params) {
  const path = blobKeyPath(key)
  return jsonLeafClauses(() => { params.push(path); return `json_extract(${colExpr}, ?)` }, val, params, key)
}

// Walk a Where sub-tree against a type declaration, emitting json_extract()
// clauses. Returns an array of SQL clause strings; the caller joins with AND.
//
// `colExpr`     — the SQL expression for the typed-JSON column (e.g. '"addr"')
// `where`       — the user's Where sub-tree at this level
// `typeDecl`    — the type declaration for the value at this level
// `path`        — the JSON path so far, e.g. ['coords', 'lat']
// `params`      — parameter array (mutated)
// `typedJsonMap` — passed through for nested-type recursion (rarely needed
//                  but kept for symmetry with the top-level signature)
/**
 * @param {string} colExpr
 * @param {any} where
 * @param {any} typeDecl  the `type` declaration the column carries
 * @param {any} path  the JSON path so far — a prefix object at the top, a segment list below
 * @param {any[]} params
 * @param {any} typedJsonMap
 * @param {string} colName
 * @returns {string[]}
 */
function buildTypedJsonClauses(colExpr, where, typeDecl, path, params, typedJsonMap, colName) {
  /** @type {string[]} */
  const clauses = []
  if (!typeDecl) return clauses

  // Build a quick lookup: key name → field decl
  const fieldByName = new Map((typeDecl.fields ?? []).map((/** @type {any} */ f) => [f.name, f]))

  // A where on a typed column is a PATH, so every key is read as a sub-key —
  // including one that is an operator everywhere else. `{ addr: { has: 'NYC' } }`
  // reported `Unknown field 'has'`, which names the type, calls an operator a
  // field, and never names the column the caller wrote (FJS-206).
  // Where the caller is, named the way they wrote it: the column, plus the path
  // walked into it so far.
  const at = colName ? `"${[colName, ...path].join('.')}"` : null

  for (const [key, val] of Object.entries(where)) {
    if (!fieldByName.has(key)) {
      const known = (typeDecl.fields ?? []).map((/** @type {any} */ f) => f.name)
      const has   = known.length ? `. ${typeDecl.name} has: ${known.join(', ')}` : ''
      throw new Error(
        WHERE_OPS.has(key)
          ? `"${key}" is an operator and ${typeDecl.name} has no field by that name` +
            `${at ? `, so it was read as a sub-key of ${at}` : ''} — ` +
            `the column is Json @type(${typeDecl.name}), and a where on a typed column is a PATH. ` +
            `Name a field of ${typeDecl.name} first, then the operator under it${has}`
          : `Unknown field '${key}' on type ${typeDecl.name} in WHERE clause` +
            `${at ? ` (at ${at})` : ''}${has}`)
    }
    const field = fieldByName.get(key)
    const subPath = [...path, key]

    // Nested type? Recurse if the value is a path traversal again.
    if (field.type.name === 'Json' && val !== null && typeof val === 'object' && !Array.isArray(val)) {
      const nestedTypeAttr = field.attributes.find((/** @type {any} */ a) => a.kind === 'type')
      if (nestedTypeAttr && isTypedJsonPath(val)) {
        // Nested type — recurse using the nested type's declaration.
        // We need to look it up from typedJsonMap (which carries '$nestedTypes'
        // for recursive resolution) — see makeTable wiring.
        const nestedType = typedJsonMap?.$nestedTypes?.get(nestedTypeAttr.name)
        if (nestedType) {
          clauses.push(...buildTypedJsonClauses(colExpr, val, nestedType, subPath, params, typedJsonMap, colName))
          continue
        }
        // Fallthrough: treat as leaf if we can't resolve (shouldn't happen
        // — parse-time validation catches unknown nested types).
      }
    }

    // Leaf comparison: emit a json_extract() expression at this path.
    const jsonPath = `'$.${subPath.map(p => p.replace(/'/g, "''")).join('.')}'`
    clauses.push(...jsonLeafClauses(() => `json_extract(${colExpr}, ${jsonPath})`, val, params,
      `${typeDecl.name}.${subPath.join('.')}`))
  }

  return clauses
}

// An Int or Float column compared with text that is not a number. SQLite
// converts numeric text by column affinity (`?qty=5` works) and compares
// anything else by storage class, so `{ not: '@me' }` matches every row and
// `{ gt: 'abc' }` answers by class rather than value -- a 200 with the wrong
// rows (FJS-3727). Numeric text stays valid.
const NUMERIC_TEXT = /^\s*[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?\s*$/

/** @param {string} key @param {any} val @param {string} op */
function refuseNonNumber(key, val, op) {
  if (typeof val === 'string') {
    if (NUMERIC_TEXT.test(val)) return
    throw new ValidationError([{ path: ['where', key], message:
      `'${key}' is a number column (Int or Float) and ${JSON.stringify(val.slice(0, 40))} is not a number, ` +
      `so '${op}' would compare it by storage class and answer the wrong rows -- a token such as @me is resolved before the query` }])
  }
  if (Array.isArray(val)) { for (const v of val) refuseNonNumber(key, v, op === 'equals' ? 'in' : op); return }
  if (val !== null && typeof val === 'object' && !(val instanceof Date))
    for (const [o, operand] of Object.entries(val)) if (DATE_COMPARE_OPS.has(o)) refuseNonNumber(key, operand, o)
}

// ─── Where clause ─────────────────────────────────────────────────────────────
//
// Supports:
//   { field: value }                  equality (null → IS NULL)
//   { field: { gt, gte, lt, lte } }   comparisons
//   { field: { in: [...] } }          IN
//   { field: { notIn: [...] } }       NOT IN
//   { field: { not: value } }         !=  (null → IS NOT NULL)
//   { field: { contains: str } }      LIKE %str%
//   { field: { startsWith: str } }    LIKE str%
//   { field: { endsWith: str } }      LIKE %str
//   { AND: [...] }                    AND group
//   { OR: [...] }                     OR group
//   { NOT: {...} }                    NOT (...)
//   "raw SQL string"                  passed through as-is
//
// Typed JSON path pushdown (when typedJsonMap is provided):
//   { addr: { city: 'NYC' } }              → json_extract(addr, '$.city') = ?
//   { addr: { coords: { lat: { gte: 40 } } } } → json_extract(addr, '$.coords.lat') >= ?
//   { addr: { city: { contains: 'Bos' } } }    → CAST(json_extract(addr, '$.city') AS TEXT) LIKE ?
//
// typedJsonMap: { fieldName: typeDecl } — only typed-Json fields appear here.
//
// Array columns (when fieldKinds is provided):
//   { tags: ['x', 'y'] }              the row holds x OR y   — IN over the elements
//   { tags: { equals: [...] } }       the row IS exactly that — ordered
//   { tags: { has, hasEvery, hasSome, hasNone, isEmpty } }
//
// fieldKinds: Map<fieldName, 'array'|'json'|'file'|'boolean'> for THIS model —
// what the column HOLDS, which the operand cannot say. `{ id: [1,2] }` and
// `{ tags: ['x','y'] }` are the same shape and mean different SQL, so without it
// the array column silently compiles to `"tags" IN ('x','y')`, which asks a JSON
// document whether it equals 'x'. It is the same fact a text operator needs, so
// it is one map rather than one per question.

// Coerce JS values that aren't valid SQLite bind types. The Bun driver will
// happily call `.toString()` on a Date, producing the human-readable form
// ("Mon Apr 27 2026 ...") which compares lexically wrong against ISO
// datetime columns. We normalize Dates to ISO 8601 here so comparisons
// line up with how DateTime values are stored.
//
// Functions, symbols, and undefined values can't be bound at all and Bun
// throws "Binding expected ..." — a useless error that doesn't say which
// field caused it. We catch that case here and re-throw with the field name
// so the user can find their bug in five seconds instead of five minutes.
//
// A Boolean column filtered by TEXT is the third case, and it is the one that
// fails silently. SQLite stores a Boolean as 0/1, a JS `true` binds as 1, and
// the string `'true'` binds as the text `'true'` — which matches no row and
// answers an empty list with a 200. `fieldKinds` already knows which columns
// are Boolean, so the conversion is available exactly where the guess would
// otherwise be one. Only the two spellings SQLite could never have stored;
// anything else is left alone and compares as itself.
/** @param {any} v @param {string} fieldName @param {Map<string, string> | null} fieldKinds */
function coerceOperand(v, fieldName, fieldKinds) {
  if (v instanceof Date) return v.toISOString()
  if (typeof v === 'string' && fieldKinds?.get(fieldName) === 'boolean') {
    if (v === 'true')  return 1
    if (v === 'false') return 0
  }
  return v
}
/** @param {any} v @param {string} fieldName */
function checkBindable(v, fieldName) {
  if (v === undefined) {
    throw new Error(`where clause: field "${fieldName}" was given undefined — did you mean null?`)
  }
  if (typeof v === 'function') {
    throw new Error(`where clause: field "${fieldName}" was given a function — you probably forgot to call it (e.g. \`${fieldName}: req.headers.get('x')\` not \`${fieldName}: req.headers.get\`)`)
  }
  if (typeof v === 'symbol') {
    throw new Error(`where clause: field "${fieldName}" was given a symbol — symbols can't be used in queries`)
  }
  // A plain object is the one unbindable value the driver does NOT throw on:
  // bun:sqlite reads it as a bag of NAMED parameters, and a statement built
  // with positional `?` matches none of its keys — so it runs with EVERY
  // binding dropped, including the WHERE, and reports no error. The read
  // answers nothing and the write changes nothing. Arrays and Dates are
  // legitimate operands and never reach here as a single value.
  if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
    throw new Error(`where clause: field "${fieldName}" was given an object where a value was expected — ` +
                    `an operator object belongs one level up (\`${fieldName}: { gt: 1 }\`), and a nested object needs @type(...) on the column`)
  }
  return v
}

const isFilterObject = (/** @type {any} */ v) => v !== null && typeof v === 'object' && !Array.isArray(v)

// A combinator's operand arrives as the caller wrote it. A string there is how
// a query string delivers `OR=[...]`, and buildWhere returns a string whole as
// SQL, so it is refused before it is mapped or walked.
/** @param {string} key @param {any} val */
function refuseCombinator(key, val) {
  const list = key !== 'NOT'
  const ok = list ? Array.isArray(val) && val.every(isFilterObject) : isFilterObject(val)
  if (ok) return
  const got = typeof val === 'string' ? 'a string' : Array.isArray(val) ? 'a list that holds a non-object' : val === null ? 'null' : `a ${typeof val}`
  throw new ValidationError([{ path: ['where', key], message: list
    ? `where.${key} takes a list of filters, got ${got} — \`${key}: [{ status: 'open' }, { status: 'late' }]\``
    : `"NOT" takes a filter object, got ${got} — \`NOT: { status: 'open' }\`` }])
}

// `columnMap` is a mapped model's field → column, threaded rather than folded
// into `fromExprMap` because the two mean different things at the one identifier
// point below: a `@from` field is a SUBQUERY and self-qualifying, where a mapped
// field is an ordinary column that still takes the table alias.
/**
 * The keys of a `where` whose scalar equality buildWhere writes into each branch
 * of its OR: plain columns compared to a primitive or null, beside an OR of two
 * or more branches. Anything an operator, a relation or a `@from` subquery
 * answers stays where the caller put it.
 * @param {any} where
 * @param {Record<string, string> | null} fromExprMap
 * @returns {string[] | null}
 */
function hoistableKeys(where, fromExprMap) {
  if (!Array.isArray(where.OR) || where.OR.length < 2) return null
  /** @type {string[]} */
  const keys = []
  for (const key of Object.keys(where)) {
    if (key === 'AND' || key === 'OR' || key === 'NOT' || key === '$raw' || fromExprMap?.[key] != null) continue
    const v = where[key]
    const t = typeof v
    if (v === null || t === 'string' || t === 'number' || t === 'boolean' || t === 'bigint') keys.push(key)
  }
  return keys.length ? keys : null
}

/**
 * @param {any} where  the caller's filter tree
 * @param {any[]} params  bindings, appended in clause order — the order IS the correctness (`FJS-262`)
 * @param {Record<string, string> | null} [fromExprMap]
 * @param {string | null} [tableAlias]
 * @param {any} [typedJsonMap]
 * @param {((key: string, val: any, params: any[], tableAlias: string | null) => string) | null} [relFilter]
 * @param {Map<string, string> | null} [fieldKinds]
 * @param {Record<string, string> | null} [columnMap]
 * @param {any} [pointMap]
 * @returns {string}
 */
export function buildWhere(where, params, fromExprMap = null, tableAlias = null, typedJsonMap = null, relFilter = null, fieldKinds = null, columnMap = null, pointMap = null) {
  if (!where) return ''
  if (typeof where === 'string') return where

  const clauses = []
  const aliasPrefix = tableAlias ? `${tableAlias}.` : ''

  // A scalar equality beside an OR is written into every branch. SQLite takes
  // `ownerId = ? AND (a = ? OR b = ?)` as one scan of the owner's index and
  // filters the OR over every row of it; `(ownerId = ? AND a = ?) OR (ownerId =
  // ? AND b = ?)` is a MULTI-INDEX OR, 48x faster over four (ownerId, bandN)
  // indexes, whenever sqlite_stat1 is empty (FJS-3912).
  const hoisted = hoistableKeys(where, fromExprMap)
  /** @type {string | null} */
  let hoistedSql = null
  /** @type {any[]} */
  const hoistedParams = []
  if (hoisted) {
    /** @type {Record<string, any>} */
    const eq = {}
    for (const k of hoisted) eq[k] = where[k]
    hoistedSql = buildWhere(eq, hoistedParams, fromExprMap, tableAlias, typedJsonMap, relFilter, fieldKinds, columnMap, pointMap)
  }

  // Object.keys, not Object.entries: entries allocates a pair per key and was
  // the largest single cost of a short where (FJS-3752).
  for (const key of Object.keys(where)) {
    const val = where[key]
    if (hoisted?.includes(key)) continue
    if (key === 'AND') {
      refuseCombinator(key, val)
      const parts = val.map((/** @type {any} */ w) => buildWhere(w, params, fromExprMap, tableAlias, typedJsonMap, relFilter, fieldKinds, columnMap, pointMap)).filter(Boolean)
      if (parts.length) clauses.push(`(${parts.join(' AND ')})`)
      continue
    }
    if (key === 'OR' && hoistedSql) {
      refuseCombinator(key, val)
      // Each branch binds the hoisted values again, in the order its SQL reads them.
      const parts = []
      for (const w of val) {
        /** @type {any[]} */
        const own = []
        const sql = buildWhere(w, own, fromExprMap, tableAlias, typedJsonMap, relFilter, fieldKinds, columnMap, pointMap)
        if (!sql) continue
        parts.push(`(${hoistedSql} AND (${sql}))`)
        params.push(...hoistedParams, ...own)
      }
      if (parts.length) clauses.push(`(${parts.join(' OR ')})`)
      else { clauses.push(hoistedSql); params.push(...hoistedParams) }
      continue
    }
    if (key === 'OR') {
      refuseCombinator(key, val)
      const parts = val.map((/** @type {any} */ w) => buildWhere(w, params, fromExprMap, tableAlias, typedJsonMap, relFilter, fieldKinds, columnMap, pointMap)).filter(Boolean)
      if (parts.length) clauses.push(`(${parts.join(' OR ')})`)
      continue
    }
    if (key === 'NOT') {
      refuseCombinator(key, val)
      const inner = buildWhere(val, params, fromExprMap, tableAlias, typedJsonMap, relFilter, fieldKinds, columnMap, pointMap)
      if (inner) clauses.push(`NOT (${inner})`)
      continue
    }

    // ── Relation filters: some / every / none / is / isNot ──────────────────
    // When `key` names a relation (resolved by the client-supplied relFilter),
    // compile a correlated EXISTS/NOT EXISTS subquery instead of a column test.
    // relFilter returns: SQL string (a clause), '' (relation but no-op), or
    // undefined (not a relation → fall through to normal column handling).
    if (relFilter && val !== null && typeof val === 'object' && !Array.isArray(val) && !(val instanceof Date)) {
      const relSql = relFilter(key, val, params, tableAlias)
      if (relSql !== undefined) {
        if (relSql) clauses.push(relSql)
        continue
      }
    }
    if (key === '$raw') {
      // Only the tag's brand reaches the pattern. A string is how a caller's
      // text arrives -- JSON has no symbol -- and the bridge's `$` refusal reads
      // top-level keys only, so `NOT: { $raw }` from a query string or a WS
      // frame lands here at any depth (`FJS-D613`). The rule `orderBy.$raw`
      // already keeps.
      if (typeof val === 'string')
        throw new Error(
          `where.$raw must be a sql\`\` tag, not a string — the tag binds its values, ` +
          `a string would put them in the pattern. Write: where: { $raw: sql\`…\` }`)
      if (!isRawClause(val))
        throw new Error(`where.$raw must be a sql\`\` tag result, got ${val === null ? 'null' : typeof val}`)
      if (val.sql) {
        clauses.push(`(${val.sql})`)
        params.push(...val.params)
      }
      continue
    }

    // ── @point ──────────────────────────────────────────────────────────────
    //
    // `near`, `null` and `{ not: null }` are what a point answers. Everything else is refused by name,
    // because the stored value is JSON and JSON compares as text: `equals` on a
    // coordinate would match the serialized bytes, key order and punctuation
    // included, and answer an empty list with a 200 — which is the same shape
    // `TEXT_OP_REFUSALS` exists for one column kind over.
    const pointInfo = pointMap?.[key]
    if (pointInfo && val !== null && typeof val === 'object' && !Array.isArray(val)) {
      const ops = Object.keys(val)
      const other = ops.filter(o => o !== 'near' && !(o === 'not' && val.not === null))
      if (other.length)
        throw new ValidationError([{ path: ['where', key], message:
          `"${other[0]}" cannot be asked of "${key}" — it is a @point, and a point answers "near": { lat, lng, within: '5mi' }, ` +
          `\`null\` for no location and \`{ not: null }\` for a location. Its coordinate columns are derived and not filterable directly.` }])
      if (ops.length) {
        const parts = []
        if (ops.includes('near')) parts.push(nearSql({ prefix: aliasPrefix }, key, pointInfo, val.near, params))
        if (ops.includes('not')) parts.push(`${aliasPrefix}${quoteIdent(columnMap?.[key] ?? key)} IS NOT NULL`)
        clauses.push(parts.length > 1 ? `(${parts.join(' AND ')})` : parts[0])
        continue
      }
    }
    if (pointInfo && (val === null || typeof val !== 'object')) {
      if (val === null) { clauses.push(`${aliasPrefix}${quoteIdent(columnMap?.[key] ?? key)} IS NULL`); continue }
      throw new ValidationError([{ path: ['where', key], message:
        `"${key}" is a @point and cannot be compared to a value — ask it "near": { lat, lng, within: '5mi' }, ` +
        `or \`null\` for the rows that have no location` }])
    }

    // ── Typed JSON path pushdown ────────────────────────────────────────────
    // If this top-level key references a Json @type(T) column AND the value is
    // an object that is NOT a known operator block (gt/gte/in/etc.), the user
    // is filtering on JSON sub-keys. Compile to json_extract() paths.
    //
    // We only enter this branch when typedJsonMap[key] exists. That means:
    //   1. The field is a Json column with @type(T) — the type was registered
    //      when the client was built.
    //   2. We have the type's structure available, so we know which sub-keys
    //      are valid and what types they have.
    const typedJsonInfo = typedJsonMap?.[key]
    if (typedJsonInfo && val !== null && typeof val === 'object' && !Array.isArray(val) && isTypedJsonPath(val)) {
      // A path into a LIST reads json_extract('$.name') on an array, which is
      // NULL for every row: a wrong answer that raises nothing.
      if (typedJsonInfo.list) throw new Error(
        `${JSON.stringify(key)} is Json @type(${typedJsonInfo.name}[]), a list of them, so a where cannot name a path into it ` +
        `(every row's '$.${Object.keys(val)[0]}' is NULL on an array). Read the rows and filter the list, or hold the records in a model`)
      const colExpr = `${aliasPrefix}${quoteIdent(key)}`
      const subClauses = buildTypedJsonClauses(colExpr, val, typedJsonInfo, [], params, typedJsonMap, key)
      if (subClauses.length) clauses.push(subClauses.join(' AND '))
      continue
    }

    // @from field — use subquery expression instead of column name.
    // Subqueries are self-qualifying (they reference `t.` internally), so we
    // never prepend an extra alias prefix to them.
    const isFromExpr = fromExprMap?.[key] != null
    const col = isFromExpr ? fromExprMap[key] : `${aliasPrefix}${quoteIdent(columnMap?.[key] ?? key)}`

    if (val === null) { clauses.push(`${col} IS NULL`); continue }

    // Field-bound, so any "Binding expected" error names the field.
    const push = (/** @type {any} */ v) => params.push(checkBindable(coerceOperand(v, key, fieldKinds), key))

    const isArrayCol = fieldKinds?.get(key) === 'array'

    const dateKind = fieldKinds?.get(key)
    if (dateKind === 'instant' || dateKind === 'day') refuseNonDate(key, dateKind, val, 'equals')
    else if (dateKind === 'number' && !isFromExpr) refuseNonNumber(key, val, 'equals')

    // A long list binds as one JSON array (`inList`). Only where the column is
    // known: the cast it needs is wrong for an `Any` column and for a @from
    // expression, and a caller with no `fieldKinds` cannot say which it has.
    // An array column's elements are json_each values, which have no affinity.
    /** @param {any[]} operand @param {boolean} [not] */
    const longList = (operand, not = false) => {
      if (operand.length <= IN_INLINE || isFromExpr || !fieldKinds) return null
      const values = operand.map(v => checkBindable(coerceOperand(v, key, fieldKinds), key))
      return isArrayCol
        ? inList('value', values, params, { affinity: false })
        : inList(col, values, params, { not, affinity: fieldKinds.get(key) !== 'any' })
    }

    // A scalar's membership. `IN (NULL)` is never true and `NOT IN` drops every
    // NULL row, so a null member is asked as IS NULL beside the rest; a list
    // without one keeps NOT IN's NULL rows, which it excluded no value from
    // (FJS-3580).
    /** @param {any[]} list @param {boolean} not */
    const membership = (list, not) => {
      const rest = list.filter(v => v !== null)
      if (!rest.length) return `${col} IS ${not ? 'NOT ' : ''}NULL`
      const sql = longList(rest, not) ?? `${col} ${not ? 'NOT IN' : 'IN'} (${rest.map(v => operandSql(v, push)).join(', ')})`
      const named = rest.length < list.length
      return named === not ? sql : `(${sql} OR ${col} IS NULL)`
    }

    if (typeof val !== 'object' || Array.isArray(val) || val instanceof Date) {
      if (Array.isArray(val)) {
        if (!val.length) { clauses.push('0 = 1'); continue }
        // The shorthand says the same thing either way — the column's value is
        // in this list. A scalar has one value; an array column supplies its
        // elements, so the IN moves inside json_each. For an exact, ordered
        // match, say `equals`.
        if (!isArrayCol) { clauses.push(membership(val, false)); continue }
        const long = longList(val)
        const list = long ? null : val.map(v => operandSql(v, push)).join(', ')
        clauses.push(`EXISTS (SELECT 1 FROM json_each(${col}) WHERE ${long ?? `value IN (${list})`})`)
      } else if (typeof val === 'boolean' && isFromExpr && col.includes('EXISTS')) {
        // EXISTS subquery — already returns 0/1; emit directly or negate
        clauses.push(val ? col : `NOT ${col}`)
      } else {
        clauses.push(`${col} = ${operandSql(val, push)}`)
      }
      continue
    }

    for (const op of Object.keys(val)) {
      const operand = val[op]
      // json_each and json() raise "malformed JSON" on a column that is not a
      // JSON document — a message naming neither the field nor the operator.
      // Say it here instead, while both are still in hand.
      // Both refusals below are ValidationErrors rather than bare Errors: an
      // operator the column cannot answer is a caller error, and junction maps
      // the name to a 400. A 500 would say the server broke.
      if (ARRAY_OPS.has(op) && fieldKinds && !isArrayCol)
        throw new ValidationError([{ path: ['where', key], message:
          `"${op}" is an array operator and "${key}" is not an array field` }])

      if (LIST_OPS.has(op) && operand != null && !Array.isArray(operand))
        throw new ValidationError([{ path: ['where', key], message:
          `"${op}" takes a list, got ${typeof operand === 'object' ? 'an object' : `a ${typeof operand}`} — ` +
          `\`${key}: { ${op}: ['a', 'b'] }\`; a comma-separated string is one value` }])

      // A string operator on a column that does not hold text answers the wrong
      // question instead of failing — see TEXT_OP_REFUSALS.
      if (TEXT_OPS.has(op)) {
        const refusal = TEXT_OP_REFUSALS[fieldKinds?.get(key) ?? '']
        if (refusal) throw new ValidationError([{ path: ['where', key], message: refusal(key, op) }])
      }

      switch (op) {
        case 'gt':         push(operand);              clauses.push(`${col} > ?`);           break
        case 'gte':        push(operand);              clauses.push(`${col} >= ?`);          break
        case 'lt':         push(operand);              clauses.push(`${col} < ?`);           break
        case 'lte':        push(operand);              clauses.push(`${col} <= ?`);          break
        case 'contains':
        case 'startsWith':
        case 'endsWith':   push(likePattern(op, operand)); clauses.push(`${col} ${LIKE_SQL}`); break
        // `in` and the bare-array shorthand are documented as the same question,
        // so they have to compile the same way: on an array column the row
        // supplies several values and the IN moves inside json_each. Without
        // this the shorthand answered and its own explicit spelling did not.
        case 'in': {
          if (!operand?.length) { clauses.push('0 = 1'); break }
          if (!isArrayCol) { clauses.push(membership(operand, false)); break }
          const long = longList(operand)
          const list = long ? null : operand.map((/** @type {any} */ v) => operandSql(v, push)).join(', ')
          clauses.push(`EXISTS (SELECT 1 FROM json_each(${col}) WHERE ${long ?? `value IN (${list})`})`)
          break
        }
        case 'notIn': {
          if (!operand?.length) { clauses.push(ALWAYS); break }
          if (!isArrayCol) { clauses.push(membership(operand, true)); break }
          // The array form negates an EXISTS, so its inner list stays an IN.
          const long = longList(operand)
          const list = long ? null : operand.map((/** @type {any} */ v) => operandSql(v, push)).join(', ')
          clauses.push(`NOT EXISTS (SELECT 1 FROM json_each(${col}) WHERE ${long ?? `value IN (${list})`})`)
          break
        }
        case 'has':
          // element exists in JSON array: json_each(col) WHERE value = ?
          push(operand)
          clauses.push(`EXISTS (SELECT 1 FROM json_each(${col}) WHERE value = ?)`)
          break
        case 'hasEvery':
          // all elements present
          if (!operand?.length) { clauses.push(ALWAYS); break }
          for (const v of operand) {
            push(v)
            clauses.push(`EXISTS (SELECT 1 FROM json_each(${col}) WHERE value = ?)`)
          }
          break
        case 'hasSome':
          // at least one element present
          if (!operand?.length) { clauses.push('0 = 1'); break }
          {
            const parts = operand.map((/** @type {any} */ v) => { push(v); return `EXISTS (SELECT 1 FROM json_each(${col}) WHERE value = ?)` })
            clauses.push(`(${parts.join(' OR ')})`)
          }
          break
        case 'hasNone':
          // none of these elements present
          if (!operand?.length) { clauses.push(ALWAYS); break }
          clauses.push(`NOT EXISTS (SELECT 1 FROM json_each(${col}) WHERE ${
            inList('value', operand.map((/** @type {any} */ v) => checkBindable(coerceOperand(v, key, fieldKinds), key)), params, { affinity: false })})`)
          break
        case 'isEmpty':
          clauses.push(operand ? `json_array_length(${col}) = 0` : `json_array_length(${col}) > 0`)
          break
        case 'equals':
          // The exact set, in order. json() on both sides normalizes whitespace,
          // so a row a JS migration wrote as `[ "x", "y" ]` still matches.
          if (isArrayCol && Array.isArray(operand)) {
            push(JSON.stringify(operand))
            clauses.push(`json(${col}) = json(?)`)
            break
          }
          if (operand === null) { clauses.push(`${col} IS NULL`); break }
          clauses.push(`${col} = ${operandSql(operand, push)}`)
          break
        case 'not':
          if (operand === null) { clauses.push(`${col} IS NOT NULL`); break }
          if (Array.isArray(operand)) {
            // Without this the array falls into `col != ?` with one placeholder
            // and N bindings, and SQLite answers about placeholder counts.
            if (isArrayCol) {
              push(JSON.stringify(operand))
              clauses.push(`json(${col}) != json(?)`)
            } else {
              if (!operand.length) { clauses.push(ALWAYS); break }
              const long = longList(operand, true)
              if (!long) operand.forEach(v => push(v))
              clauses.push(`(${long ?? `${col} NOT IN (${operand.map(() => '?').join(', ')})`} OR ${col} IS NULL)`)
            }
            break
          }
          clauses.push(`(${col} != ${operandSql(operand, push)} OR ${col} IS NULL)`)
          break
        default: {
          // An untyped `Json` column has no declared shape to traverse, so a
          // structural filter lands here and reads as a misspelt operator —
          // which sends the reader looking for the wrong thing (FJS-206). The
          // column is the diagnosis, and both ways forward are stated.
          const untypedJson = fieldKinds?.get(key) === 'json' && !typedJsonMap?.[key]
          // A ValidationError for the reason stated at the top of this loop: an
          // operator that does not exist is a caller error and junction answers
          // 400. It was the one refusal here that stayed a bare Error, so
          // `?status[nope]=1` — caller-supplied text — came back a 500 blaming
          // the server, on a modelled service as readily as a modelless one.
          throw new ValidationError([{ path: ['where', key], message:
            `Unknown where operator "${op}" on field "${key}"` +
            // The valid list comes off WHERE_OPS, which already exists for the
            // typed-JSON walk and is exactly this switch's cases — asserted, so
            // an operator added to one and not the other is a test failure
            // rather than a message that quietly lies.
            (untypedJson ? '' : ` — one of: ${[...WHERE_OPS].sort().join(', ')}`) +
            (untypedJson
              ? ` — "${key}" is an untyped Json column, so there is no declared shape to traverse and "${op}" ` +
                `was read as an operator. Declare @type(...) on the column to filter by path, or filter it as ` +
                `it stands with $raw: where: { $raw: sql\`json_extract("${key}", '$.${op}') = ...\` }`
              : '') }])
        }
      }
    }
  }

  return clauses.join(' AND ')
}

// Emit a scalar as SQL: a literal where that is safe, a bound `?` otherwise.
//
// A boolean is 0 or 1 and nothing else — no escaping, no injection surface, and
// a plan cache bounded at two strings per predicate. It is inlined because the
// POLICY compiler (@@scope, @@allow, the soft-delete clause) already inlines it,
// and one meaning reaching SQLite two ways is not free: SQLite proves that a
// query implies a PARTIAL INDEX when it PREPARES the query, and a `?` proves
// nothing there — so a partial index over a boolean was reachable through a
// $scope and never through a caller's own filter (FJS-578).
//
// `push` still coerces a boolean itself, for every caller that keeps binding.
/** @param {any} v @param {(v: any) => void} push */
function operandSql(v, push) {
  if (typeof v === 'boolean') return v ? '1' : '0'
  push(v)
  return '?'
}

// ─── Order by ─────────────────────────────────────────────────────────────────
//
// `$raw` is the escape hatch `where` has had all along and the sort side did
// not, which is the actual gap behind FJS-D28: everything monotonic in a stored
// column already sorts, and what does not — *snoozed last regardless of due
// date*, a weighted score — could not be said at all (FJS-230).
//
//   orderBy: { $raw: sql`CASE WHEN "snoozedUntil" > ${now()} THEN 1 ELSE 0 END ASC, "dueAt" ASC` }
//
// The fragment is the whole ORDER BY tail, direction included, because that is
// what a sort no builder can express needs: several keys, in an order only the
// caller knows. It composes with ordinary keys in the position it is written.
//
// **It must be a `sql` tag, and a plain string is refused by name.** The tag's
// static text is written by the app author and its interpolations are bound, so
// Invariant 8 holds unchanged — caller-supplied values never enter the pattern.
// A bare string is exactly how a caller-supplied one would arrive, so accepting
// it would turn the hatch into an injection.
//
// Params travel in a SEPARATE array the caller splices in at the ORDER BY, not
// into the statement's params as they are built: positional binds make the
// order the correctness, and ORDER BY comes after both the WHERE and the row
// policy that is appended to it (FJS-215 is the same lesson).

/** @param {any} val @param {any[]} outParams */
function rawOrderPart(val, outParams) {
  if (typeof val === 'string')
    throw new Error(
      `orderBy $raw must be a sql\`\` tag, not a string — the tag binds its values, ` +
      `a string would put them in the pattern. Write: orderBy: { $raw: sql\`…\` }`)
  if (!isRawClause(val) && !isSqlFragment(val))
    throw new Error(`orderBy $raw must be a sql\`\` tag result, got ${val === null ? 'null' : typeof val}`)
  if (!val.sql.trim()) throw new Error('orderBy $raw is empty')
  outParams.push(...val.params)
  return val.sql.trim()
}

/**
 * A caller's query vector → the bytes the comparison binds.
 *
 * The dimension checked against is the COLUMN's, never the argument's length:
 * a 768-dimension query against a 1536-dimension column is a caller mistake,
 * and `vec_distance_cosine` answers it with a dimension-mismatch throw naming
 * neither the field nor the model. This refuses first and names both.
 *
 * Every other refusal — a zero vector, a NaN, a wrong length — is
 * `toVectorBytes`, so a query vector is held to exactly what a stored one is.
 * The zero vector is the one that matters: it scores NULL, NULL sorts first,
 * and a caller who embedded an empty string would otherwise get a result list
 * ordered by nothing, with a 200.
 */
/** @param {any} value @param {number} dim @param {string} field */
export function vectorQueryBytes(value, dim, field) {
  if (value == null)
    throw new ValidationError([{ path: [field], message:
      `orderBy "${field}".near needs a vector of ${dim} numbers — got ${value === null ? 'null' : 'undefined'}` }])
  try {
    return toVectorBytes(value, dim, `orderBy "${field}".near`)
  } catch (/** @type {any} */ err) {
    throw new ValidationError([{ path: [field], message: err.message }])
  }
}

/**
 * The similarity ordering this orderBy asks for, or `null`.
 *
 * A PLAN rather than a list of field names, because three facts travel together
 * and the position one is the reason this function exists.
 *
 * **A `near` key must be the FIRST key in the orderBy.** It is the only shape
 * both implementations can produce: the SQL path sorts inside SQLite, the JS
 * path sorts a fetched candidate set, and a `near` behind another key means
 * *group by that key, then rank within the group* — which JS can only do by
 * reimplementing SQLite's own comparison (affinity, storage class, NULLS), the
 * `compare()` trap `policy.js` pays for once already. Refused on BOTH engines
 * rather than on the one that cannot do it, or the same query answers a
 * different ORDER on a server that installed `sqlite-vec` than on one that did
 * not, with nothing raised. Keys AFTER it are kept and break ties.
 *
 * The plan's other half is the `IS NOT NULL` guard the compiled read owes the
 * column, and that is not an optimization: `vec_distance_cosine` THROWS on a
 * null operand rather than ranking the row last, so a single un-embedded row
 * fails the whole query. A backfill in progress, an optional column or one
 * failed job would otherwise 500 every similarity read on the model — measured,
 * and it is the first thing that happens when a real corpus loads a row at a
 * time. A row with no vector is absent from a nearest-first list, which is the
 * same answer the JS path gives by dropping it.
 */
/** @param {any} orderBy @param {any} vectorMap */
export function vectorOrderPlan(orderBy, vectorMap) {
  if (!orderBy || !vectorMap) return null

  const keys = []
  for (const item of Array.isArray(orderBy) ? orderBy : [orderBy]) {
    if (!item || typeof item !== 'object') continue
    for (const entry of Object.entries(item)) keys.push(entry)
  }

  let plan = null
  for (let i = 0; i < keys.length; i++) {
    const [field, dir] = keys[i]
    if (!vectorMap[field] || dir === null || typeof dir !== 'object' || dir.near === undefined) continue

    if (plan)
      throw new ValidationError([{ path: ['orderBy', field], message:
        `orderBy names two @vector columns at once — "${plan.field}" and "${field}". A row has one distance ` +
        'per query vector, and the second can only order rows the first left exactly tied, which floats are not.' }])

    if (i !== 0)
      throw new ValidationError([{ path: ['orderBy', field], message:
        `orderBy "${field}".near must be the first sort key — it is behind "${keys[0][0]}".\n` +
        '  A similarity ordering is the whole ordering; a key in front of it groups the rows and leaves the\n' +
        '  distance as a tie-break, which is not what a nearest-first list means. Keys after it are kept and\n' +
        '  do break ties.' }])

    plan = { field, dim: vectorMap[field].dim, near: dir.near, dir: dir.dir ?? 'asc' }
  }
  return plan
}

/**
 * The orderBy keys that follow the similarity one — the tie-break, and what the
 * JS path hands to the candidate query so its own stable sort reproduces the
 * SQL path's `ORDER BY <distance>, <the rest>`.
 */
/** @param {any} orderBy @param {string} field */
export function orderByAfterVector(orderBy, field) {
  const out = []
  let seen = false
  for (const item of Array.isArray(orderBy) ? orderBy : [orderBy]) {
    if (!item || typeof item !== 'object') continue
    /** @type {Record<string, any>} */
    const kept = {}
    for (const [k, v] of Object.entries(item)) {
      if (k === field && !seen) { seen = true; continue }
      kept[k] = v
    }
    if (Object.keys(kept).length) out.push(kept)
  }
  return out.length ? out : null
}

/**
 * `orderBy: { embedding: { near: v } }` → one ORDER BY term.
 *
 * ONE owner because there are two order builders — the flat one and the
 * relation one — and the point branch above is emitted twice for want of this.
 * Two spellings of a distance is how the two disagree about `NULLS LAST`, which
 * is the part that decides whether a failed embedding opens every result list.
 */
/** @param {string} field @param {string} col @param {any} val @param {any} vectorInfo @param {string | null} sqlDistanceFn @param {any[]} outParams */
function vectorOrderSql(field, col, val, vectorInfo, sqlDistanceFn, outParams) {
  // Reached only where the caller's read cannot fall back to the JS path —
  // `search()`, which resolves its rows through FTS5 and then orders them, so
  // there is no candidate set for `scoreByDistance` to rank. `findMany` scores
  // in JavaScript instead of arriving here (`FJS-D331`).
  if (!sqlDistanceFn)
    throw new Error(
      `orderBy "${field}".near inside search() needs a SQL distance function and this engine has none.\n` +
      '  Install sqlite-vec on the server (`bun add sqlite-vec`), or order a findMany by it — that path\n' +
      '  scores in JavaScript on any engine.')

  const q = vectorQueryBytes(val.near, vectorInfo.dim, field)
  const d = String(val.dir ?? 'asc').toUpperCase()
  if (d !== 'ASC' && d !== 'DESC')
    throw new Error(`orderBy direction must be 'asc' or 'desc', got: ${val.dir}`)
  outParams.push(q)
  // NULLS LAST for the zero vector: its distance is NULL, and NULL sorts first
  // ascending, so a failed embed() would be the best match for every query.
  return `${sqlDistanceFn}(${quoteIdent(col)}, ?) ${d} NULLS LAST`
}

/**
 * The LIMIT/OFFSET tail of a statement. SQLite's grammar has OFFSET only after
 * LIMIT, so a caller paging by offset alone gets `LIMIT -1` (no cap) rather
 * than a syntax error at prepare.
 *
 * Both are BINDS, so page 40 of a list is the statement page 1 already
 * prepared; written into the text each page was a new entry in the statement
 * cache and pushed the hot set out. The binds close the list, which positional
 * binding allows only where nothing is pushed after the page — every caller
 * puts it last. `null` means no page.
 * @param {any} limit
 * @param {any} offset
 * @returns {SqlFragment | null}
 */
export function pageSql(limit, offset) {
  if (limit == null && !offset) return null
  return offset == null
    ? sqlFragment(' LIMIT ?', [Number(limit)])
    : sqlFragment(' LIMIT ? OFFSET ?', [limit == null ? -1 : Number(limit), Number(offset)])
}

/**
 * @param {any} orderBy
 * @param {any[]} [outParams]
 * @param {Record<string, string> | null} [columnMap]
 * @param {any} [pointMap]
 * @param {any} [vectorMap]
 * @param {string | null} [sqlDistanceFn]
 */
export function buildOrderBy(orderBy, outParams = [], columnMap = null, pointMap = null, vectorMap = null, sqlDistanceFn = null) {
  if (!orderBy) return ''
  // Graded for effect: a `near` key behind another one is refused here as well
  // as at the read, so a caller that builds its own SELECT — `search()` — is
  // held to the same rule as `findMany`. Pure, so asking twice costs a walk of
  // the keys.
  vectorOrderPlan(orderBy, vectorMap)
  const items = Array.isArray(orderBy) ? orderBy : [orderBy]
  const parts  = []
  for (const item of items) {
    for (const [field, dir] of Object.entries(item)) {
      const col = columnMap?.[field] ?? field
      if (field === '$raw') { parts.push(rawOrderPart(dir, outParams)); continue }

      // orderBy: { site: { near: { lat, lng } } } — nearest first.
      //
      // The order has to be the QUERY's, not the page's: a list sorted after it
      // was selected is the wrong twenty rows, silently, the moment there is a
      // second page (`FJS-D321`). The expression is the same haversine the
      // filter measures with, so a row cannot sort into a position its own
      // filter disagrees with.
      const pointInfo = pointMap?.[field]
      if (pointInfo && dir !== null && typeof dir === 'object' && dir.near) {
        const center = centerOf(dir.near)
        if (!center)
          throw new Error(`orderBy ${field}.near needs a numeric lat and lng`)
        const [latName, lngName] = pointColumns(field, pointInfo)
        const d = String(dir.dir ?? 'asc').toUpperCase()
        if (d !== 'ASC' && d !== 'DESC')
          throw new Error(`orderBy direction must be 'asc' or 'desc', got: ${dir.dir}`)
        // A row with no location is at no distance, not at zero. The expression
        // is NULL for it and SQLite sorts a NULL first ascending, so without
        // this a nearest-first list opens with every row that has no
        // coordinate — measured, and with a 200.
        parts.push(`${haversineSql(quoteIdent(latName), quoteIdent(lngName), center, outParams)} ${d} NULLS LAST`)
        continue
      }
      if (pointInfo)
        throw new Error(
          `orderBy "${field}" is a @point and sorts by nothing on its own — ` +
          `it holds JSON, which orders as text. Say { ${field}: { near: { lat, lng } } } for nearest first.`)

      // orderBy: { embedding: { near: vector } } — most similar first.
      //
      // `FJS-D333`: an ordering on the ordinary read rather than a verb of its
      // own, so `where`, `select`, `include`, cursors, `@@softDelete`, the
      // tenant filter, both row policies and the gate all apply by doing
      // nothing. `search()` earned a verb because FTS5 is a different engine on
      // a different table; a vector column is on the model's own table.
      //
      // Two NULLs to keep apart, and neither is a row that merely sorts late.
      // A NULL COLUMN is an un-embedded row — the extension throws on it rather
      // than losing it, so the read carries `IS NOT NULL` itself. A NULL
      // DISTANCE is the zero vector: `vec_distance_cosine` cannot divide by a
      // zero norm and answers NULL, which sorts FIRST ascending, so a failed
      // `embed()` would open every result list with a 200 and nothing raised.
      // `NULLS LAST` is what the point branch above learned the same way.
      const vectorInfo = vectorMap?.[field]
      if (vectorInfo && dir !== null && typeof dir === 'object' && dir.near !== undefined) {
        parts.push(vectorOrderSql(field, col, dir, vectorInfo, sqlDistanceFn, outParams))
        continue
      }
      if (vectorInfo)
        throw new Error(
          `orderBy "${field}" is a @vector and sorts by nothing on its own — ` +
          `it holds bytes, which order as opaque text. Say { ${field}: { near: vector } } for most similar first.`)

      // Relation orderBy — { relation: { field: 'asc' } } — handled separately
      if (dir !== null && typeof dir === 'object') {
        // Object form: { field: { dir: 'asc', nulls: 'last' } }
        // Relation objects (no 'dir' key) are skipped here — handled by buildRelationOrderBy
        if (dir.dir == null) continue
        const d = dir.dir.toUpperCase()
        if (d !== 'ASC' && d !== 'DESC')
          throw new Error(`orderBy direction must be 'asc' or 'desc', got: ${dir.dir}`)
        let expr = `"${col}" ${d}`
        if (dir.nulls) {
          const n = dir.nulls.toUpperCase()
          if (n !== 'FIRST' && n !== 'LAST')
            throw new Error(`orderBy nulls must be 'first' or 'last', got: ${dir.nulls}`)
          expr += ` NULLS ${n}`
        }
        parts.push(expr)
        continue
      }
      const d = dir.toUpperCase()
      if (d !== 'ASC' && d !== 'DESC')
        throw new Error(`orderBy direction must be 'asc' or 'desc', got: ${dir}`)
      parts.push(`"${col}" ${d}`)
    }
  }
  return parts.join(', ')
}

// ─── Named aggregates with FILTER ────────────────────────────────────────────
//
// Any _-prefixed key in aggregate()/groupBy() args whose value is an object
// with a count/sum/avg/min/max key is treated as a named filtered aggregate:
//
//   _countPaid: { count: true,   filter: sql`status = 'paid'` }
//   _sumPaid:   { sum: 'amount', filter: sql`status = 'paid'` }
//   _avgActive: { avg: 'score',  filter: sql`active = 1` }
//
// The FILTER clause uses the same sql`` tag as where.$raw for safe param binding.
//
// Result shape:
//   { _countPaid: 72, _sumPaid: 3200, _avgActive: 8.4 }

const _NAMED_AGG_FNS = ['count', 'sum', 'avg', 'min', 'max']

/** Returns true if this args key+value is a named aggregate spec */
/** @param {string} key @param {unknown} val */
export function isNamedAgg(key, val) {
  return key.startsWith('_')
    && val !== null
    && typeof val === 'object'
    && !Array.isArray(val)
    && _NAMED_AGG_FNS.some(fn => fn in val)
}

/**
 * Build a SELECT expression for a named aggregate.
 * Returns { expr: string, params: any[] }
 *
 * spec: { count?, sum?, avg?, min?, max?, filter?: RawClause | string, distinct?: boolean }
 *
 * `member` builds `sum: { column, path }` — a member of a Json column, which
 * only the table knows how to read (FJS-D1062); it gets the SQL function and
 * the checked filter.
 */
/** @param {string} alias @param {any} spec @param {any[]} extraParams @param {any} [member] */
export function buildNamedAggExpr(alias, spec, extraParams, member) {
  const fn = _NAMED_AGG_FNS.find(f => f in spec)
  if (!fn) throw new Error(`Named aggregate "${alias}" must specify count, sum, avg, min, or max`)
  const target = spec[fn]
  if (member && fn !== 'count' && target !== null && typeof target === 'object' && !Array.isArray(target))
    return member(fn.toUpperCase(), target, namedAggFilter(alias, spec))

  let aggExpr
  if (fn === 'count') {
    if (spec.count === true || spec.count === '*') {
      aggExpr = spec.distinct ? `COUNT(DISTINCT *)` : `COUNT(*)`
    } else {
      aggExpr = spec.distinct ? `COUNT(DISTINCT ${quoteIdent(spec.count)})` : `COUNT(${quoteIdent(spec.count)})`
    }
  } else {
    const sqlFn = fn.toUpperCase()
    aggExpr = spec.distinct
      ? `${sqlFn}(DISTINCT ${quoteIdent(spec[fn])})`
      : `${sqlFn}(${quoteIdent(spec[fn])})`
  }

  const filter = namedAggFilter(alias, spec)
  if (filter) extraParams.push(...filter.params)
  return `${aggExpr}${filter ? ` FILTER (WHERE ${filter.sql})` : ''} AS "__nagg__${alias}"`
}

// A named aggregate's FILTER (WHERE ...). The fragment must arrive as a sql``
// tag and a plain string is refused — the same rule `orderBy: { $raw }`
// applies, for the same reason: a string is how an injected one arrives.
// `query()` dispatches a caller's own object here (`db.order.query(req.query)`
// is the documented shape), so a spec key reaching this line came off the wire.
/** @param {string} alias @param {any} spec */
function namedAggFilter(alias, spec) {
  if (!spec.filter) return null
  if (!isRawClause(spec.filter))
    throw new ValidationError([{
      path:    [alias, 'filter'],
      message: `Named aggregate "${alias}" filter must be a sql\`\` tag result — ` +
               `a plain string cannot be bound and is how an injected fragment arrives`,
    }])
  return spec.filter
}

/** Extract all named aggregate entries from an args object */
/** @param {any} args */
export function extractNamedAggs(args) {
  return Object.entries(args).filter(([k, v]) => isNamedAgg(k, v))
}
//
// Handles { relation: { field: 'asc' } } and nested { rel1: { rel2: { field: 'asc' } } }.
// Only works for belongsTo relations (single-row joins). hasMany is silently skipped
// with an error — sorting by a hasMany field is ambiguous.
//
// Returns:
//   joinClauses  — array of LEFT JOIN strings to splice into the FROM clause
//   orderParts   — array of ORDER BY expressions (aliased table column refs)
//
// Each JOIN alias is deterministic: _ob_{rel1} for depth 1, _ob_{rel1}_{rel2} for depth 2.
// Aliases are unique even when the same relation is used in multiple orderBy items.
//
// Example:
//   orderBy: { author: { name: 'asc' } }
//   → LEFT JOIN "users" _ob_author ON _ob_author."id" = t."authorId"
//   → ORDER BY _ob_author."name" ASC
//
//   orderBy: [{ author: { team: { name: 'asc' } } }]
//   → LEFT JOIN "users" _ob_author ON _ob_author."id" = t."authorId"
//     LEFT JOIN "teams" _ob_author_team ON _ob_author_team."id" = _ob_author."teamId"
//   → ORDER BY _ob_author_team."name" ASC

/**
 * @param {any} orderBy
 * @param {string} modelName
 * @param {Record<string, any>} shapes   `ctx.shapes` — the relations a hop crosses are the current model's
 * @param {(m: string) => string} [modelToTable]
 * @param {any[]} [outParams]
 * @param {any} [pointMap]
 * @param {any} [vectorMap]
 * @param {string | null} [sqlDistanceFn]
 * @param {Record<string, string> | null} [columnMap]
 */
export function buildRelationOrderBy(orderBy, modelName, shapes, modelToTable = (m) => m, outParams = [], pointMap = null, vectorMap = null, sqlDistanceFn = null, columnMap = null) {
  if (!orderBy) return { joinClauses: [], orderParts: [] }

  const items       = Array.isArray(orderBy) ? orderBy : [orderBy]
  /** @type {string[]} */
  const joinClauses = []   // deduplicated by alias
  const seenAliases = new Set()
  // entries preserves positional order for mixed flat + relation orderBy.
  // Each entry is either:
  //   { flat: true,  sql: '"name" ASC' }
  //   { flat: false, sql: '_ob_company."name" ASC' }  (relation/aggregate)
  const entries     = []

  for (const item of items) {
    for (const [key, val] of Object.entries(item)) {
      // A raw fragment is flat — it names its own columns, and under a JOIN the
      // caller qualifies them, because only the caller knows what the fragment
      // is about. Marked `raw` so the `t.` rewrite below leaves it alone: that
      // regex would turn `"snoozedUntil" > ?` into `t."snoozedUntil" > ?` and
      // stop after the first column, qualifying one name in a fragment that has
      // several.
      if (key === '$raw') {
        entries.push({ flat: true, raw: true, sql: rawOrderPart(val, outParams) })
        continue
      }
      // A point ordered by distance is FLAT — it reads two columns of this
      // table. Without this it looks like a relation hop (an object value under
      // a name that is not a column) and is refused as a relation that does not
      // exist, which is the one wrong answer available here.
      // Same reason as the point below: a vector ordered by similarity reads a
      // column of THIS table, so it is flat. Without this it looks like a
      // relation hop and is refused as a relation that does not exist.
      const vec = vectorMap?.[key]
      if (vec && val && typeof val === 'object' && val.near !== undefined) {
        entries.push({ flat: true, cols: [columnMap?.[key] ?? key], sql:
          vectorOrderSql(key, columnMap?.[key] ?? key, val, vec, sqlDistanceFn, outParams) })
        continue
      }

      const pt = pointMap?.[key]
      if (pt && val && typeof val === 'object' && val.near) {
        const center = centerOf(val.near)
        if (!center) throw new Error(`orderBy ${key}.near needs a numeric lat and lng`)
        const [latName, lngName] = pointColumns(key, pt)
        const d = String(val.dir ?? 'asc').toUpperCase()
        if (d !== 'ASC' && d !== 'DESC')
          throw new Error(`orderBy direction must be 'asc' or 'desc', got: ${val.dir}`)
        entries.push({ flat: true, cols: [latName, lngName], sql:
          `${haversineSql(quoteIdent(latName), quoteIdent(lngName), center, outParams)} ${d} NULLS LAST` })
        continue
      }

      // Flat scalar form:  { col: 'asc'|'desc' }
      if (val === null || typeof val !== 'object') {
        const d = String(val).toUpperCase()
        if (d !== 'ASC' && d !== 'DESC')
          throw new Error(`orderBy direction must be 'asc' or 'desc', got: ${val}`)
        entries.push({ flat: true, sql: `${quoteIdent(key)} ${d}` })
        continue
      }
      // Flat object config form:  { col: { dir: 'asc', nulls: 'last' } }
      // (A relation spec never has a 'dir' key — it has relation/field keys.)
      if ('dir' in val) {
        const d = val.dir.toUpperCase()
        if (d !== 'ASC' && d !== 'DESC')
          throw new Error(`orderBy direction must be 'asc' or 'desc', got: ${val.dir}`)
        let s = `${quoteIdent(key)} ${d}`
        if (val.nulls) {
          const n = val.nulls.toUpperCase()
          if (n !== 'FIRST' && n !== 'LAST')
            throw new Error(`orderBy nulls must be 'first' or 'last', got: ${val.nulls}`)
          s += ` NULLS ${n}`
        }
        entries.push({ flat: true, sql: s })
        continue
      }

      // Detect aggregate orderBy: { posts: { _count: 'asc' } } or { posts: { _sum: { amount: 'asc' } } }
      const aggKeys = Object.keys(val).filter(k => k === '_count' || k === '_sum' || k === '_avg' || k === '_min' || k === '_max')
      if (aggKeys.length > 0) {
        /** @type {string[]} */
        const sub = []
        _buildAggregateOrder(key, val, aggKeys, modelName, shapes, sub, modelToTable)
        for (const s of sub) entries.push({ flat: false, sql: s })
      } else {
        /** @type {string[]} */
        const sub = []
        _walkRelationOrder(key, val, modelName, 't', shapes, joinClauses, sub, seenAliases, `_ob_${key}`, modelToTable)
        for (const s of sub) entries.push({ flat: false, sql: s })
      }
    }
  }

  // When JOINs exist, flat entries must be prefixed with `t.` to avoid ambiguous
  // column references (e.g. `id` exists on both joined tables). We emit the full
  // ordered list — caller must SKIP calling buildOrderBy() when joinClauses.length > 0.
  // When there are no JOINs, we return only relation/aggregate parts; the caller
  // uses buildOrderBy() for the flat parts (which is already positionally fine).
  if (joinClauses.length > 0) {
    // A distance order is flat and does NOT begin with its column — it begins
    // with a function call, so the leading-identifier rewrite below never fired
    // on one and the column reached SQLite unqualified. With a joined table
    // carrying a column of the same name that is `ambiguous column name` and
    // the whole read fails; measured on `@vector` and true of `@point` since it
    // shipped. Those entries name their columns instead, and the lookbehind is
    // what keeps a second pass from qualifying an already-qualified one.
    const orderParts = entries.map(e => {
      if (!e.flat || e.raw) return e.sql
      if (!e.cols) return e.sql.replace(/^"([^"]+)"/, 't."$1"')
      let sql = e.sql
      for (const c of e.cols) sql = sql.replace(new RegExp(`(?<!\\.)"${c}"`, 'g'), `t."${c}"`)
      return sql
    })
    return { joinClauses, orderParts }
  }
  // A raw part is flat and still has to come back here: the caller only falls
  // through to buildOrderBy for the flat ones when there are no joins, and that
  // is the same list built twice. Returning it in both places would emit it
  // twice, so it rides the non-flat channel only when buildOrderBy is skipped.
  const orderParts = entries.filter(e => !e.flat).map(e => e.sql)
  return { joinClauses, orderParts }
}

// Aggregate orderBy — emits a correlated subquery into ORDER BY.
// No JOINs needed; no row duplication risk.
//
// hasMany:    SELECT COUNT(*) FROM "posts" WHERE "posts"."userId" = t."id"
// manyToMany: SELECT COUNT(*) FROM "_tags_posts" WHERE "postId" = t."<pk>"
// _sum etc:   SELECT SUM("amount") FROM "orders" WHERE "orders"."userId" = t."id"

/**
 * @param {string} relName
 * @param {any} spec
 * @param {any} aggKeys
 * @param {string} modelName
 * @param {Record<string, any>} shapes
 * @param {string[]} orderParts
 * @param {(m: string) => string} modelToTable
 */
function _buildAggregateOrder(relName, spec, aggKeys, modelName, shapes, orderParts, modelToTable) {
  const tableRels = shapes[modelName].relations
  const rel       = tableRels[relName]

  if (!rel) {
    throw new Error(`orderBy: relation '${relName}' not found on '${modelName}'`)
  }
  if (rel.kind === 'belongsTo') {
    throw new Error(`orderBy: aggregate on '${relName}' is a belongsTo relation — use a regular field orderBy instead`)
  }

  // Convert rel.targetModel (PascalCase model name) to its SQL table name.
  const targetTable = modelToTable(rel.targetModel)

  for (const aggKey of aggKeys) {
    const dirOrSpec = spec[aggKey]

    if (aggKey === '_count') {
      const dir = (typeof dirOrSpec === 'string' ? dirOrSpec : 'asc').toUpperCase()
      if (dir !== 'ASC' && dir !== 'DESC') throw new Error(`orderBy _count direction must be 'asc' or 'desc', got: ${dirOrSpec}`)

      let subquery
      if (rel.kind === 'manyToMany') {
        subquery = `(SELECT COUNT(*) FROM "${rel.joinTable}" WHERE "${rel.selfKey}" = t."${rel.selfPk ?? 'id'}")`
      } else {
        // hasMany
        subquery = `(SELECT COUNT(*) FROM "${targetTable}" WHERE ${pairsOn(rel.foreignKeys, '', rel.referencedKeys, 't.')})`
      }
      orderParts.push(`${subquery} ${dir}`)

    } else {
      // _sum, _avg, _min, _max — value is { fieldName: 'asc'|'desc' }
      if (typeof dirOrSpec !== 'object' || dirOrSpec === null) {
        throw new Error(`orderBy ${aggKey} requires { fieldName: 'asc'|'desc' }, got: ${JSON.stringify(dirOrSpec)}`)
      }
      if (rel.kind === 'manyToMany') {
        throw new Error(`orderBy ${aggKey} is not supported on manyToMany relations — use a hasMany relation`)
      }
      const fn = /** @type {Record<string, string>} */ ({ _sum: 'SUM', _avg: 'AVG', _min: 'MIN', _max: 'MAX' })[aggKey]
      for (const [field, dir] of Object.entries(dirOrSpec)) {
        const d = dir.toUpperCase()
        if (d !== 'ASC' && d !== 'DESC') throw new Error(`orderBy ${aggKey} direction must be 'asc' or 'desc', got: ${dir}`)
        const subquery = `(SELECT ${fn}("${field}") FROM "${targetTable}" WHERE ${pairsOn(rel.foreignKeys, '', rel.referencedKeys, 't.')})`
        orderParts.push(`${subquery} ${d}`)
      }
    }
  }
}

/**
 * @param {string} relName
 * @param {any} spec
 * @param {string} currentModel
 * @param {string} currentAlias
 * @param {Record<string, any>} shapes
 * @param {string[]} joinClauses
 * @param {string[]} orderParts
 * @param {Set<string>} seenAliases
 * @param {string} joinAlias
 * @param {(m: string) => string} [modelToTable]
 */
function _walkRelationOrder(relName, spec, currentModel, currentAlias, shapes, joinClauses, orderParts, seenAliases, joinAlias, modelToTable = (m) => m) {
  const tableRels = shapes[currentModel].relations
  const rel       = tableRels[relName]

  if (!rel) {
    throw new Error(`orderBy: relation '${relName}' not found on '${currentModel}'`)
  }
  if (rel.kind !== 'belongsTo') {
    throw new Error(`orderBy: '${relName}' is a ${rel.kind} relation — only belongsTo (single-row) relations can be used in orderBy`)
  }

  // Emit the JOIN (deduplicated by alias) — SQL uses the table name, not the model name
  if (!seenAliases.has(joinAlias)) {
    seenAliases.add(joinAlias)
    const targetTable = modelToTable(rel.targetModel)
    const joinSql = `LEFT JOIN "${targetTable}" ${joinAlias} ON ${pairsOn(rel.foreignKeys, `${currentAlias}.`, rel.referencedKeys, `${joinAlias}.`)}`
    joinClauses.push(joinSql)
  }

  // Walk the spec — either { field: 'asc' } or { nestedRel: { field: 'asc' } }
  for (const [key, val] of Object.entries(spec)) {
    if (val !== null && typeof val === 'object') {
      // Another level of nesting — recurse. currentModel becomes rel.targetModel
      // (the PascalCase model name); modelToTable converts it for the next JOIN.
      _walkRelationOrder(key, val, rel.targetModel, joinAlias, shapes, joinClauses, orderParts, seenAliases, `${joinAlias}_${key}`, modelToTable)
    } else {
      // Leaf — { field: 'asc'|'desc' }
      const d = val.toUpperCase()
      if (d !== 'ASC' && d !== 'DESC')
        throw new Error(`orderBy direction must be 'asc' or 'desc', got: ${val}`)
      orderParts.push(`${joinAlias}.${quoteIdent(key)} ${d}`)
    }
  }
}

// ─── Select parsing ───────────────────────────────────────────────────────────
//
// Takes the user-supplied select object and resolves it into everything the
// query pipeline needs.
//
// Returns null if select is not provided (meaning "return everything").
//
// Returns:
//   {
//     sqlCols:          string       — SQL column list ('*' or '"id", "email"')
//     dbCols:           string[]|null — the column names in sqlCols; null for '*'
//     relationSelects:  object       — { relName: true | { select: {...} } }
//     requestedFields:  Set<string>  — all fields the user wants back
//     injectedFKs:      Set<string>  — FK cols added for joins but not requested
//     needsAllDbCols:   boolean      — true when a computed field that declares
//                                      no `needs` is selected (we fetch * so its
//                                      fn has whatever it reads)
//
// `fromSets` is the model's @from map keyed by field name — a Map, because the
// defs are read for more than membership: a @from(first/last) field needs the
// column its target points back at in the SELECT (see below).
//   }
//
// Rules:
//   - Relation fields in select are treated as includes (with optional nested select)
//   - A @computed field has no DB column. One that declares `needs` contributes
//     exactly those columns; one that does not widens the whole SELECT to *
//   - FK columns needed for include resolution are injected into the SQL SELECT
//     and then stripped from results unless the user also selected them

/**
 * @param {any} select  the caller's `select`
 * @param {string} modelName
 * @param {Record<string, any>} shapes   `ctx.shapes`; the relations, computed and @from fields and column map are this model's
 * @param {any} include
 * @param {any} computedFns
 * @param {Set<string> | null} [windowNames]  the call's `window` keys: requested, but no column to read
 */
export function parseSelectArg(select, modelName, shapes, include, computedFns, windowNames = null) {
  if (!select) return null

  const shape          = shapes[modelName]
  const tableRels      = shape.relations
  const tableComputed  = shape.computedFields
  const tableFrom      = shape.fromFields
  const columnMap      = shape.columnMap
  const tableFns       = computedFns?.[modelName] ?? null

  /** @type {Record<string, any>} */
  const dbFields        = {}    // user-requested DB column names
  /** @type {Record<string, any>} */
  const relationSelects = {}    // relation name → true | { select }
  const requestedFields = new Set()
  const requestedFrom   = new Set()  // @from fields explicitly selected
  const computedDeps    = []         // names a selected @computed field declared
  let   needsAllDbCols  = false

  for (const [key, val] of Object.entries(select)) {
    if (!val) continue  // skip false/null/undefined

    requestedFields.add(key)

    if (key in tableRels) {
      // Relation field — treat as include (possibly with nested select)
      relationSelects[key] = typeof val === 'object' && val !== true ? val : true

    } else if (tableComputed.has(key)) {
      // @computed field — no DB column of its own. Collected rather than
      // resolved here: a LATER key may be a computed field with no `needs`,
      // and that widens to * and makes every dep gathered so far moot.
      const needs = tableFns?.[key]?.needs
      if (needs) computedDeps.push(...needs)
      else       needsAllDbCols = true

    } else if ((key in tableFrom)) {
      // @from field — subquery is injected at buildSQL time, track for trimming.
      // A @derived over an @from is answered again after the read from what it
      // names, so those come along and are trimmed off like a @computed's.
      requestedFrom.add(key)
      if (tableFrom[key].needs) computedDeps.push(...tableFrom[key].needs)

    } else if (windowNames?.has(key)) {
      // Computed by the window, not stored: naming it as a column would bind
      // an unknown identifier, which SQLite reads as a string constant.

    } else {
      // Normal DB column — value can be true or an options object e.g. { resolve: false }
      dbFields[key] = val
    }
  }

  // Merge include into relationSelects (include wins if both specify same rel)
  if (include) {
    for (const [relName, relVal] of Object.entries(include)) {
      if (!relVal) continue
      if (!(relName in relationSelects)) {
        requestedFields.add(relName)
        relationSelects[relName] = relVal
      }
    }
  }

  // Inject the dependencies a selected @computed field declared. They are NOT
  // added to requestedFields, so trimToSelect strips them again afterwards —
  // asking for a computed field must not smuggle its inputs into the result.
  if (!needsAllDbCols) {
    for (const name of computedDeps) {
      if ((name in tableFrom)) requestedFrom.add(name)
      else if (!(name in dbFields)) dbFields[name] = true
    }
  }

  // Inject FK columns required for relation resolution
  // They need to be in the SQL SELECT even if the user didn't ask for them
  const injectedFKs = new Set()

  if (!needsAllDbCols) {
    for (const relName of Object.keys(relationSelects)) {
      const rel = tableRels[relName]
      if (!rel) continue

      // belongsTo joins on the FK columns on this table; hasMany on the columns
      // the child references here; m2m on this side's key.
      const cols = rel.kind === 'belongsTo' ? rel.foreignKeys
        : rel.kind === 'manyToMany' ? [rel.selfPk ?? 'id']
        : rel.referencedKeys
      for (const col of cols) {
        if (dbFields[col]) continue
        dbFields[col] = true
        if (!requestedFields.has(col)) injectedFKs.add(col)
      }
    }
  }

  // A @from(first/last) field is resolved by REPICKING the row under the
  // caller's row policy, an aggregate by recounting under it, and each correlates on the column the target
  // points back at (resolveFromRowRefs). Injected the same way an FK is — into
  // the SQL, out of the answer — because without it the resolver has nothing to
  // correlate on and falls back to the id the startup subquery chose, which is
  // the pick made before the policy was known.
  if (!needsAllDbCols) {
    for (const name of requestedFrom) {
      // Every column of the correlation — a composite key is only a correlation
      // when all of it is in the row.
      const def = tableFrom[name]
      for (const refCol of (def?.rowRef ?? def?.aggRef)?.refCols ?? []) {
        if (dbFields[refCol]) continue
        dbFields[refCol] = true
        if (!requestedFields.has(refCol)) injectedFKs.add(refCol)
      }
    }
  }

  // The column names behind `sqlCols`, for a caller whose FROM is aliased and
  // whose JOIN brings a second table with an `id` of its own.
  const dbCols = needsAllDbCols ? null : Object.keys(dbFields).map(c => columnMap[c] ?? c)

  const sqlCols = dbCols === null
    ? '*'
    : dbCols.length > 0
      ? dbCols.map(c => `"${c}"`).join(', ')
      : '"_no_cols_"'  // edge case: only computed/relation fields selected

  return { sqlCols, dbCols, relationSelects, requestedFields, injectedFKs, needsAllDbCols, requestedFrom }
}

// ─── Post-select trimming ─────────────────────────────────────────────────────
// After reads + computed + includes, strip anything the user didn't ask for.
// Called only when select was provided.

/** @param {Record<string, any>} row @param {Set<string>} requestedFields @param {Set<string>} injectedFKs */
export function trimToSelect(row, requestedFields, injectedFKs) {
  if (!row) return null
  /** @type {Record<string, any>} */
  const out = {}
  for (const [key, val] of Object.entries(row)) {
    // Keep if user requested it, skip if it was injected just for FK joins
    if (requestedFields.has(key) && !injectedFKs.has(key)) {
      out[key] = val
    }
  }
  return out
}

/** @param {Record<string, any>[]} rows @param {Set<string>} requestedFields @param {Set<string>} injectedFKs */
export function trimAllToSelect(rows, requestedFields, injectedFKs) {
  if (!requestedFields) return rows
  return rows.map(r => trimToSelect(r, requestedFields, injectedFKs))
}

// ─── JSON serialization ───────────────────────────────────────────────────────

/**
 * @template {Record<string, any> | null | undefined} T
 * @param {T} row
 * @param {any} jsonFields  the model's Json field names, as `client.js` keeps them
 * @returns {T}  the row handed in, parsed in place; the caller owns it
 */
export function deserializeRow(row, jsonFields) {
  if (!row || !jsonFields.size) return row
  const out = /** @type {Record<string, any>} */ (row)
  for (const field of jsonFields) {
    if (field in out && typeof out[field] === 'string') {
      try { out[field] = JSON.parse(out[field]) } catch {}
    }
  }
  return row
}

/** @param {Record<string, any> | null | undefined} data @param {any} jsonFields */
export function serializeRow(data, jsonFields) {
  if (!data || !jsonFields.size) return data
  const out = { ...data }
  for (const field of jsonFields) {
    // A string is a JSON string too: stored bare, '42' reads back as a number.
    if (field in out && out[field] !== null) {
      out[field] = JSON.stringify(out[field])
    }
  }
  return out
}

// ─── Cursor pagination ────────────────────────────────────────────────────────
//
// Encodes/decodes opaque cursor tokens (base64 JSON).
// Builds the WHERE clause for cursor-based pagination using tuple comparison
// so every page uses the index directly — O(log n) regardless of page number.
//
// For single-field orderBy { id: 'asc' }:
//   WHERE "id" > ?
//
// For multi-field orderBy [{ createdAt: 'desc' }, { id: 'asc' }]:
//   WHERE ("createdAt" < ?) OR ("createdAt" = ? AND "id" > ?)
//
// The direction of the comparison flips based on ASC/DESC.

// base64url, both ways, with no `Buffer` — which is the whole of why these two
// exist. Litestone runs in a browser by ruling (`FJS-D305`), and `Buffer` is
// node's: a cursor minted on a device threw `ReferenceError: Buffer is not
// defined`, taking EVERY paginated list with it and not only a distance-ordered
// one. `TextEncoder` and `btoa` are in both runtimes. `btoa` reads one byte per
// character, so the UTF-8 pass is not optional — a cursor paging by a name is
// caller data, and `Zürich` is not a latin1 string.
const B64URL = { '+': '-', '/': '_' }

/** @param {string} text */
function toBase64Url(text) {
  const bytes = new TextEncoder().encode(text)
  let binary = ''
  // Built one character at a time: a spread here is one argument per byte, and
  // that is a stack overflow on a long cursor rather than a slow one.
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/[+/]/g, (c) => B64URL[/** @type {keyof typeof B64URL} */ (c)]).replace(/=+$/, '')
}

/** @param {string} token */
function fromBase64Url(token) {
  if (typeof token !== 'string') throw new TypeError('cursor is not a string')
  const padded = token.replace(/-/g, '+').replace(/_/g, '/')
  const binary = atob(padded.padEnd(Math.ceil(padded.length / 4) * 4, '='))
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0))
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
}

/** @param {Record<string, unknown>} values */
export function encodeCursor(values) {
  return toBase64Url(JSON.stringify(values))
}

/**
 * Read a cursor back, and GRADE it against the ordering it is being used with.
 *
 * A cursor arrives from a caller — `?$after=…` — so it is caller-supplied text
 * whatever it looks like, and every shape that is not one this list minted used
 * to be accepted: measured, a token holding the wrong keys, an empty object, an
 * array, a bare number or an object value all answered **0 rows with a 200**,
 * and one holding `null` answered the WHOLE TABLE by silently paging from the
 * start again. Only a token that failed to parse said anything, and it said it
 * as a bare `Error`, which reaches a caller as a 500.
 *
 * `fields` is what `cursorFields` computed for THIS query, which is the same
 * function `cursorFor` minted the token with — so the key set is derived rather
 * than restated, and the case that actually happens is caught for free: a
 * client holds an `endCursor`, the person changes the sort, and the next page
 * is graded against an ordering that did not mint it. Without the check that is
 * an empty list, which is indistinguishable from the end of the data.
 *
 * A `ValidationError` rather than a bare one, for `buildWhere`'s reason above:
 * a token the caller sent is a caller error, and junction maps the name to a
 * 400. A 500 would say the server broke.
 *
 * There is deliberately **no signature**. The columns compared are `fields`,
 * which comes from the server's own `orderBy` and never from the token — only
 * the VALUES are read out of it, and each is bound as a parameter against a
 * column the caller is already able to filter on. A forged cursor can therefore
 * say nothing that `?col[gt]=…` does not, and signing would buy a key to rotate
 * in exchange for nothing.
 */
/** @param {string} token @param {CursorField[] | null} [fields] */
export function decodeCursor(token, fields = null) {
  const refuse = (/** @type {string} */ message) => {
    throw new ValidationError([{ path: ['$after'], message }])
  }

  /** @type {any} */
  let value
  try {
    value = JSON.parse(fromBase64Url(token))
  } catch {
    refuse('is not a cursor this list minted — hand back an `endCursor` verbatim, unmodified')
  }

  // `null` is the one that answered the whole table: it decodes, it is falsy,
  // and the cursor clause was then simply omitted.
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    refuse(`decoded to ${value === null ? 'null' : Array.isArray(value) ? 'an array' : typeof value}, ` +
           'and a cursor is an object of sort-key values')

  // Ungraded, this is the old behavior: a token from another ordering reads
  // every value as `undefined`, binds NULL, and answers an empty page.
  if (fields) {
    const want = fields.map(f => f.col)
    const have = Object.keys(value)
    const missing = want.filter(c => !(c in value))
    const extra   = have.filter(c => !want.includes(c))
    if (missing.length || extra.length) refuse(
      `was minted for a different ordering — this list is ordered by ${want.join(', ')}` +
      (missing.length ? `, and the cursor names ${missing.join(', ')} nowhere` : '') +
      (extra.length   ? `, and carries ${extra.join(', ')} which it does not sort by` : '') +
      '. Reload the first page.')
  }

  // A distance key is the one sort value that is not in a column, so it
  // carries its own CENTRE — the next page has to recompute the same order,
  // and a caller who moved the map between pages is resuming into an ordering
  // that never existed. Refused by name rather than answering a page from a
  // different sort (`FJS-D324`).
  const nearFields = new Map((fields ?? []).filter(f => f.near).map(f => [f.col, f.near]))
  for (const [col, center] of nearFields) {
    const v = value[col]
    const pair = (/** @type {any} */ a) => Array.isArray(a) && a.length === 2 && a.every(n => typeof n === 'number')
    const bad = v !== null && (typeof v !== 'object' || Array.isArray(v) || !pair(v.at) || !pair(v.p))
    if (bad) refuse(`holds no position for "${col}", which this list orders by distance`)
    if (v !== null && (v.at[0] !== center.lat || v.at[1] !== center.lng)) refuse(
      `was minted around ${v.at[0]}, ${v.at[1]} and this page is ordered around ` +
      `${center.lat}, ${center.lng} — a distance order resumes only from its own center. ` +
      'Reload the first page.')
  }

  // A value is bound as a parameter, so a structure is a bind SQLite refuses —
  // a 500 for a token somebody edited.
  for (const [col, v] of Object.entries(value))
    if (!nearFields.has(col) && v !== null && (typeof v === 'object' || typeof v === 'function')) refuse(
      `holds a ${Array.isArray(v) ? 'list' : 'structure'} for "${col}", and a sort key is a single value`)

  return value
}

// Parse orderBy into a consistent array of { col, dir } objects.
// Relation orderBy items ({ rel: { field: 'asc' } }) are skipped — they are
// not DB columns and cannot be used as cursor fields.
/** @param {any} orderBy */
export function normalizeOrderBy(orderBy) {
  if (!orderBy) return [{ col: 'id', dir: 'ASC' }]
  const items = Array.isArray(orderBy) ? orderBy : [orderBy]
  // A cursor is the ORDER BY read back off the last row and compared against —
  // it needs a COLUMN it can extract a value from, and an expression has none.
  // Emitted as `"$raw" ASC` it would sort by a string constant and page by a
  // value that is not there, which is a wrong answer rather than a missing one.
  for (const item of items)
    if (item && '$raw' in item)
      throw new Error(
        `orderBy $raw cannot be used with a cursor — a cursor encodes the value of every sort key ` +
        `off the last row, and an expression is not a column it can read back. Use limit/offset for a ` +
        `computed sort, or sort by a stored column`)
  return items.flatMap(item =>
    Object.entries(item)
      .filter(([, dir]) => {
        if (dir === null) return false
        // A distance ordering is a sort key even though its value is not in a
        // column — the cursor computes it. Without this it was filtered out
        // here and the page resumed from the TIEBREAK alone: measured on seven
        // rows, `ORDER BY <distance> LIMIT 2` paged `WHERE id > 2`, so each
        // page was an id-window re-sorted and the nearest row arrived on page
        // two, with a 200 (`FJS-D324`).
        if (typeof dir === 'object' && dir.near != null) return true
        if (typeof dir === 'object') return dir.dir != null  // object form with dir key
        return true
      })
      .map(([col, dir]) => {
        // A row with no location is at no distance, so it sorts after every row
        // that has one whichever way the ordering runs — and `nulls` is what
        // both the ORDER BY and the cursor's comparison read. Asked FIRST: a
        // near order states no direction of its own, so reading `dir.dir` up
        // here throws on the ordinary spelling.
        if (dir !== null && typeof dir === 'object' && dir.near != null) {
          const center = centerOf(dir.near)
          if (!center) throw new Error(`orderBy ${col}.near needs a numeric lat and lng`)
          return { col, dir: String(dir.dir ?? 'asc').toUpperCase(), nulls: 'LAST', near: center }
        }
        const d = (typeof dir === 'object' ? dir.dir : dir).toUpperCase()
        return { col, dir: d, nulls: nullsPosition(dir, d) }
      })
  )
}

/**
 * Where NULLs sit in this field's order — `'FIRST'` or `'LAST'`.
 *
 * Carried rather than assumed, because `orderBy` can state it
 * (`{ col: { dir: 'asc', nulls: 'last' } }`) and `buildOrderBy` emits it. The
 * default is SQLite's own, measured: a plain `ASC` puts NULLs first and a plain
 * `DESC` puts them last. A cursor that guessed the other way would resume from
 * the wrong side of the nulls and lose every row on one side of them.
 */
/** @param {string | { dir?: string, nulls?: string }} dir @param {any} resolved */
export function nullsPosition(dir, resolved) {
  if (dir !== null && typeof dir === 'object' && dir.nulls) {
    const n = dir.nulls.toUpperCase()
    if (n !== 'FIRST' && n !== 'LAST')
      throw new Error(`orderBy nulls must be 'first' or 'last', got: ${dir.nulls}`)
    return n
  }
  return resolved === 'DESC' ? 'LAST' : 'FIRST'
}

// Build the cursor WHERE clause for multi-field tuple comparison.
// Returns { sql, params } to be ANDed with any existing where clause.
//
// For fields [{ col: 'createdAt', dir: 'DESC' }, { col: 'id', dir: 'ASC' }]
// and cursor values { createdAt: '2024-01-10', id: 50 } this generates:
//
//   ("createdAt" < ?) OR ("createdAt" = ? AND "id" > ?)
//
// which correctly continues from that position in either direction.

/**
 * @param {CursorField[]} fields
 * @param {Record<string, any>} cursorValues
 * @param {any[]} params
 * @param {Record<string, string> | null} [columnMap]
 */
export function buildCursorWhere(fields, cursorValues, params, columnMap = null) {
  if (!cursorValues || !fields.length) return ''

  // ── NULL is not comparable, and that is the whole of this function ─────────
  //
  // `"col" > NULL` is NULL, which matches nothing — so resuming from a row
  // whose sort value is null used to serve the rows before it and then stop:
  // measured on six rows with three nulls, page 1 answered three rows and
  // `hasMore: true`, page 2 answered NOTHING, both with a 200 (`FJS-780`).
  // Half the table never served, and nothing anywhere said so.
  //
  // So each field contributes two predicates rather than one comparison, and
  // both of them have to know where NULLs sit in THIS field's order — which is
  // `nulls`, carried from the caller's own `orderBy` and defaulted to SQLite's
  // behavior rather than guessed (see `nullsPosition`).
  //
  //   EQUAL  — the row is tied with the cursor on this field. NULL is tied
  //            with NULL here, which `= ?` never says.
  //   AFTER  — the row comes strictly after the cursor on this field. Which
  //            way that runs depends on the direction AND on whether the nulls
  //            are still ahead:
  //              cursor value is null  → everything non-null is after it, but
  //                                      only if the nulls come FIRST;
  //                                      if they come LAST, nothing does.
  //              cursor value is not   → the ordinary comparison, plus the
  //                                      nulls where they come LAST.
  //
  // The chain over them is unchanged and is the standard one:
  //   ( A₁ ) OR ( E₁ AND A₂ ) OR ( E₁ AND E₂ AND A₃ ) …
  //
  // One loop for one field and for many. The single-field fast path that used
  // to sit here was the same comparison written twice, and only the multi-field
  // copy would have been fixed.

  const quote = (/** @type {string} */ col) => `"${columnMap?.[col] ?? col}"`

  // The sort EXPRESSION for a field. A column is its own name; a distance key
  // is the same haversine the ORDER BY measures with, re-emitted here so the
  // comparison and the ordering cannot disagree. It pushes three binds of its
  // own, so it is built in the position its `?`s appear in the text — this
  // function's params are positional and that ordering is the correctness.
  const expr = (/** @type {CursorField} */ f) => f.near
    ? haversineSql(quote(/** @type {string} */ (f.latCol)), quote(/** @type {string} */ (f.lngCol)), f.near, params)
    : quote(f.col)

  // The cursor's own position, as the SAME expression over the point it is
  // carrying — so `=` on the row that minted it is exactly true.
  const cursorExpr = (/** @type {CursorField} */ f) => {
    const [lat, lng] = cursorValues[f.col].p
    return haversineSql({ sql: '?', param: lat }, { sql: '?', param: lng }, f.near, params)
  }

  // *This row has no value on this field.* For a distance that is the POINT
  // being absent, asked of the generated column so the test costs no binds —
  // the expression would be NULL for the same rows and three params dearer.
  const isNull = (/** @type {CursorField} */ f) => `${quote(f.near ? /** @type {string} */ (f.latCol) : f.col)} IS NULL`

  // Where the NULLs sit for this field. Stated by `cursorFields`; defaulted
  // here to SQLite's own so a hand-built field list cannot silently get DESC's
  // answer wrong — the direction decides it, not the absence of a key.
  const nullsOf = (/** @type {CursorField} */ { dir, nulls }) => nulls ?? (dir === 'DESC' ? 'LAST' : 'FIRST')

  /** The row is tied with the cursor on this field. */
  const equal = (/** @type {CursorField} */ f) => {
    const v = cursorValues[f.col]
    if (f.nullable && (v === null || v === undefined)) return isNull(f)
    if (f.near) return `${expr(f)} = ${cursorExpr(f)}`
    const e = expr(f)
    params.push(v)
    return `${e} = ?`
  }

  /**
   * The row comes strictly after the cursor on this field — `null` where
   * nothing can.
   *
   * A column that cannot hold NULL takes the plain comparison and nothing else:
   * the NULL-aware form costs an `OR`, and an `OR` is what stops SQLite using
   * the index a keyset scan exists for. So the cost lands only on the columns
   * that actually have the problem.
   */
  const after = (/** @type {CursorField} */ f) => {
    const { col, dir } = f
    const v = cursorValues[col]
    const op = dir === 'ASC' ? '>' : '<'
    const compare = () => {
      if (f.near) return `${expr(f)} ${op} ${cursorExpr(f)}`
      const e = expr(f)
      params.push(v)
      return `${e} ${op} ?`
    }

    if (!f.nullable) return compare()

    const nulls = nullsOf(f)
    // Sitting ON a null: everything non-null follows it, but only where the
    // nulls come first. Where they come last, nothing on this field does.
    if (v === null || v === undefined)
      return nulls === 'LAST' ? null : `${quote(f.near ? /** @type {string} */ (f.latCol) : col)} IS NOT NULL`

    const cmp = compare()
    // The nulls sort after every value, so they are still to come.
    return nulls === 'LAST' ? `(${cmp} OR ${isNull(f)})` : cmp
  }

  const clauses = []
  for (let i = 0; i < fields.length; i++) {
    // Built in SQL order so the params land in the order the text binds them —
    // positional binds, so this ordering is the correctness. `mark` is where
    // this disjunct's params start, because a disjunct that turns out to be
    // empty has to take its own binds back with it.
    const mark  = params.length
    const parts = fields.slice(0, i).map(equal)
    const tail  = after(fields[i])
    // Nothing can come after the cursor on this field, so this disjunct is
    // empty. Dropped whole: the equality prefix on its own matches the cursor's
    // OWN row and everything tied with it, which is a page that repeats.
    if (tail === null) { params.length = mark; continue }
    parts.push(tail)
    clauses.push(`(${parts.join(' AND ')})`)
  }

  // Never `''`: an empty string reaches the caller as *no cursor clause*, which
  // is the whole table from the start — the shape a `null` cursor used to take.
  // `0` is *the scan is finished*, which is what an exhausted position means.
  return clauses.length ? clauses.join(' OR ') : '0'
}

// Extract cursor values from a row given the orderBy fields
/**
 * The cursor fields → the `ORDER BY` the keyset scan walks.
 *
 * Here rather than inline in `findManyCursor` because it is the same list
 * `buildCursorWhere` compares against, and the two disagreeing is the failure
 * that loses rows: emitted as `"site" ASC`, a distance key sorted the JSON
 * DOCUMENT as text while the cursor compared a distance, so every page was a
 * different arrangement of the same rows with a 200.
 *
 * Binds land in the caller's `params`, so this is called at the point the
 * `ORDER BY` is appended — after the WHERE's own binds and before the limit.
 */
/** @param {CursorField[]} fields @param {any[]} params */
export function cursorOrderSql(fields, params) {
  return fields.map((f) => {
    const implicit = f.dir === 'DESC' ? 'LAST' : 'FIRST'
    const nulls    = f.nulls && f.nulls !== implicit ? ` NULLS ${f.nulls}` : ''
    const col = f.near
      ? haversineSql(`"${f.latCol}"`, `"${f.lngCol}"`, f.near, params)
      : `"${f.col}"`
    return `${col} ${f.dir}${nulls}`
  }).join(', ')
}

/**
 * The row's position in this ordering, as the next page will compare against it.
 *
 * Every ordinary sort key is a column and is read straight off the row. A
 * distance is not — and what is carried is the POINT rather than the distance,
 * which is what makes the comparison exact: the next page measures the cursor's
 * point with the same expression it measures every row with, where a number
 * computed on this side would differ from SQLite's in the last bits and serve
 * a row twice or lose it.
 *
 * The CENTRE rides along, because a distance order only means anything relative
 * to one and a caller who moved the map between pages is resuming into an
 * ordering that never existed (`FJS-D324`).
 */
/** @param {Record<string, any>} row @param {CursorField[]} fields */
export function extractCursorValues(row, fields) {
  /** @type {Record<string, any>} */
  const values = {}
  for (const f of fields) {
    if (!f.near) { values[f.col] = row[f.col]; continue }
    const p = row[f.col]
    values[f.col] = isPoint(p)
      ? { at: [f.near.lat, f.near.lng], p: [Number(p.lat ?? p.latitude), Number(p.lng ?? p.longitude ?? p.lon)] }
      : null
  }
  return values
}


// ─── Boolean coercion ─────────────────────────────────────────────────────────
// SQLite stores Boolean as INTEGER (0/1). Litestone auto-coerces on read/write
// so JS developers get real true/false, not 0/1.

// Deserialize: 0/1 → false/true on Boolean fields
/**
 * @template {Record<string, any> | null | undefined} T
 * @param {T} row
 * @param {any} boolFields  the model's Boolean field names, as `client.js` keeps them
 * @returns {T}  the row handed in, coerced in place; the caller owns it
 */
export function coerceBooleans(row, boolFields) {
  if (!row || !boolFields.size) return row
  const out = /** @type {Record<string, any>} */ (row)
  for (const field of boolFields) {
    if (field in out && out[field] !== null) {
      out[field] = out[field] === 1 || out[field] === true
    }
  }
  return row
}

// A Boolean value as the 1/0 it is stored as, or undefined when it is not one.
// Text takes `parseCell`'s spellings, the ones `loadRows` and a where filter
// take; truthiness stored the text 'false' as 1 (FJS-2031).
/** @param {unknown} v @returns {1 | 0 | undefined} */
export function booleanBind(v) {
  if (v === true  || v === 1) return 1
  if (v === false || v === 0) return 0
  if (typeof v !== 'string' || v.trim() === '') return undefined
  const cell = parseCell(v, 'boolean')
  return 'value' in cell ? (cell.value ? 1 : 0) : undefined
}

// Serialize: true/false → 1/0 on Boolean fields
/** @param {Record<string, any> | null | undefined} data @param {any} boolFields */
export function serializeBooleans(data, boolFields) {
  if (!data || !boolFields.size) return data
  const out = { ...data }
  const errors = []
  for (const field of boolFields) {
    if (field in out && out[field] !== null && out[field] !== undefined) {
      const bound = booleanBind(out[field])
      if (bound === undefined) errors.push({ path: [field], message: "must be a boolean — true, false, or the text 'true', 'false', '1' or '0'" })
      else out[field] = bound
    }
  }
  if (errors.length) throw new ValidationError(errors)
  return out
}

// ─── Window functions ─────────────────────────────────────────────────────────
//
// Builds window function SQL expressions from a user-supplied window spec:
//
//   window: {
//     rank:       { rank: true, partitionBy: 'accountId', orderBy: { score: 'desc' } },
//     runningSum: { sum: 'amount', orderBy: { createdAt: 'asc' } },
//     prevValue:  { lag: 'amount', offset: 1, orderBy: { createdAt: 'asc' } },
//     movingAvg:  { avg: 'price', orderBy: { date: 'asc' }, rows: [-2, 0] },
//   }
//
// Returns: array of SQL strings to add to SELECT, e.g.:
//   [ 'RANK() OVER (PARTITION BY "accountId" ORDER BY "score" DESC) AS "rank"', ... ]
//
// Supported functions:
//   rowNumber, rank, denseRank                    — positional
//   lag(field, offset?), lead(field, offset?)      — adjacent row value
//   firstValue(field), lastValue(field)            — partition boundary value
//   sum, avg, count, min, max                      — running/rolling aggregates
//
// All support: partitionBy (field | field[]), orderBy ({ field: dir }), rows ([start, end])
// rows: [-2, 0] → ROWS BETWEEN 2 PRECEDING AND CURRENT ROW
//        [null, null] → ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING
//
// A window names columns in the SELECT the way an aggregate does and never
// builds a row, so `read()` strips nothing from what it answers and SQLite reads
// an unknown double-quoted name as a string constant (FJS-2296). The client
// holds every name `windowColumnNames` lists to the aggregate key check before
// this runs; here every name is quoted and every number and keyword is refused
// unless it is one, because each is spliced into the pattern.

const WINDOW_VALUE_FNS = ['lag', 'lead', 'firstValue', 'lastValue', 'nthValue', 'sum', 'avg', 'min', 'max', 'count']

/**
 * The column names a window spec carries: `values` are read out of the column,
 * `names` only partition or order by it.
 * @param {any} windowSpec
 */
export function windowColumnNames(windowSpec) {
  /** @type {unknown[]} */ const values = []
  /** @type {unknown[]} */ const names  = []
  for (const spec of Object.values(windowSpec ?? {})) {
    if (!spec || typeof spec !== 'object') continue
    for (const fn of WINDOW_VALUE_FNS) {
      if (spec[fn] == null) continue
      if (fn === 'count' && (spec.count === '*' || spec.count === true)) continue
      values.push(spec[fn])
    }
    if (spec.partitionBy) names.push(...[spec.partitionBy].flat())
    if (spec.orderBy) for (const item of [spec.orderBy].flat())
      if (item && typeof item === 'object') names.push(...Object.keys(item))
  }
  return { values, names }
}

/** @param {string} alias @param {string} key @param {string} message */
function _windowRefusal(alias, key, message) {
  return new ValidationError([{ path: ['window', alias, key], message: `Window ${alias} ${key} ${message}` }])
}

/**
 * @param {string} alias @param {string} key @param {unknown} name
 * @param {Record<string, string> | null} columnMap
 */
function _windowCol(alias, key, name, columnMap) {
  if (typeof name !== 'string' || !name)
    throw _windowRefusal(alias, key, `must name a field, got ${JSON.stringify(name)}`)
  return quoteIdent(columnMap?.[name] ?? name)
}

/** @param {string} alias @param {string} key @param {unknown} val @param {number} min */
function _windowInt(alias, key, val, min) {
  if (!Number.isInteger(val) || /** @type {number} */ (val) < min)
    throw _windowRefusal(alias, key, `must be an integer of at least ${min}, got ${JSON.stringify(val)}`)
  return String(val)
}

/**
 * @param {any} windowSpec
 * @param {any[] | null} [filterParams]
 * @param {Record<string, string> | null} [columnMap]  field name → stored column, for `@map`
 */
export function buildWindowCols(windowSpec, filterParams = null, columnMap = null) {
  if (!windowSpec || !Object.keys(windowSpec).length) return []

  const cols = []

  for (const [alias, spec] of Object.entries(windowSpec)) {
    if (!spec || typeof spec !== 'object')
      throw _windowRefusal(alias, 'spec', 'must be an object naming one window function')
    const expr = _buildWindowExpr(alias, spec, columnMap)
    const over = _buildOverClause(alias, spec, columnMap)

    // FILTER (WHERE ...) — optional, only valid on aggregate window functions.
    // Only a sql`` tag result is text for the pattern; a string is refused for
    // the reason a named aggregate's filter refuses it.
    let filterClause = ''
    if (spec.filter) {
      if (!isRawClause(spec.filter))
        throw new ValidationError([{
          path:    [alias, 'filter'],
          message: `Window ${alias} filter must be a sql\`\` tag result — ` +
                   `a plain string cannot be bound and is how an injected fragment arrives`,
        }])
      filterClause = ` FILTER (WHERE ${spec.filter.sql})`
      if (filterParams) filterParams.push(...spec.filter.params)
    }

    cols.push(`${expr}${filterClause} OVER ${over} AS ${quoteIdent(alias)}`)
  }

  return cols
}

/**
 * @param {string} alias @param {any} spec
 * @param {Record<string, string> | null} columnMap
 */
function _buildWindowExpr(alias, spec, columnMap) {
  const col = (/** @type {string} */ key) => _windowCol(alias, key, spec[key], columnMap)

  // Positional functions
  if (spec.rowNumber)   return 'ROW_NUMBER()'
  if (spec.rank)        return 'RANK()'
  if (spec.denseRank)   return 'DENSE_RANK()'
  if (spec.cumeDist)    return 'CUME_DIST()'
  if (spec.percentRank) return 'PERCENT_RANK()'

  // Offset functions
  for (const [key, fn] of [['lag', 'LAG'], ['lead', 'LEAD']]) {
    if (spec[key] == null) continue
    const offset = _windowInt(alias, 'offset', spec.offset ?? 1, 0)
    const def    = spec.default != null ? `, ${_sqlLit(alias, spec.default)}` : ''
    return `${fn}(${col(key)}, ${offset}${def})`
  }
  if (spec.firstValue != null) return `FIRST_VALUE(${col('firstValue')})`
  if (spec.lastValue  != null) return `LAST_VALUE(${col('lastValue')})`
  if (spec.nthValue   != null) return `NTH_VALUE(${col('nthValue')}, ${_windowInt(alias, 'n', spec.n ?? 1, 1)})`
  if (spec.ntile      != null) return `NTILE(${_windowInt(alias, 'ntile', spec.ntile, 1)})`

  // Aggregate window functions
  if (spec.sum   != null) return `SUM(${col('sum')})`
  if (spec.avg   != null) return `AVG(${col('avg')})`
  if (spec.min   != null) return `MIN(${col('min')})`
  if (spec.max   != null) return `MAX(${col('max')})`
  if (spec.count != null) {
    return spec.count === '*' || spec.count === true ? 'COUNT(*)' : `COUNT(${col('count')})`
  }

  throw new Error(`window "${alias}": unrecognized window function spec. Use rowNumber, rank, denseRank, lag, lead, sum, avg, min, max, count, firstValue, lastValue.`)
}

const WINDOW_DIRS  = new Set(['ASC', 'DESC'])
const WINDOW_NULLS = new Set(['FIRST', 'LAST'])

/** @param {string} alias @param {string} key @param {unknown} val @param {Set<string>} allowed */
function _windowKeyword(alias, key, val, allowed) {
  const word = typeof val === 'string' ? val.toUpperCase() : null
  if (!word || !allowed.has(word))
    throw _windowRefusal(alias, key, `must be one of ${[...allowed].map(w => w.toLowerCase()).join(', ')}, got ${JSON.stringify(val)}`)
  return word
}

/**
 * @param {string} alias @param {any} spec
 * @param {Record<string, string> | null} columnMap
 */
function _buildOverClause(alias, spec, columnMap) {
  const parts = []

  // PARTITION BY
  if (spec.partitionBy) {
    const cols = [spec.partitionBy].flat()
    parts.push(`PARTITION BY ${cols.map(c => _windowCol(alias, 'partitionBy', c, columnMap)).join(', ')}`)
  }

  // ORDER BY
  if (spec.orderBy) {
    const items = [spec.orderBy].flat()
    const exprs = items.flatMap((/** @type {any} */ item) => {
      if (!item || typeof item !== 'object')
        throw _windowRefusal(alias, 'orderBy', 'must be { field: direction } or a list of them')
      return Object.entries(item).map(([field, dir]) => {
        const c = _windowCol(alias, 'orderBy', field, columnMap)
        if (dir !== null && typeof dir === 'object') {
          const d = _windowKeyword(alias, 'orderBy', dir.dir ?? 'asc', WINDOW_DIRS)
          const n = dir.nulls ? ` NULLS ${_windowKeyword(alias, 'nulls', dir.nulls, WINDOW_NULLS)}` : ''
          return `${c} ${d}${n}`
        }
        return `${c} ${_windowKeyword(alias, 'orderBy', dir, WINDOW_DIRS)}`
      })
    })
    parts.push(`ORDER BY ${exprs.join(', ')}`)
  }

  // ROWS / RANGE frame
  for (const [key, kw] of [['rows', 'ROWS'], ['range', 'RANGE']]) {
    if (!spec[key]) continue
    if (!Array.isArray(spec[key]) || spec[key].length !== 2)
      throw _windowRefusal(alias, key, 'must be [start, end]')
    const [start, end] = spec[key]
    parts.push(`${kw} BETWEEN ${_frameBound(alias, key, start, 'PRECEDING')} AND ${_frameBound(alias, key, end, 'FOLLOWING')}`)
    break
  }

  return `(${parts.join(' ')})`
}

/** @param {string} alias @param {string} key @param {any} val @param {string} defaultDir */
function _frameBound(alias, key, val, defaultDir) {
  if (val === null || val === undefined) return `UNBOUNDED ${defaultDir}`
  if (!Number.isInteger(val))
    throw _windowRefusal(alias, key, `bounds must be integers or null, got ${JSON.stringify(val)}`)
  if (val === 0)  return 'CURRENT ROW'
  if (val < 0)    return `${Math.abs(val)} PRECEDING`
  return `${val} FOLLOWING`
}

/** @param {string} alias @param {unknown} val */
function _sqlLit(alias, val) {
  if (val === null) return 'NULL'
  if (typeof val === 'string') return `'${val.replace(/'/g, "''")}'`
  if (typeof val === 'boolean') return val ? '1' : '0'
  if (typeof val === 'number' && Number.isFinite(val)) return String(val)
  if (typeof val === 'bigint') return String(val)
  throw _windowRefusal(alias, 'default', `must be a string, a finite number, a boolean or null, got ${JSON.stringify(val)}`)
}

// ─── which keys a caller may name ─────────────────────────────────────────────
//
// Two questions with different answers, which is why they stay two functions:
// a `@from` field filters AND sorts, a `@computed` field does neither, and an
// `@@fts` `$search` filters and cannot be ordered by.
//
// They live here rather than in client.js because `generateJsonSchema` answers
// the same question to the BROWSER and may not import the query client — that
// reaches `core/engine.js`, whose `#sql-engine` resolves to `bun:sqlite` under
// every condition but `browser`, and sierra's build runs in plain Node. One
// owner, two readers (Invariant 4).

// Which keys of a model may appear in a where, split by WHY not — the sibling of
// sortableKeysFor, and the same reason for existing: a caller that refuses has to
// say which kind of wrong it is.
//
// A relation IS filterable (`posts: { some: … }`), so relations stay in.
/** @param {ModelDef} model */
export function filterableKeysFor(model) {
  const filterable   = new Set()
  const computed     = new Set()
  const encrypted    = new Set()
  // Every field whose column holds encoded bytes, matchable or not. A `where`
  // rewrites a matchable one before comparing; policy.js has no such step, so
  // inside a policy predicate EVERY kind compares plaintext against stored bytes.
  const encryptedAny = new Set()
  const transient    = new Set()
  const opaque       = new Set()
  const policy       = fieldPolicyOf(model)
  for (const f of model.fields) {
    if (policy[f.name]?.opaque) opaque.add(f.name)
    if (policy[f.name]?.encrypted || policy[f.name]?.hashed) encryptedAny.add(f.name)
    if (f.attributes?.some(a => a.kind === 'computed')) { computed.add(f.name); continue }
    // @transient has no column at all, so this is the same hazard as @computed
    // — an identifier SQLite cannot bind is read as a string literal.
    if (f.attributes?.some(a => a.kind === 'transient')) { transient.add(f.name); continue }
    // Plain @encrypted stores AES-GCM ciphertext under a RANDOM IV, so a plaintext
    // comparison cannot match any row — see rewriteEncryptedWhere, which already
    // proves this and compiles a contradiction. `deterministic: true` derives the IV
    // from the value and @hashed digests it; both are stable, so both ARE comparable.
    if (f.attributes?.some(a => a.kind === 'hashed')) { filterable.add(f.name); continue }
    const enc = f.attributes?.find(a => a.kind === 'encrypted' || a.kind === 'secret')
    if (enc && !enc.deterministic) { encrypted.add(f.name); continue }
    filterable.add(f.name)
  }
  return { filterable, computed, encrypted, encryptedAny, transient, opaque }
}

// Which keys of a model may appear in an orderBy, split three ways so the
// caller can say WHY a key was refused. One definition, asked by both the ORM
// wrapper and $checkOrderBy.
// A column whose stored TEXT is a storage detail rather than the value. SQLite
// orders by that text, so the answer is always plausible and never the one
// asked for — `[10]` sorts before `[9]`, a Json document sorts by whichever key
// serialized first, and ciphertext reshuffles on every re-encryption. One
// bucket, because the question is not what sorting *within* the value would mean
// but whether the column may be a sort key at all, and the answer is no.
/** @type {Record<string, string>} */
export const OPAQUE_SORT = {
  array:     `an array column, stored as a JSON document — sorting it orders rows by that text, so '[10]' sorts before '[9]' and a re-serialized row moves`,
  json:      `a Json column, stored as a document — sorting it orders rows by the serialized text, so the order is by whichever key serialized first`,
  file:      `a File column, stored as a reference document — sorting it orders rows by that JSON text, not by anything about the file`,
  encrypted: `@encrypted — sorting it orders rows by ciphertext, which is meaningless, and stable only where the IV is derived from the value`,
  hashed:    `@hashed — sorting it orders rows by the digest, which is stable and equally meaningless`,
  opaque:    `@opaque — the server holds bytes a client sealed, so sorting it orders rows by ciphertext and tells the server nothing about the values`,
}

/** @param {FieldDef} f */
export function opaqueSortKind(f) {
  if (f.attributes?.some(a => a.kind === 'hashed')) return 'hashed'
  if (f.attributes?.some(a => a.kind === 'opaque')) return 'opaque'
  if (f.attributes?.some(a => a.kind === 'encrypted' || a.kind === 'secret')) return 'encrypted'
  if (f.type?.array)            return 'array'
  if (f.type?.name === 'Json')  return 'json'
  if (f.type?.name === 'File')  return 'file'
  return null
}

// Which keys of a model may be named by an aggregate. Deliberately NOT
// sortableKeysFor: a @from field sorts fine (it is in the SELECT) and cannot be
// aggregated, and an opaque column is a real column, so it is kept and marked
// rather than dropped.
/** @param {ModelDef} model */
export function aggregatableKeysFor(model) {
  const columns   = new Set()
  const computed  = new Set()
  const transient = new Set()
  const from      = new Set()
  const fromDerived = new Set()
  const relations = new Set()
  const opaque    = new Map()
  for (const f of model.fields) {
    if (f.type?.kind === 'relation' || f.type?.kind === 'implicitM2M')   { relations.add(f.name); continue }
    if (f.attributes?.some(a => a.kind === 'computed'))                  { computed.add(f.name);  continue }
    if (f.attributes?.some(a => a.kind === 'transient'))                 { transient.add(f.name); continue }
    if (f.attributes?.some(a => a.kind === 'from'))                      { from.add(f.name);      continue }
    if (derivedOverFrom(model, f))                                       { fromDerived.add(f.name); continue }
    if (f.attributes?.some(a => a.kind === 'edge' || a.kind === 'scoped')) continue
    const why = opaqueSortKind(f)
    if (why) opaque.set(f.name, why)
    columns.add(f.name)
  }
  return { columns, computed, transient, from, fromDerived, relations, opaque }
}

// A @derived whose expression names an @from carries that @from's subquery, and
// with it the subquery's limits.
/** @param {ModelDef} model @param {FieldDef} field */
function derivedOverFrom(model, field) {
  const expr = field.attributes?.find(a => a.kind === 'derived')?.expr
  let hit = false
  ;(/** @param {any} n */ function walk(n) {
    if (!n || typeof n !== 'object' || hit) return
    if (n.type === 'field' && model.fields.find(x => x.name === n.name)?.attributes?.some(a => a.kind === 'from')) hit = true
    for (const k of ['left', 'right', 'expr', 'cond', 'then', 'else']) walk(n[k])
  })(expr)
  return hit
}

// Which columns identify a row TO A PERSON — the answer `@@label` gives for one
// column, for a set. A table ranking its columns and a filter bar deciding
// which column deserves an equals box rather than a LIKE both ask it, and
// neither can derive it: the order columns sit in a file is the order somebody
// reordered them for unrelated reasons.
//
// A unique tuple MINUS the members that only scope it. Under row tenancy every
// business key is composite and the tenant column leads it —
// `@@unique([workspaceId, name])` — so a per-field boolean marks `sku` in a
// database-per-tenant app and NOTHING in a row-tenant one, and a ranking that
// finds no identifying column does not fail, it falls through. Subtracting a
// foreign key covers the tenant column's own relation and every scoped parent
// above it (`[serverId, name]` is a Server's), which is why this needs no
// tenancy fixpoint: it asks which members identify, never whether the tuple is
// per-tenant.
//
// Four exclusions, each for a different reason and none of them a judgement:
//   - a `partialUnique` is a separate node kind whose predicate says only SOME
//     rows are constrained, so it identifies none of them
//   - `nullsDistinct: true` says the tuple is merely unique WHEN PRESENT
//   - a protected column is not displayable at all, and a token is the unique
//     most models have
//   - a `@system` unique is a handle the server assigned, which identifies a
//     row to the SYSTEM and not to a reader — the distinction this whole
//     answer is about
//
// `@id` is absent because a table already shows it, and a `global` unique is
// kept unchanged: it is unique across the installation on purpose.
/**
 * @param {ModelDef} model
 * @param {(LitestoneSchema & { tenancy?: any }) | null | undefined} schema  `tenancy` is what the parser attaches and `index.d.ts` does not yet declare
 */
export function identifyingKeysFor(model, schema) {
  const modelNames = new Set((schema?.models ?? []).map(m => m.name))
  const fks        = new Set()
  for (const f of model.fields) {
    if (f.type?.array || !modelNames.has(f.type?.name)) continue
    const rel = f.attributes?.find(a => a.kind === 'relation' && a.fields)
    if (rel) for (const col of /** @type {string[]} */ (rel.fields)) fks.add(col)
  }

  const tenantColumn = schema?.tenancy?.strategy === 'row' ? schema.tenancy.column : null
  const byName       = new Map(model.fields.map(f => [f.name, f]))

  const identifies = (/** @type {string} */ name) => {
    if (name === tenantColumn || fks.has(name)) return false
    const f = byName.get(name)
    if (!f) return false
    return !f.attributes?.some(a => EXCLUDED_FROM_IDENTITY.has(a.kind))
  }

  const keys = []
  for (const f of model.fields)
    if (f.attributes?.some(a => a.kind === 'unique') && identifies(f.name)) keys.push(f.name)

  for (const a of model.attributes) {
    if (a.kind !== 'uniqueIndex' || a.nullsDistinct) continue
    for (const name of /** @type {string[]} */ (a.fields)) if (identifies(name)) keys.push(name)
  }

  return [...new Set(keys)]
}

const EXCLUDED_FROM_IDENTITY = new Set([
  'guarded', 'encrypted', 'secret', 'hashed', 'system', 'id',
])

/** @param {ModelDef} model */
export function sortableKeysFor(model) {
  const sortable  = new Set()
  const relations = new Set()
  const computed  = new Set()
  const transient = new Set()
  const opaque    = new Map()
  for (const f of model.fields) {
    // An implicit many-to-many is `Tag[]` — an array in the AST and a join table
    // in SQLite, so it must be claimed here or the array bucket below takes it
    // and `orderBy: { tags: { _count: 'asc' } }` stops compiling.
    if (f.type?.kind === 'relation' || f.type?.kind === 'implicitM2M') { relations.add(f.name); continue }
    if (f.attributes?.some(a => a.kind === 'computed')) { computed.add(f.name); continue }
    if (f.attributes?.some(a => a.kind === 'transient')) { transient.add(f.name); continue }
    // @edge values live on a side table the ORDER BY cannot reach.
    if (f.attributes?.some(a => a.kind === 'edge' || a.kind === 'scoped')) continue
    const opaqueKind = opaqueSortKind(f)
    if (opaqueKind) { opaque.set(f.name, opaqueKind); continue }
    sortable.add(f.name)
  }
  return { sortable, relations, computed, transient, opaque }
}
