/*
 * match.js — does this record belong in that query's results?
 *
 * A pushed record is an announcement about a ROW; a live list is the answer to
 * a QUERY. Nothing on the wire says a row has left a filter — there is no such
 * event — so a store that applies every announcement it receives keeps rows the
 * query no longer admits, updated in place and quietly wrong.
 *
 * One definition, because there are two tethers and they had one between
 * them: sierra's, which asked this, and jetty's, which upserted whatever
 * arrived (`FJS-493`). jetty may not import sierra — the dependency direction
 * forbids it — and a hand copy is what `FJS-059` already paid for once, so the
 * pure half lives here, below the graph.
 *
 * The answer decides what the store does:
 *
 *   true   → upsert
 *   false  → REMOVE, because leaving the filter has no other event
 *   null   → cannot decide from this record; ask the server again
 *
 * Three answers rather than two. A matcher forced to return a boolean has to
 * guess about a filter it cannot see through — a `select` that dropped the
 * filtered column, a filter naming a relation, `$search`, a raw clause — and a
 * wrong guess is silent either way it falls.
 *
 * ── The operators ─────────────────────────────────────────────────────────
 *
 * Exactly what junction's `parseWhere`/`translateOps` accept and litestone's
 * `buildWhere` compiles: the `$`-prefixed wire spelling, and the bare litestone
 * spelling that reaches the same place through parseWhere's nested branch.
 * Nothing more — a keyword the server cannot be sent does not belong here.
 *
 * ── The fields table ──────────────────────────────────────────────────────
 *
 * `fields` is `{ name: { type, 'x-big'?, 'x-collate'? } }` — anything richer
 * satisfies it, which is why sierra passes `buildFieldRules()`'s output whole.
 * It is read for how the column COMPARES. `@big` is an integer written as text
 * and `@collate` folds before it compares, so without the two keywords a live
 * list drops rows the server returns. The type itself is read because
 * the wire is text, so a query built from a URL or a form control sends `'5'`
 * for an Int, and SQLite's affinity makes `WHERE id = '5'` match row 5 where
 * `5 === '5'` does not. `@frontierjs/toolbelt/jsonschema`'s `fieldShapes` builds
 * the minimum from a model definition.
 *
 * `{}` is legal and degrades one way: an operand of the other type is compared
 * as JavaScript does, so `'5'` misses a numeric 5 and `100` misses the text
 * `'100'`, where the server matches both. That is the same degradation sierra
 * has always had on a schema-registry miss, and it is why a caller with a
 * schema should pass one.
 */

import { DIRECTIVE_PARAMS, CALLER_TOKEN } from '../directives/directives.js'
import { startOfDay }         from '../datetime/datetime.js'
import { isPoint, isNear }    from '../geo/geo.js'
import { parseLength }        from '../units/units.js'
import { collated, integerOf } from '../query/collate.js'

const _WIRE_OPS = {
  $in: 'in', $nin: 'notIn', $lt: 'lt', $lte: 'lte', $gt: 'gt', $gte: 'gte',
  $ne: 'not', $like: 'contains', $ilike: 'contains', $start: 'startsWith', $end: 'endsWith',
}

// The same operators under the names Litestone knows them by. An unprefixed
// operator block travels through `parseWhere` untouched (it only looks for a
// leading `$`), so both spellings reach `buildWhere` and both are legal here.
const _BARE_OPS = new Set([
  'in', 'notIn', 'lt', 'lte', 'gt', 'gte', 'not', 'equals',
  'contains', 'startsWith', 'endsWith',
  'has', 'hasEvery', 'hasSome', 'hasNone', 'isEmpty',
  // The only operator a `@point` column answers, and the only one here whose
  // operand is a structure rather than a value (`FJS-D326`).
  'near',
])

// Filters whose answer is not in the record, so a pushed row cannot be graded
// against them: `$search` is an FTS5 index, `$onlyDeleted`/`$onlyTemplates` are
// visibility flags the record does not carry a decidable answer for (the marker
// column can be renamed, and this side holds no schema), `$raw` is SQL, and a
// `$scope` names a predicate whose text this side never holds.
const _OPAQUE = new Set(['$search', '$onlyDeleted', '$onlyTemplates', '$raw', '$scope'])

