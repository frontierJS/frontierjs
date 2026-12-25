// @ts-check
// check-sql.js — the SQL subset a `@@check` is written in, read as SQL.
//
// The seeder reads a rule's shape to decide which parents a row needs, the test
// factory evaluates it to move a row until it passes, and the client's schema
// carries it as an AST; two readers of one expression that disagreed would build
// a row one of them refuses.

// The SQL subset, as a tree. Booleans are 1/0 and NULL is null, as SQLite has them.
export function parseSql(/** @type {string} */ src) {
  const re = /\s*(?:("[^"]*")|('(?:[^']|'')*')|(\d+(?:\.\d+)?)|([A-Za-z_]\w*)|(<>|!=|<=|>=|[=<>+\-*\/(),]))/y
  /** @type {any[]} */
  const toks = []
  let m
  while (re.lastIndex < src.length && (m = re.exec(src))) {
    if (m[1]) toks.push({ k: 'col', v: m[1].slice(1, -1) })
    else if (m[2]) toks.push({ k: 'str', v: m[2].slice(1, -1).replace(/''/g, "'") })
    else if (m[3]) toks.push({ k: 'num', v: Number(m[3]) })
    else if (m[4]) toks.push({ k: 'word', v: m[4] })
    else toks.push({ k: 'op', v: m[5] })
  }
  if (re.lastIndex < src.length && src.slice(re.lastIndex).trim()) throw new Error('unsupported SQL')

  let i = 0
  const peek = () => toks[i]
  const word = (/** @type {string} */ w) => peek()?.k === 'word' && peek().v.toUpperCase() === w
  const op   = (/** @type {string} */ o) => peek()?.k === 'op' && peek().v === o
  const eat  = () => toks[i++]
  const need = (/** @type {string} */ o) => { if (!op(o)) throw new Error(`expected ${o}`); i++ }

  /** @type {() => any} */
  const orExpr = () => {
    let a = andExpr()
    while (word('OR')) { eat(); a = { t: 'or', a, b: andExpr() } }
    return a
  }
  /** @type {() => any} */
  const andExpr = () => {
    let a = notExpr()
    while (word('AND')) { eat(); a = { t: 'and', a, b: notExpr() } }
    return a
  }
  /** @type {() => any} */
  const notExpr = () => {
    if (word('NOT')) { eat(); return { t: 'not', a: notExpr() } }
    return cmpExpr()
  }
  /** @type {() => any} */
  const cmpExpr = () => {
    const a = addExpr()
    if (word('IS')) {
      eat()
      const not = word('NOT') && (eat(), true)
      if (!word('NULL')) throw new Error('expected NULL')
      eat()
      return { t: 'isnull', a, not }
    }
    const not = word('NOT') && (eat(), true)
    if (word('IN')) {
      eat(); need('(')
      const list = [addExpr()]
      while (op(',')) { eat(); list.push(addExpr()) }
      need(')')
      return { t: 'in', a, list, not }
    }
    if (not) throw new Error('unsupported NOT')
    const t = peek()
    if (t?.k === 'op' && ['=', '<>', '!=', '<', '<=', '>', '>='].includes(t.v)) {
      eat()
      return { t: 'cmp', op: t.v, a, b: addExpr() }
    }
    return a
  }
  /** @type {() => any} */
  const addExpr = () => {
    let a = mulExpr()
    while (op('+') || op('-')) { const o = eat().v; a = { t: 'bin', op: o, a, b: mulExpr() } }
    return a
  }
  /** @type {() => any} */
  const mulExpr = () => {
    let a = unary()
    while (op('*') || op('/')) { const o = eat().v; a = { t: 'bin', op: o, a, b: unary() } }
    return a
  }
  /** @type {() => any} */
  const unary = () => {
    if (op('-')) { eat(); return { t: 'neg', a: unary() } }
    return primary()
  }
  /** @type {() => any} */
  const primary = () => {
    const t = eat()
    if (!t) throw new Error('unexpected end')
    if (t.k === 'num' || t.k === 'str' || t.k === 'col') return { t: t.k, v: t.v, name: t.v }
    if (t.k === 'op' && t.v === '(') { const e = orExpr(); need(')'); return e }
    if (t.k === 'word') {
      const u = t.v.toUpperCase()
      if (u === 'NULL')  return { t: 'null' }
      if (u === 'TRUE')  return { t: 'num', v: 1 }
      if (u === 'FALSE') return { t: 'num', v: 0 }
      if (op('(')) throw new Error('unsupported function')
      return { t: 'col', name: t.v }
    }
    throw new Error(`unexpected ${t.v}`)
  }

  const ast = orExpr()
  if (i < toks.length) throw new Error('trailing input')
  return ast
}

// What a column's text of a comparison is worth to a reader with no affinities:
// 'num' and 'text' compare here as SQLite compares them, 'opaque' answers only
// whether it is set. A column absent from the answer is one the caller may not
// hold, or holds stale.
function columnKind(/** @type {any} */ f, /** @type {any} */ schema) {
  const has = (/** @type {string[]} */ ...kinds) => f.attributes.some((/** @type {any} */ a) => kinds.includes(a.kind))
  if (f.type.kind === 'relation' || f.type.kind === 'implicitM2M' || f.edge || f.extKind) return null
  if (has('guarded', 'secret', 'hashed', 'transient', 'computed', 'from', 'derived', 'generated', 'funcCall')) return null
  if (f.attributes.some((/** @type {any} */ a) => a.kind === 'fieldAllow' && a.operations.includes('read'))) return null
  if (f.type.array || has('encrypted', 'big', 'collate')) return 'opaque'
  if (['Int', 'Float', 'Boolean'].includes(f.type.name)) return 'num'
  if (['String', 'DateTime'].includes(f.type.name) || schema.enums?.some((/** @type {any} */ e) => e.name === f.type.name)) return 'text'
  return 'opaque'
}

/**
 * A field `@check`'s SQL as the policy language's AST, for a reader holding the
 * record rather than the table (`FJS-D1046`). `null` where the expression is
 * outside the subset, names a column the client is not sent, or compares two
 * kinds of value: SQLite would apply an affinity the evaluator does not have,
 * and a form that disagreed with the CHECK would hide a box somebody needs.
 *
 * @param {any} field   the field the `@check` is declared on
 * @param {any} model
 * @param {any} schema
 * @returns {any}
 */
export function checkPredicate(field, model, schema) {
  const expr = field.attributes.find((/** @type {any} */ a) => a.kind === 'check')?.expr
  if (!expr) return null
  const kinds = new Map(model.fields.map((/** @type {any} */ f) =>
    [f.name, columnKind(f, schema) ?? (f === field ? 'opaque' : null)]))
  const refuse = () => { throw new Error('server only') }

  /** @type {(n: any) => any} the node, and what kind of value it answers */
  const walk = (n) => {
    const num = (/** @type {any} */ node) => ({ node, kind: 'num' })
    /** @type {(a: any) => any} */
    const operand = (a) => { const v = walk(a); return v.kind === 'num' ? v.node : refuse() }
    switch (n.t) {
      case 'num': return num({ type: 'literal', value: n.v })
      case 'str': return { node: { type: 'literal', value: n.v }, kind: 'text' }
      case 'col': {
        const kind = kinds.get(n.name)
        return kind ? { node: { type: 'field', name: n.name }, kind } : refuse()
      }
      case 'neg':
        return num(n.a.t === 'num'
          ? { type: 'literal', value: -n.a.v }
          : { type: 'arith', op: '-', left: { type: 'literal', value: 0 }, right: operand(n.a) })
      case 'bin':
        // SQLite's `/` truncates two integers and the language has no such word.
        if (n.op === '/') return refuse()
        return num({ type: 'arith', op: n.op, left: operand(n.a), right: operand(n.b) })
      case 'cmp': {
        const l = walk(n.a), r = walk(n.b)
        if (l.kind !== r.kind || l.kind === 'opaque') return refuse()
        const op = n.op === '=' ? '==' : n.op === '<>' ? '!=' : n.op
        return num({ type: 'compare', op, left: l.node, right: r.node })
      }
      case 'isnull':
        return num({ type: 'compare', op: n.not ? '!=' : '==', left: walk(n.a).node, right: { type: 'literal', value: null } })
      case 'in': {
        const l = walk(n.a), items = n.list.map(walk)
        if (l.kind === 'opaque' || items.some((/** @type {any} */ i) => i.kind !== l.kind || i.node.type !== 'literal')) return refuse()
        const node = { type: 'compare', op: 'in', left: l.node, right: { type: 'list', items: items.map((/** @type {any} */ i) => i.node.value) } }
        return num(n.not ? { type: 'not', expr: node } : node)
      }
      case 'not': return num({ type: 'not', expr: operand(n.a) })
      case 'and': case 'or': return num({ type: n.t, left: operand(n.a), right: operand(n.b) })
    }
    // A bare NULL: `x = NULL` is UNKNOWN in SQL and *is absent* in this language.
    return refuse()
  }

  try { return walk(parseSql(expr)).node } catch { return null }  // outside the grammar this reads: null says so
}

function sqlCompare(/** @type {any} */ a, /** @type {any} */ b) {
  const na = typeof a === 'number', nb = typeof b === 'number'
  if (na && nb) return a < b ? -1 : a > b ? 1 : 0
  if (na) return -1          // SQLite orders every number before every text
  if (nb) return 1
  const x = String(a), y = String(b)
  return x < y ? -1 : x > y ? 1 : 0
}

/**
 * @param {any} n
 * @param {any} row
 * @returns {any}
 */
export function evalSql(n, row) {
  const T = (/** @type {any} */ v) => v != null && v !== 0
  switch (n.t) {
    case 'num':  return n.v
    case 'str':  return n.v
    case 'null': return null
    case 'col': {
      const v = row[n.name]
      if (v === undefined || v === null) return null
      if (typeof v === 'boolean') return v ? 1 : 0
      // A Json column is stored as text, so a filled one is not NULL.
      if (typeof v === 'object') return JSON.stringify(v)
      return v
    }
    case 'neg': { const v = evalSql(n.a, row); return v == null ? null : -Number(v) }
    case 'bin': {
      const a = evalSql(n.a, row), b = evalSql(n.b, row)
      if (a == null || b == null) return null
      const x = Number(a), y = Number(b)
      if (Number.isNaN(x) || Number.isNaN(y)) return null
      const ints = Number.isInteger(x) && Number.isInteger(y)
      switch (n.op) {
        case '+': return x + y
        case '-': return x - y
        case '*': return x * y
        case '/': return y === 0 ? null : ints ? Math.trunc(x / y) : x / y
      }
      return null
    }
    case 'cmp': {
      const a = evalSql(n.a, row), b = evalSql(n.b, row)
      if (a == null || b == null) return null
      const c = sqlCompare(a, b)
      switch (n.op) {
        case '=':  return c === 0 ? 1 : 0
        case '<>': case '!=': return c !== 0 ? 1 : 0
        case '<':  return c < 0 ? 1 : 0
        case '<=': return c <= 0 ? 1 : 0
        case '>':  return c > 0 ? 1 : 0
        case '>=': return c >= 0 ? 1 : 0
      }
      return null
    }
    case 'isnull': { const v = evalSql(n.a, row); return (v == null) !== n.not ? 1 : 0 }
    case 'in': {
      const v = evalSql(n.a, row)
      if (v == null) return null
      let hit = false, sawNull = false
      for (const item of n.list) {
        const x = evalSql(item, row)
        if (x == null) sawNull = true
        else if (sqlCompare(v, x) === 0) hit = true
      }
      const r = hit ? 1 : sawNull ? null : 0
      return n.not && r != null ? 1 - r : r
    }
    case 'not': { const v = evalSql(n.a, row); return v == null ? null : T(v) ? 0 : 1 }
    case 'and': {
      const a = evalSql(n.a, row), b = evalSql(n.b, row)
      if ((a != null && !T(a)) || (b != null && !T(b))) return 0
      return a == null || b == null ? null : 1
    }
    case 'or': {
      const a = evalSql(n.a, row), b = evalSql(n.b, row)
      if (T(a) || T(b)) return 1
      return a == null || b == null ? null : 0
    }
  }
  return null
}
