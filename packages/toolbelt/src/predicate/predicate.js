/*
 * predicate.js — does this record satisfy a declared expression?
 *
 * The kit is the `.lite` expression language whole: `parseExpression` (in
 * parse.js, re-exported here) reads one into the AST, and `evaluate` answers it.
 *
 * The `.lite` policy expression language, evaluated against one record in
 * JavaScript, in SQLite's three-valued logic and with SQLite's comparison
 * rules. `@@allow`/`@@deny` on a create, `$readAs` grading a broadcast, and a
 * `@required(where: …)` deciding whether a form must ask for a value are all
 * this one question.
 *
 * ── Why it is here and not in litestone ──────────────────────────────────────
 *
 * It was litestone's, and litestone is where the language lives — but a
 * condition cannot cross to a browser as a VALUE. `@required(where: status ==
 * 'shipped')` has to be answered against the record currently on screen, which
 * changes as somebody types, so either the browser gets an evaluator or it asks
 * the server on every keystroke.
 *
 * The dependency direction forbids the obvious route: sierra cannot import
 * litestone's internals and `@frontierjs/ui` cannot import sierra. Below the
 * graph is what both may have (`FJS-D26`), which is the same argument that put
 * `/jsonschema`, `/hooks`, `/directives` and `/inflect` here.
 *
 * **This is a MOVE and not a third compilation, and the distinction is the whole
 * safety argument.** A row policy is compiled twice — into SQL by `compileSql`
 * and into JavaScript here — and the two are held together by a real oracle
 * (`verifyRowPolicies`, and `test/policy-interpreters.test.ts` asking both
 * halves the same predicate over the same rows). `FJS-195` is what happens when
 * a form lands in one compiler and not the other. A second CALLER of one
 * compiler is not that: litestone's `evalJs` is this function with litestone's
 * environment passed in, so the browser runs the same bytes and there is
 * nothing new to drift against.
 *
 * ── Three answers, not two ───────────────────────────────────────────────────
 *
 * `true` · `false` · `null` — SQL's UNKNOWN, which is not *false*. An `@@allow`
 * holds only on TRUE and an `@@deny` fires on TRUE and UNKNOWN alike, which is
 * `(allows) AND NOT (denies)` on both sides (`FJS-668`). `x == null` is the one
 * comparison that answers a boolean over an absent value, because that is how
 * this language spells `IS NULL`.
 *
 * ── What the caller injects ──────────────────────────────────────────────────
 *
 * Three node types read ANOTHER MODEL — `check(field)`, a relation path and
 * `rel.some(…)` — and none can be answered from a record: on the server each
 * opens a database. They are resolvers rather than branches for that reason,
 * and their defaults are the answers litestone gives when the hop cannot be
 * made: a path yields `null` (a scalar subquery over no row IS NULL, so an
 * allow fails closed and a deny fires), a `some` yields `null` for the same
 * reason in the direction a predicate needs, and a `check()` answers `true`
 * (it is a predicate, and the SQL half allows when the target has no policy).
 *
 * `affinityOf` is the third and it is not decoration — see `compare` below.
 */

export { parseExpression, parseFlowExpression, durationOffset, TOKEN, OPERATORS } from './parse.js'
export { tokenize, TK, ParseError }         from './tokenize.js'
export { parseText, assertValues, evaluateValues } from './values.js'
export { templateShape, formatTemplate }       from './template.js'

import { unitInfo } from '../units/units.js'
import { collated } from '../query/collate.js'