// Not filters at all — `parseQuery` destructures these out before `parseWhere`
// sees the rest. They ride in `query` only on the pre-directives fallback path.
//
// Read off the wire's own table rather than restated, because a Data-realm
// feature that grows a per-call option is otherwise a filter on a column nobody
// declared here, three layers from the cause (FJS-306). Only the decidability
// question above is this module's to answer.
const _DIRECTIVES = new Set(DIRECTIVE_PARAMS.filter(p => !_OPAQUE.has(p)))

/** Three-valued AND — false wins over unknown, unknown wins over true. */
function _and(a, b) {
  if (a === false || b === false) return false
  if (a === null  || b === null)  return null
  return true
}

function _not(v) {
  return v === null ? null : !v
}

/**
 * A query operand as the column would hold it. The wire is strings — a query
 * built from a URL or a form control sends `'5'` for an Int — and SQLite's type
 * affinity converts on comparison, so `WHERE id = '5'` matches row 5 and a
 * client matcher comparing `5 === '5'` would not.
 *
 * It converts the other way too: a String column turns a number to text, so
 * `name = 100` matches `'100'` and `'5' < 100` is false (`FJS-4811`).
 *
 * Compared through `_against`, which answers for `_UNSURE`.
 */
function _operand(rule, v) {
  if (v instanceof Date) return v.toISOString()
  if (rule?.['x-big']) return _big(v)
  if (rule?.type === 'string') return _fold(_text(v), rule['x-collate'])
  if (rule?.type === 'boolean' && (v === 1 || v === 0)) return v === 1
  if (typeof v !== 'string' || v === '') return v
  if (rule?.type === 'integer') return /^[+-]?\d+$/.test(v.trim()) ? Number(v) : v
  if (rule?.type === 'number')  { const n = Number(v); return Number.isFinite(n) ? n : v }
  if (rule?.type === 'boolean') {
    if (v === 'true')  return true
    if (v === 'false') return false
  }
  return v
}

const _UNSURE = Symbol('unsure')

// A number as SQLite writes it, where that is what JavaScript writes. Past these
// bounds they part (`1e21` is `1.0e+21`, 2^53 is `9007199254740992.0`) and the
// digits of a long fraction depend on the engine, so the server is asked.
function _text(v) {
  if (typeof v === 'boolean') return v ? '1' : '0'
  if (typeof v === 'bigint' || Number.isSafeInteger(v)) return String(v)
  if (typeof v !== 'number') return v
  const exact = Number.isFinite(v) && !Number.isInteger(v) && Math.abs(v) >= 1e-4 && Number(v.toPrecision(15)) === v
  return exact ? String(v) : _UNSURE
}

// A `@big` value is typed `string` and stored as an integer (`FJS-4885`).
// JavaScript compares a BigInt with a fraction exactly, as SQLite does.
function _big(given) {
  const v = integerOf(given)
  if (v == null || typeof v === 'bigint') return v
  if (typeof v === 'boolean') return v ? 1n : 0n
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
  if (!Number.isFinite(n)) return _UNSURE
  return Number.isInteger(n) ? BigInt(n) : n
}

const _fold = (v, collation) => collation && typeof v === 'string' ? collated(v, collation) : v

/** The stored value as this column compares it, or null where it compares as it is. */
function _stored(rule) {
  if (rule?.['x-big']) return _big
  const collation = rule?.['x-collate']
  return collation ? v => _fold(v, collation) : null
}

/** A test of the stored value, given that value as the column compares it. */
function _reading(rule, test) {
  const read = _stored(rule)
  if (!read) return test
  return actual => {
    const v = read(actual)
    return v === _UNSURE ? null : test(v)
  }
}

/** The stored value tested against a scalar operand, folded once. */
function _against(rule, operand, test) {
  const want = _operand(rule, operand)
  return want === _UNSURE ? () => null : _reading(rule, actual => test(actual, want))
}

/** `IN (…)` for a scalar column, `hasSome` for an array one — as the bare-array shorthand compiles. */
function _inList(rule, list) {
  if (!Array.isArray(list)) return () => null
  const wanted = list.map(v => _operand(rule, v))
  if (wanted.includes(_UNSURE)) return () => null
  const scalar = _reading(rule, actual => wanted.includes(actual))
  return actual => Array.isArray(actual) ? actual.some(v => wanted.includes(v)) : scalar(actual)
}

// LIKE is case-insensitive for ASCII in SQLite, which is what makes `$like` and
// `$ilike` compile to the same `contains` on the server. It is LIKE's own fold,
// so a column's `@collate` changes nothing here.
const _ascii = s => collated(String(s), 'nocase')
const _like = (operand, test) => {
  const want = _ascii(operand)
  return actual => actual == null ? false : test(_ascii(actual), want)
}

const _isCallerToken = v => !!v && typeof v === 'object' && !Array.isArray(v) && Object.hasOwn(v, CALLER_TOKEN)

// One operator block entry as a function of the stored value. The operand is
// folded here, once, so a filter graded over a document does not repeat it per
// row (`FJS-3763`).
function _compileOp(rule, op, operand) {
  // `{ $auth: 'employeeId' }` is the caller's claim, which the server resolves
  // and this side never holds (`FJS-D1730`). Compared as an object, `not` kept
  // the caller's own row in a "not mine" list.
  if (_isCallerToken(operand) || (Array.isArray(operand) && operand.some(_isCallerToken))) return () => null
  // SQL answers NULL for any ordering against NULL, so no row matches.
  if (operand === null && ['gt', 'gte', 'lt', 'lte'].includes(op)) return () => false
  switch (op) {
    case 'in':     return _inList(rule, operand)
    // NOT IN excludes NULL rows in SQLite, so Litestone ORs `IS NULL` back in.
    case 'notIn': {
      if (!operand?.length) return () => true
      const inList = _inList(rule, operand)
      return actual => _not(inList(actual))
    }
    case 'gt':  return _against(rule, operand, (a, w) => a == null ? false : a >  w)
    case 'gte': return _against(rule, operand, (a, w) => a == null ? false : a >= w)
    case 'lt':  return _against(rule, operand, (a, w) => a == null ? false : a <  w)
    case 'lte': return _against(rule, operand, (a, w) => a == null ? false : a <= w)
    case 'contains':   return _like(operand, (a, b) => a.includes(b))
    case 'startsWith': return _like(operand, (a, b) => a.startsWith(b))
    case 'endsWith':   return _like(operand, (a, b) => a.endsWith(b))
    case 'equals': {
      if (operand === null) return actual => actual == null
      if (Array.isArray(operand)) {
        // The exact set, in order — the one place an array is not a membership test.
        return actual => !Array.isArray(actual) ? null
          : actual.length === operand.length && actual.every((v, i) => v === operand[i])
      }
      return _against(rule, operand, (a, w) => a === w)
    }
    case 'not': {
      if (operand === null) return actual => actual != null
      if (Array.isArray(operand)) {
        if (!operand.length) return () => true
        const inList = _inList(rule, operand)
        return actual => _not(inList(actual))
      }
      // Litestone ORs `IS NULL` back in, as it does for `notIn`.
      return _against(rule, operand, (a, w) => a == null ? true : a !== w)
    }
    case 'has':      return actual => Array.isArray(actual) ? actual.includes(operand) : null
    case 'hasEvery': return actual => Array.isArray(actual) && Array.isArray(operand) ? operand.every(v => actual.includes(v)) : null
    case 'hasSome':  return actual => Array.isArray(actual) && Array.isArray(operand) ? operand.some(v => actual.includes(v))  : null
    case 'hasNone':  return actual => Array.isArray(actual) && Array.isArray(operand) ? !operand.some(v => actual.includes(v)) : null
    case 'isEmpty':  return actual => Array.isArray(actual) ? (operand ? actual.length === 0 : actual.length > 0) : null
    case 'near':     return actual => _matchNear(actual, operand)
    default:         return () => null
  }
}

/**
 * `{ near: { lat, lng, within: '5mi' } }` against the point on the record.
 *
 * `null` exists for facts this side cannot know and a distance between two
 * points it is holding is not one of them, which is the whole of `FJS-D326`:
 * under the other answer every live list re-fetches on every arriving row,
 * which is the cost that made this module exist.
 *
 * The same two steps in the same order as the SQL — box, then exact — because
 * `isNear` is what both halves call. A center may arrive as TEXT for the reason
 * `@frontierjs/toolbelt/query` states: a coordinate becomes a number only if it
 * round-trips, and `51.507400` does not.
 *
 * Three things answer `null` rather than a verdict, and each is a fact that is
 * genuinely absent here:
 *
 *   - a radius this side cannot parse. The server would have refused the query,
 *     so holding one is not really reachable — but guessing a radius is the one
 *     way to drop a row that belongs.
 *   - a stored value that is an object and is not a readable point. The
 *     declared keys are the model's (`@point(y, x)` is legal), and this side
 *     holds no schema, so an unreadable pair is a key-name question rather than
 *     a location outside the circle.
 *   - a center that is not a point.
 *
 * A record whose point is simply ABSENT is decidable and is `false`: the SQL
 * leads with `latCol IS NOT NULL`, so a row with no location is in no circle.
 */