// ─── three-valued logic ───────────────────────────────────────────────────────
//
// Both sides of AND/OR are evaluated. A short circuit would be right one way
// (`FALSE AND NULL` is FALSE) and wrong the other (`NULL AND FALSE` is FALSE
// too, but only if the right side is looked at). The language has no side
// effects, which is what makes evaluating both free.
//
// A string is true by its NUMERIC PREFIX, which is how SQLite reads a TEXT value
// as a condition: '0', '', '0.0' and 'abc' are false, '1abc' and ' 2' are true.
// `Boolean('0')` is true, so a String flag allowed a create the read then hid
// (`FJS-2197`).
const NUMERIC_PREFIX = /^\s*[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?/
export const truth = (v) => {
  if (v === null || v === undefined || Number.isNaN(v)) return null
  if (typeof v === 'string') {
    const m = NUMERIC_PREFIX.exec(v)
    return m !== null && Number(m[0]) !== 0
  }
  return Boolean(v)
}
export const and3  = (l, r) => (l === false || r === false ? false : l === null || r === null ? null : true)
export const or3   = (l, r) => (l === true  || r === true  ? true  : l === null || r === null ? null : false)
export const not3  = (v)    => (v === null ? null : !v)

// ─── the clock moved ──────────────────────────────────────────────────────────
//
// `now() + 2d` is the one instant a policy evaluation holds, moved. Both halves
// get it from here -- the evaluator below, and litestone's SQL compiler as a
// bound parameter -- so they cannot land on different rows. `mo` and `yr` are
// calendar months and years, and a month past a short month's end overflows
// (Jan 31 + 1mo is Mar 3), which is what SQLite's modifier does and so what a
// `@derived` field reading the same expression already answers.
export function shiftInstant(iso, { sign, value, unit }) {
  if (iso === null || iso === undefined) return null
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return null
  const info = unitInfo(unit)
  if (info?.dimension !== 'duration') throw new Error(`Unknown duration unit in a policy offset: ${unit}`)
  if (info.factor === null) {
    at.setUTCMonth(at.getUTCMonth() + sign * value * (unit === 'yr' ? 12 : 1))
    return at.toISOString()
  }
  return new Date(at.getTime() + sign * value * info.factor * 1000).toISOString()
}

// ─── SQLite's comparison, in the interpreter that has JavaScript's ────────────
//
// SQLite applies the COLUMN's affinity to the other operand and then orders by
// storage class; JS `===` does neither. So `ownerId == auth().id` over an `Int`
// column and a caller whose id is the string `'5'` — which is every junction
// principal, since a session carries `userId` as text — is TRUE through a query
// and FALSE here unless this is done. Measured across column type × operator ×
// operand, 54 of 594 cells disagreed, in both directions and on every operator
// (`FJS-713`). Coercing one claim closes four of those cells and leaves fifty,
// which is why the fix is here rather than at the principal.

// A JS value as SQLite would STORE it — the binder's own conversions, since
// that is what the SQL half is comparing against.
const toStorage = (v) => {
  if (typeof v === 'boolean') return v ? 1 : 0
  if (v instanceof Date)      return v.toISOString()
  return v
}

// NUMERIC affinity converts TEXT only when it is a well-formed number, and
// leaves it TEXT otherwise — which is what makes `qty < 'abc'` TRUE rather than
// unknown. `Number` is wider than SQLite here (hex, `Infinity`), so the shapes
// SQLite refuses are excluded rather than inherited.
const toNumeric = (v) => {
  if (typeof v !== 'string') return v
  if (!/^\s*[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?\s*$/.test(v)) return v
  const n = Number(v)
  return Number.isFinite(n) ? n : v
}
const toText = (v) => (typeof v === 'number' ? String(v) : v)

// An operand as SQLite's arithmetic reads it. NULL stays NULL where JS makes
// `null * 3` a 0, and TEXT is its longest numeric prefix or 0 where JS makes
// `'3 apples' * 2` a NaN.
const toArith = (v) => {
  if (v === null || v === undefined) return null
  v = toStorage(v)
  if (typeof v === 'number') return Number.isNaN(v) ? null : v
  if (typeof v !== 'string') return null
  const m = /^\s*[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?/.exec(v)
  return m ? Number(m[0]) : 0
}

const ARITH = { '+': (a, b) => a + b, '-': (a, b) => a - b, '*': (a, b) => a * b }

// SQLite's round(): half away from zero, by adding a half and truncating.
const roundHalfAway = (v) => (v < 0 ? -Math.trunc(-v + 0.5) : Math.trunc(v + 0.5))

/** `collation` is the pair's — `nocase`, `rtrim`, or anything else for BINARY — and applies to text against text only. */
export function compare(L, op, R, affL = null, affR = null, collation = null) {
  // Every comparison with an absent operand is UNKNOWN, `IS NULL` included —
  // the presence test is a branch of its own above, and this is a comparison.
  if (L === null || L === undefined || R === null || R === undefined) return null
  // SQLite binds a NaN as NULL, and `c` below would rank NaN equal to every
  // number — a policy that fails open on the JS side only.
  if (Number.isNaN(L) || Number.isNaN(R)) return null

  L = toStorage(L)
  R = toStorage(R)

  // SQLite's own rules, in its own order (§4.2 Affinity Of Comparison
  // Operands): numeric affinity on one side pulls the other to a number, text
  // affinity pushes an unaffinitied operand to text, and nothing else applies.
  if      (affL === 'NUMERIC' && affR !== 'NUMERIC') R = toNumeric(R)
  else if (affR === 'NUMERIC' && affL !== 'NUMERIC') L = toNumeric(L)
  else if (affL === 'TEXT'    && affR === null)      R = toText(R)
  else if (affR === 'TEXT'    && affL === null)      L = toText(L)

  // Anything that is not a number or a string after that is a value this
  // comparison has no storage class for — a Bytes column, a Json document.
  // Those keep JavaScript's answer rather than being given a wrong one: two
  // distinct Buffers rank equal under a class comparison, which would make
  // `==` TRUE for them.
  const rank = (v) => (typeof v === 'number' ? 1 : typeof v === 'string' ? 2 : 0)
  const rl = rank(L), rr = rank(R)
  if (!rl || !rr) {
    switch (op) {
      case '==': return L === R
      case '!=': return L !== R
      case '<':  return L < R
      case '>':  return L > R
      case '<=': return L <= R
      case '>=': return L >= R
      default:   throw new Error(`Unknown policy comparison operator: ${op}`)
    }
  }

  // NULL < INTEGER/REAL < TEXT < BLOB, and within a class by value. Text is
  // compared with JS `<`, which is UTF-16 code-unit order where SQLite's BINARY
  // collation is UTF-8 byte order — the two agree below U+10000 and not above.
  // A collated column folds both sides first, as the WHERE does (`FJS-4816`).
  if (rl === 2 && rr === 2 && collation) { L = collated(L, collation); R = collated(R, collation) }
  const c = rl !== rr ? (rl < rr ? -1 : 1) : L < R ? -1 : L > R ? 1 : 0
  switch (op) {
    case '==': return c === 0
    case '!=': return c !== 0
    case '<':  return c < 0
    case '>':  return c > 0
    case '<=': return c <= 0
    case '>=': return c >= 0
    default:   throw new Error(`Unknown policy comparison operator: ${op}`)
  }
}

// A record field or a claim is an OWN member: `toString` and `valueOf` are on
// every object, so a plain read let a name the row never stored satisfy a
// comparison.
const own = (o, k) => (o != null && Object.hasOwn(o, k) ? o[k] : undefined)

/**
 * Evaluate a parsed policy expression against one record.
 *
 * @param {object} node  the AST a `.lite` predicate parsed to
 * @param {object} env
 *   `record`        the row, keyed by COLUMN (see `columnOf`)
 *   `auth`          the principal, or null. Bare `auth()` reads its `id`
 *   `now`           the instant, as ISO text — ONE per evaluation, never per node
 *   `columnOf`      field name → the key to read on the record. Litestone passes
 *                   the relation map's foreign key here, because `ownerId ==
 *                   auth().id` on a `belongsTo` names the relation and reads the
 *                   column. Identity is the right answer where there is no map.
 *   `affinityOf`    (node) → 'NUMERIC' | 'TEXT' | 'BLOB' | null
 *   `collationOf`   (left, right) → the collation the pair compares under,
 *                   `nocase` | `rtrim` | null; `right` is null for an `in`,
 *                   which compares under its left operand's. Which side wins
 *                   is SQLite's rule, so the host that compiles the SQL answers.
 *   `resolvePath`  (node) → value, for a one-hop read. Default null.
 *   `resolveCheck`  (node) → boolean, for `check(field)`. Default true.
 *   `resolveSome`   (node) → boolean, for `rel.some(…)`, and for `rel.every(…)`
 *                   and `rel.none(…)`, which carry `node.quantifier`. Default null.
 *   `truthOf`       value → true | false | null, how `and`/`or`/`not` and a
 *                   ternary's condition read an operand. Default `truth`, the
 *                   SQLite reading a policy is held to; a value template passes
 *                   its own, because `Ann` has no numeric prefix (`FJS-3226`).
 *   `claimOf`       field → the value `auth().field` reads. Default: the
 *                   principal's own property. Litestone answers `level` here,
 *                   which is graded per model and carried by no principal.
 *
 * @returns the EXPRESSION's value, which is a three-valued truth for every node
 *   that compares or combines — and the column's own value for a bare `field`,
 *   because a field node is also an operand and `compare` needs what is stored.
 *   So a predicate that IS a column (`where: active`) answers 1 or 0 out of
 *   SQLite, not true or false.
 *
 *   **Wrap the top-level answer in `truth()`.** `=== true` on a raw column is
 *   the two compilers disagreeing: the SQL half emits `"active"` and SQLite
 *   reads 1 as true, so a JS caller testing identity calls the row exempt while
 *   the CHECK refuses it. Litestone's policy layer has always done this —
 *   `allowHolds` / `denyFires` in `core/policy.js` — and sierra's `requiredFor`
 *   had not, which is how a `@required(where: active)` form offered an optional
 *   box for a column the boundary would refuse.
 */
export function evaluate(node, env = {}) {
  const {
    record = null,
    auth   = null,
    now    = null,
    columnOf     = (n) => n,
    affinityOf   = () => null,
    collationOf  = () => null,
    resolvePath  = () => null,
    resolveCheck = () => true,
    resolveSome  = () => null,
    claimOf      = (field) => own(auth, field) ?? null,
    truthOf      = truth,
  } = env

  const ev = (n) => evaluate(n, env)
  const read = (name) => own(record, columnOf(name)) ?? null

  switch (node?.type) {
    case 'or':      return or3(truthOf(ev(node.left)), truthOf(ev(node.right)))
    case 'and':     return and3(truthOf(ev(node.left)), truthOf(ev(node.right)))
    case 'not':     return not3(truthOf(ev(node.expr)))

    case 'literal': return node.value
    case 'field':   return read(node.name)
    case 'path':   return resolvePath(node)
    case 'check':   return resolveCheck(node)
    case 'some':    return resolveSome(node)
    case 'now':     return now
    case 'shift':   return shiftInstant(ev(node.expr), node)

    case 'arith': {
      const fn = ARITH[node.op]
      if (!fn) throw new Error(`Unknown policy arithmetic operator: ${node.op}`)
      const a = toArith(ev(node.left)), b = toArith(ev(node.right))
      return a === null || b === null ? null : fn(a, b)
    }
    case 'round': {
      const v = toArith(ev(node.expr))
      return v === null ? null : roundHalfAway(v)
    }

    // The bare principal is its id, in every position the SQL half binds it.
    // Answering the object makes a caller holding claims and no id somebody to
    // `auth() != null` on create and nobody on read (`FJS-D2560`).
    case 'auth':
      return node.field ? claimOf(node.field) : (auth?.id ?? null)

    // The other half of the same sentence. `create` has no WHERE to put a CASE
    // in, so a ternary landing only in the SQL compiler would be decided one
    // way by the reader and another by the writer — `FJS-195` exactly.
    case 'ternary': return truthOf(ev(node.cond)) === true ? ev(node.then) : ev(node.else)

    case 'compare': {
      const { left, right, op } = node

      if (op === 'in') {
        const listOf = (n) => {
          if (n.type === 'list') return n.items
          const v = ev(n)
          // A claim is a list only when it IS an array. One the caller does not
          // hold is UNKNOWN and not the empty list, or a deny over it lets the
          // row through (`FJS-4983`); a scalar there is a principal built wrong.
          if (n.type === 'auth') return Array.isArray(v) ? v : null
          // A create may carry the array as written; a row read back has been
          // deserialized. A column absent from the payload is not an empty
          // list — it is a column that was not set, and nothing is in it.
          if (Array.isArray(v)) return v
          if (typeof v === 'string') { try { const p = JSON.parse(v); return Array.isArray(p) ? p : [] } catch { return [] } }
          return v == null ? [] : [v]
        }
        const needle = left.type === 'field' ? read(left.name) : ev(left)
        const absent = needle === null || needle === undefined
        const list   = listOf(right)
        if (list === null || (absent && left.type === 'auth')) return null
        // `NULL IN (…)` is NULL in SQL, because whether an unknown value is in
        // the list is unknown — except over an empty list, which holds nothing.
        if (!list.length) return false
        if (absent) return null
        // Membership is equality repeated, so it takes the same affinity — the
        // left operand's, applied to each element. A NULL in the list is
        // UNKNOWN rather than a miss, for the same reason an absent operand is.
        const affNeedle = affinityOf(left)
        const collation = collationOf(left, null)
        let unknown = false
        for (const item of list) {
          const hit = compare(needle, '==', item, affNeedle, null, collation)
          if (hit === true) return true
          if (hit === null) unknown = true
        }
        return unknown ? null : false
      }

      // `x == null` is how this language spells `IS NULL`, and it is the one
      // comparison that answers a BOOLEAN over an absent value rather than
      // UNKNOWN — in SQL too, which is why SQL has a second spelling for it.
      // Without this branch the presence test propagates its own subject and
      // there is no way to write "the caller carries no such claim" at all.
      // It reads a FIELD as well as a claim: `ownerId == null` compiles to
      // `ownerId IS NULL`, and the two halves have to agree about that — on a
      // `belongsTo` too, where `owner == null` compiles to the foreign key and
      // reading the relation's own name found nothing on every row.
      const nullTest = (probe, other) =>
        other.type === 'literal' && other.value === null ? probe : null
      const probe = nullTest(left, right) ?? nullTest(right, left)
      if (probe) {
        const v = ev(probe)
        const absent = v === null || v === undefined
        return op === '==' ? absent : !absent
      }

      return compare(ev(left), op, ev(right), affinityOf(left), affinityOf(right), collationOf(left, right))
    }

    // The SQL compiler throws on a node it does not know; answering `true` here
    // and calling it conservative is the opposite of conservative. The two
    // halves compile ONE language and the ops they cover are disjoint, so a node
    // added to the grammar and to the SQL half alone would not fail — it would
    // make every create policy holding it a silent no-op. That is what `check()`
    // cost once already: a cross-tenant create permitted in silence (`FJS-282`).
    // Refuse, so the gap arrives as the same error from either half (`FJS-635`).
    default:
      throw new Error(`Unknown policy AST node type: ${node?.type}`)
  }
}

/** Whether an expression reads this column of the record. */
const reads = (node, name) =>
  !!node && typeof node === 'object' &&
  ((node.type === 'field' && node.name === name) || Object.values(node).some(v => reads(v, name)))

/**
 * The condition under which a column may hold a value, read off a rule written
 * `<condition> OR <column> IS NULL`: a row failing it has to leave the column
 * empty. Litestone's types and a form both ask it, so neither splits a CHECK
 * its own way.
 *
 * `null` for any other rule. `qty > 0 OR qty IS NULL` is about WHICH value the
 * column holds, so a condition that reads the column itself is not one.
 *
 * @param {object | null | undefined} node  the rule's AST
 * @param {string} name  the column the rule is declared on
 * @returns {object | null}
 */
export function onlyWhen(node, name) {
  const disjuncts = []
  const split = (n) => { if (n?.type === 'or') { split(n.left); split(n.right) } else disjuncts.push(n) }
  split(node)

  const pair = (a, b) => a.type === 'field' && a.name === name && b.type === 'literal' && b.value === null
  const isNull = (n) => n?.type === 'compare' && n.op === '==' && (pair(n.left, n.right) || pair(n.right, n.left))
  const rest = disjuncts.filter(n => !isNull(n))
  if (!rest.length || rest.length === disjuncts.length || reads(rest, name)) return null
  return rest.reduce((left, right) => ({ type: 'or', left, right }))
}