function _matchNear(actual, operand) {
  if (!operand || typeof operand !== 'object' || Array.isArray(operand)) return null

  const num = (v) => {
    if (typeof v === 'number') return Number.isFinite(v) ? v : null
    if (typeof v !== 'string' || v.trim() === '') return null
    const n = Number(v)
    return Number.isFinite(n) ? n : null
  }
  const lat = num(operand.lat)
  const lng = num(operand.lng)
  if (lat === null || lng === null) return null

  let metres
  try { metres = parseLength(operand.within) } catch { return null }

  if (actual == null) return false
  if (!isPoint(actual)) return null

  try { return isNear(actual, { lat, lng }, metres) } catch { return null }
}

function _compileField(rule, expected) {
  if (expected === null) return actual => actual == null
  if (expected instanceof Date) {
    const iso = expected.toISOString()
    return actual => actual === iso
  }
  if (Array.isArray(expected)) {
    // A bare array is membership, never equality — Prisma reads it the other way
    // and a schema ported from there filters wider than it did.
    return expected.length ? _inList(rule, expected) : () => false
  }
  if (typeof expected !== 'object') {
    return _against(rule, expected, (a, w) => a === w)
  }

  if ('$null' in expected) {
    const isNull = Boolean(expected.$null)
    return actual => isNull ? actual == null : actual != null
  }

  const keys = Object.keys(expected)
  if (!keys.length) return () => true

  // Every key an operator, or none of them: the same disambiguation the server
  // makes (`isTypedJsonPath`). Anything else is a path into a JSON document or a
  // filter over a relation, neither of which this record can answer.
  if (!keys.every(k => k in _WIRE_OPS || _BARE_OPS.has(k))) return () => null

  const ops = keys.map(k => _compileOp(rule, _WIRE_OPS[k] ?? k, expected[k]))
  if (ops.length === 1) return ops[0]
  return actual => {
    let verdict = true
    for (const op of ops) {
      verdict = _and(verdict, op(actual))
      if (verdict === false) return false
    }
    return verdict
  }
}

// A query as one function of a record, for the clauses of one level. The
// record is known to be an object by the time a clause runs.
function _compileClauses(fields, query) {
  const clauses = []

  for (const [key, val] of Object.entries(query)) {
    if (val === undefined || _DIRECTIVES.has(key)) continue

    if (_OPAQUE.has(key)) {
      // A flag at false, an empty search and an empty scope list ask nothing,
      // and a client that folds its directives in states them all.
      if (val === null || val === false || val === '' || (Array.isArray(val) && val.length === 0)) continue
      clauses.push(() => null)
    } else if (key === '$or') {
      clauses.push(Array.isArray(val) ? _some(_compileList(fields, val)) : () => null)
    } else if (key === '$and') {
      clauses.push(Array.isArray(val) ? _every(_compileList(fields, val)) : () => null)
    } else if (key === '$not') {
      const inner = _compileLevel(fields, val)
      clauses.push(record => _not(inner(record)))
    } else if (key.startsWith('$')) {
      clauses.push(() => null)   // an operator the server may know and this does not
    } else {
      const test = _compileField(Object.hasOwn(fields ?? {}, key) ? fields[key] : undefined, val)
      // A `select` that dropped the filtered column, or a filter naming a
      // relation — the row is here, the answer is not.
      //
      // Own keys rather than `in`: a record inherits `constructor`, `toString`,
      // `valueOf` and `hasOwnProperty` from Object.prototype, so `in` said the
      // column was present, the comparison ran on two functions, and a query
      // naming an undeclared field by one of those names answered FALSE —
      // dropping the record from a live list — where the contract says null,
      // ask the server (`FJS-996`).
      clauses.push(record => Object.hasOwn(record, key) ? test(record[key]) : null)
    }
  }

  if (!clauses.length) return () => true
  if (clauses.length === 1) return clauses[0]
  return record => {
    let verdict = true
    for (const clause of clauses) {
      verdict = _and(verdict, clause(record))
      if (verdict === false) return false
    }
    return verdict
  }
}

function _compileLevel(fields, query) {
  return !query || typeof query !== 'object' ? () => true : _compileClauses(fields, query)
}

const _compileList = (fields, list) => list.map(q => _compileLevel(fields, q))

function _some(branches) {
  return record => {
    let verdict = false
    for (const branch of branches) {
      const one = branch(record)
      if (one === true) return true
      if (one === null) verdict = null
    }
    return verdict
  }
}

function _every(branches) {
  return record => {
    let verdict = true
    for (const branch of branches) {
      verdict = _and(verdict, branch(record))
      if (verdict === false) return false
    }
    return verdict
  }
}

/**
 * A query read once, as a function of a record.
 *
 * `matchesQuery` is the one-shot form. A caller grading many records against
 * one query — a grid's filter row over a document — compiles here and calls the
 * result per row: the query's keys, operand folds and field rules are resolved
 * once, not once per record (`FJS-3763`). The query is read at compile time;
 * a later mutation of it is not seen.
 *
 * @param {Record<string, object>} fields  as `matchesQuery`
 * @param {object} query
 * @returns {(record: object) => true|false|null}
 */
export function compileQuery(fields, query) {
  if (!query || typeof query !== 'object') return () => true
  const run = _compileClauses(fields, query)
  return record => !record || typeof record !== 'object' ? null : run(record)
}

/**
 * Does this record satisfy that query?
 *
 * @param {Record<string, object>} fields  from buildFieldRules(); `{}` still
 *        matches structurally, it just cannot convert a string operand
 * @param {object} record
 * @param {object} query  filters as they travel over the wire
 * @returns {true|false|null}  in the results, not in them, or undecidable
 */
export function matchesQuery(fields, record, query) {
  return compileQuery(fields, query)(record)
}

/**
 * When does this record stop belonging, by the clock alone?
 *
 * `matchesQuery` answers for the record as it is, and a row whose window closes
 * changes nothing a push could carry: expiry's transition is the CLOCK, so no
 * frame is emitted and a store holding the row holds it for ever (`FJS-1274`).
 * This is the pure half of the answer — the moment — and the store that holds
 * rows owns the timer, since a clock is state and this kit holds none
 * (`FJS-D111`, `FJS-D489`).
 *
 * Only an imposed window moves with the clock. An `@@effective` read with no
 * `asOf` holds history on purpose, and one stating `asOf` asked about a fixed
 * moment — neither changes as time passes. `withExpired`/`onlyExpired` step
 * outside the window, so they do not either.
 *
 * A day's `to` is exclusive, so the row is gone from that day's first instant —
 * in the zone `span.zone` names on the record (`account.timeZone`, a relation
 * the load folded in, or an `Int` offset in minutes), as the Data boundary reads
 * a `@zoned` day (`FJS-2782`). A zone absent or not one is UTC, as there.
 *
 * @param {{ to?: string|null, kind?: 'instant'|'day', imposed?: boolean, zone?: string|null }|null} span
 *        the model's `x-effective`
 * @param {object} record
 * @param {{ asOf?: unknown, withExpired?: boolean, onlyExpired?: boolean }} [directives]
 * @returns {number|null}  epoch ms at which the row leaves, or null for never
 */
export function leavesAt(span, record, directives = {}) {
  if (!span?.imposed || !span.to || !record) return null
  if (directives.asOf != null || directives.withExpired || directives.onlyExpired) return null
  const edge = record[span.to]
  if (edge == null) return null
  if (span.kind !== 'day') {
    const ms = edge instanceof Date ? edge.getTime() : Date.parse(String(edge))
    return Number.isNaN(ms) ? null : ms
  }
  const day = String(edge).slice(0, 10)
  const utc = Date.parse(`${day}T00:00:00Z`)
  if (Number.isNaN(utc)) return null
  const zone = span.zone ? span.zone.split('.').reduce((v, k) => v?.[k], record) : null
  if (typeof zone === 'number') return Number.isFinite(zone) ? utc - zone * 60_000 : utc
  if (typeof zone === 'string') {
    try { return startOfDay(day, zone) } catch { /* not a zone: UTC, as the read takes it */ }
  }
  return utc
}
