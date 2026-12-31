// src/policy.js — Row-level access policy engine
//
// Implements @@allow / @@deny schema-defined policies.
// Policies are compiled from their AST into SQL WHERE fragments at query time
// (so auth() and now() resolve against the live request context).
//
// ─── Semantics ────────────────────────────────────────────────────────────────
//
//   Default: no restriction (if no @@allow rules exist for an operation)
//   @@allow: once any @@allow exists for an op, default becomes DENY
//   @@deny:  always overrides @@allow (explicit deny wins)
//   Combined filter: (A1 OR A2 OR ...) AND NOT D1 AND NOT D2
//
//   asSystem() → complete bypass of all policies
//
// ─── Per-operation enforcement ────────────────────────────────────────────────
//
//   read        → WHERE injection on SELECT
//   create      → JS pre-check against data before INSERT
//   update      → WHERE injection on UPDATE query
//   post-update → post-write check inside transaction; rollback if denied
//   delete      → WHERE injection on DELETE query
//
// ─── check(field, op?) ───────────────────────────────────────────────────────
//
//   Delegates to a to-one related model's policy via EXISTS subquery.
//   Cycle-safe: visited set prevents infinite recursion.

import { AccessDeniedError }   from './plugin.js'
import { tenantAdmission }     from './tenancy.js'
import { modelToTableName, sqlType, columnMapFor, isStoredField, columnCollation } from './ddl.js'
import { sqlFragment, inList, pairsOn, quoteIdent } from './query.js'
import { comparisonEncoderFor } from './encryption.js'
import { ValidationError }     from './validate.js'
import { DERIVED_NOW_ARG, rawClause, sqliteShiftModifier }  from './query.js'
// The evaluator itself. It was here, and a condition cannot cross to a browser
// as a value — so the pure half moved below the dependency graph (`FJS-D26`)
// and litestone became one of its two callers. A MOVE and not a third
// compilation: `compileSql` below and this are still the two halves an oracle
// holds together (`verifyRowPolicies`, `test/policy-interpreters.test.ts`), and
// the browser runs these same bytes.
import { evaluate as evalPredicate, truth, shiftInstant, compare, and3, or3, not3 } from '@frontierjs/toolbelt/predicate'
import { STANDING_FIELDS, isDelegated } from '@frontierjs/toolbelt/gate'
import { standingCtxs } from './delegation.js'

// ─── Debug logger ─────────────────────────────────────────────────────────────
// policyDebug: true     — logs SQL filters + denials
// policyDebug: 'verbose' — also logs passes + asSystem bypasses

function plog(ctx, op, model, msg, extra = '') {
  if (!ctx.policyDebug) return
  const tag = `[36m[litestone:policy][0m`
  console.log(`${tag} ${op.padEnd(12)} "${model}"  ${msg}${extra ? `  ${extra}` : ''}`)
}

// ─── Policy expression → source text ──────────────────────────────────────────
//
// Round-trips a parsed `@@allow`/`@@deny` condition back to the syntax it was
// written in. The snapshot has to show the predicate itself: a policy compiles
// silently into the WHERE clause, so "which rows" is invisible everywhere else.

const PREC = { ternary: 0, or: 1, and: 2, not: 3, compare: 4 }
const prec = (node) => node?.type === 'arith' ? (node.op === '*' ? 6 : 5) : PREC[node?.type] ?? 7

// The model a node's `rel` hangs off: this one, or the end of its to-one hops.
// Null when a hop does not resolve, which startup refuses by name.
function homeOf(relations, modelName, node) {
  const relsOf = typeof relations === 'function' ? relations : (m) => relations?.[m]
  let home = modelName
  for (const hop of node.via ?? []) {
    const rel = relsOf(home)?.[hop]
    if (rel?.kind !== 'belongsTo') return null
    home = rel.targetModel
  }
  return home
}

// A path's or some's relations as written — `phoneNumber.org.members`.
const relPath = (n) => n.via ? `${n.via.join('.')}.${n.rel}` : n.rel

// `rel.every(c)` and `rel.none(c)` are a `some` node carrying the word
// (`FJS-D566`), compiled as the `where`'s own: none is NOT EXISTS, every is
// NOT EXISTS of a child where the condition is not TRUE, so a child whose
// condition is NULL fails `every`. Over no children both are true.
const quantifierOf = (n) => n.quantifier ?? 'some'
function quantified(node, scope, cond) {
  switch (quantifierOf(node)) {
    case 'every': return `NOT EXISTS (SELECT 1 FROM ${scope} AND (${cond}) IS NOT TRUE)`
    case 'none':  return `NOT EXISTS (SELECT 1 FROM ${scope} AND (${cond}))`
    default:      return `EXISTS (SELECT 1 FROM ${scope} AND (${cond}))`
  }
}

export function policyExprToString(node) {
  if (!node) return '?'

  const child = (n) => (prec(n) < prec(node) ? `(${policyExprToString(n)})` : policyExprToString(n))

  switch (node.type) {
    case 'or':      return `${child(node.left)} || ${child(node.right)}`
    case 'and':     return `${child(node.left)} && ${child(node.right)}`
    // A compare binds tighter than `!` in the grammar, so `!a == b` parses as
    // not(compare). The parens are added back for the reader and re-parse the same.
    case 'not':     return node.expr?.type === 'compare'
      ? `!(${policyExprToString(node.expr)})`
      : `!${child(node.expr)}`
    case 'compare': return `${child(node.left)} ${node.op} ${child(node.right)}`
    // Left-associative, so an equal-precedence RIGHT operand keeps its parens:
    // `a - (b - c)` is not `a - b - c`.
    case 'arith':   return `${child(node.left)} ${node.op} ${prec(node.right) <= prec(node) ? `(${policyExprToString(node.right)})` : policyExprToString(node.right)}`
    case 'round':   return `round(${policyExprToString(node.expr)})`
    // Loosest binding, so every operand that is itself a ternary needs no
    // parens on the right and does on the left — `prec` handles it.
    case 'ternary': return `${child(node.cond)} ? ${policyExprToString(node.then)} : ${policyExprToString(node.else)}`
    case 'auth':    return node.field ? `auth().${node.field}` : 'auth()'
    case 'now':     return 'now()'
    case 'shift':   return `now() ${node.sign > 0 ? '+' : '-'} ${node.value}${node.unit}`
    // The generated delegation asks the parent's TENANCY and nothing else, and
    // printing it as `check(rel, 'read')` would claim the parent's whole read
    // rule — the conflation FJS-1319 was. It has no source spelling.
    case 'check':   return node.tenancy ? `check(${node.field}, tenancy)`
      : node.operation ? `check(${node.field}, '${node.operation}')` : `check(${node.field})`
    case 'field':   return node.name
    case 'path':    return `${relPath(node)}.${node.name}`
    case 'some':    return `${relPath(node)}.${quantifierOf(node)}(${policyExprToString(node.where)})`
    case 'this':    return `this.${node.name}`
    case 'list':    return `[${node.items.map(v => typeof v === 'string' ? `'${v}'` : String(v)).join(', ')}]`
    case 'literal': {
      const v = node.value
      if (v === null)              return 'null'
      if (typeof v === 'string')   return `'${v}'`
      return String(v)
    }
    default:        return `<${node.type}>`
  }
}

// ─── Build policy map ─────────────────────────────────────────────────────────
// { modelName: { 'read': { allows: [expr,...], denies: [expr,...] }, ... } }

const _ALL_OPS = ['read', 'create', 'update', 'postUpdate', 'delete']

// ─── What a claim is, decided at startup ─────────────────────────────────────
//
// A row identifier is refused by name; `auth().x` resolved against nothing, so
// a typo parsed clean, built clean, and then failed in OPPOSITE directions in
// the two interpreters — the SQL half's `NOT (NULL = 1)` excludes EVERYONE, the
// JS half's `null === true` excludes NO ONE. One misspelling is a lockout on
// read and an open door on create, and neither reads as a mistake (`FJS-666`).
//
// The set has five sources:
//
//   the fixed ten      names this package itself reads, so no app spells them:
//                      `id` (`auth()` bare IS the id), `capabilities` (the
//                      grid, `FJS-D151`), `userType` (the caller's kind), the six `FrontierGateGetLevel` grades
//                      a caller by — `role`, `isAdmin`, `isOwner`,
//                      `isSystemAdmin`, `verifiedAt`, `activatedAt`
//                      (`src/plugins/gate.js`) — and `level`, the grade itself,
//                      which is on no principal (`claimValue`). A standing is
//                      not a column: an app whose ladder tops out at `isAdmin`
//                      has no such field on `User` and auth puts it on the session
//   the @@auth model   whatever an app puts on the session out of its own
//                      principal row — `isStaff`, `role`
//   tenancy { claim }  the tenant claim, and the admission claim beside it
//   claim <name>       a claim resolved PER REQUEST, which is on no row — a cart
//                      token, an impersonation — or, with `from`, on a row
//                      pointing at the caller (`FJS-D359`)
//   claims: [...]      the same statement in code, for a schema the app does
//                      not own
//
// It only grades when there IS a set — a schema declaring no `@@auth` and
// no `claim`, and an app passing no `claims`, have said nothing to compare against, and inventing a
// floor there would refuse `auth().isStaff` on every app in the world. That
// silence is announced once rather than assumed.

const FRAMEWORK_CLAIMS = [
  'id', 'capabilities',
  // The caller's KIND — `user`, `bot`, `peer`, `service` (`FJS-D1198`). The
  // ladder grades a machine principal like a person, so this is the one name a
  // rule can tell them apart by (`FJS-D2228`); a row may not decide it.
  'userType',
  // The standing `FrontierGateGetLevel` reads, named by the kit beside the
  // grader. Taken from the kit and not from the plugin because the plugin is
  // optional and this list is about what a schema may NAME, not what is installed.
  ...STANDING_FIELDS,
  // The gate's grade for the model the rule belongs to — `claimValue` below.
  'level',
]

// ─── The claim no principal carries ──────────────────────────────────────────
//
// `auth().level` is the standing the gate grades this caller at for THIS model —
// `getLevel(auth, model)` through the plugin's own cache, so a policy and a
// `@@gate` cannot disagree about who an administrator is (`FJS-D296`). It is not
// a property of the principal: the app's resolver derives it, per model, which
// is why both compilers ask here rather than reading `ctx.auth`. Without a gate
// resolver there is no level, and a schema naming one installs the gate for
// that reason (`client.js`).
export function claimValue(ctx, field, modelName) {
  if (isDelegated(ctx.auth)) throw undividedError()
  if (field == null)     return ctx.auth?.id ?? null
  if (field === 'level') return typeof ctx.levelFor === 'function' ? ctx.levelFor(modelName, ctx) : null
  return ctx.auth?.[field] ?? null
}

// A caller with a delegate is graded as two (`standingCtxs`), and an evaluation
// that skipped the split would answer for the person alone.
const undividedError = () => new Error(
  'policy: a delegated principal reached a policy evaluation that did not split it — grade it through standingCtxs()')

export function buildClaimSet(schema, declared = null) {
  const names     = new Map()
  const authModel = schema?.models?.find(m => (m.attributes ?? []).some(a => a.kind === 'auth')) ?? null
  const tenantClaim = schema?.tenancy?.claim ?? null
  // A claim on no row, named by the schema itself. This is the one source a
  // tool that only has the file can read: `fli studio` and `litestone repl`
  // open a client off schema.lite and cannot see the app's createClient call,
  // so before this every such tool refused a schema naming one (`FJS-772`).
  const schemaClaims = schema?.claims ?? []

  // A column named `level` on the principal's model and the gate's grade would
  // be one spelling for two values, and the policy would read the grade while
  // its author meant the column.
  if (authModel?.fields?.some(f => f.name === 'level') && authClaimsUsed(schema).has('level'))
    throw new Error(
      `@@auth ${authModel.name} declares a field named 'level', and a policy reads auth().level — ` +
      `which is the level the gate grades the caller at, not that column. Rename the field.`)

  // A claim read off a row replaces whatever the principal already carried
  // under that name, so one of the framework's would let a row decide who the
  // caller is or how they are graded.
  for (const n of Object.keys(schema?.claimSources ?? {}))
    if (FRAMEWORK_CLAIMS.includes(n) || n === 'userId')
      throw new Error(
        `claim ${n} from ${schema.claimSources[n].model}(…): '${n}' is the framework's — ` +
        `it says who the caller is or how they are graded, and a row may not decide that. Choose another name.`)

  for (const n of FRAMEWORK_CLAIMS) names.set(n, 'the framework')
  if (authModel) for (const f of authModel.fields ?? []) names.set(f.name, `@@auth ${authModel.name}`)
  if (tenantClaim) { names.set(tenantClaim, 'tenancy'); names.set(tenantAdmission(tenantClaim), 'tenancy') }
  for (const n of schemaClaims) names.set(n, 'claim')
  if (Array.isArray(declared)) for (const n of declared) names.set(n, 'declared')

  return {
    // Nothing to compare against unless the app said something. `claims: []` is
    // a statement — the principal carries the framework's names and nothing else —
    // where absent is silence, so the empty array is deliberately not falsy here.
    active: !!authModel || schemaClaims.length > 0 || Array.isArray(declared),
    names,
    has:    (n) => names.has(n),
    list:   () => [...names].map(([n, src]) => (src === 'the framework' ? n : `${n} (${src})`)).sort(),
  }
}

// Every `auth().x` a schema names, WITH the rule that names it.
//
// The notice an inactive set owes needs the names alone; a reader being shown
// which claims are graded needs to know where to look, and *the schema names an
// ungraded claim* is not actionable without it. One walk, because two would
// disagree about a node kind the day the expression grammar grows one.
export function authClaimSites(schema) {
  const sites = []
  // The generated tenant deny names the admission twin; a notice listing it
  // would be about a claim the app never wrote.
  const twin  = schema?.tenancy?.claim ? tenantAdmission(schema.tenancy.claim) : null
  const walk = (n, at) => {
    if (!n || typeof n !== 'object') return
    if (n.type === 'auth' && n.field && n.field !== twin) sites.push({ name: n.field, ...at })
    for (const k of ['left', 'right', 'expr', 'cond', 'then', 'else', 'where']) if (n[k]) walk(n[k], at)
  }
  for (const model of schema?.models ?? []) {
    for (const a of model.attributes ?? [])
      if (a.kind === 'allow' || a.kind === 'deny' || a.kind === 'scope')
        walk(a.expr, { model: model.name, kind: a.kind, op: a.operation ?? a.name ?? null, field: null })
    for (const f of model.fields ?? [])
      for (const a of f.attributes ?? []) {
        if (a.kind === 'fieldAllow')
          walk(a.expr, { model: model.name, kind: 'fieldAllow', op: a.operation ?? null, field: f.name })
        // A generated default stamps the tenancy claim, which the app named in
        // its `tenancy { }` block rather than here.
        const claim = stampedClaim(a)
        if (claim)
          sites.push({ name: claim, model: model.name, kind: a.kind, op: null, field: f.name })
      }
  }
  return sites
}

// The claim a hand-written `@default(auth().x)`, `@createdBy(auth().x)` or
// `@updatedBy(auth().x)` stamps. A bare `auth()` or a bare stamp names none.
function stampedClaim(a) {
  if (a.kind === 'createdBy' || a.kind === 'updatedBy') return a.explicit ? a.authField : null
  if (a.kind !== 'default' || a.generated) return null
  return a.value?.kind === 'call' && a.value.fn === 'auth' ? (a.value.field ?? null) : null
}

// Every `auth().x` a schema names, for the one-line notice an inactive set owes.
export function authClaimsUsed(schema) {
  return new Set(authClaimSites(schema).map(s => s.name))
}

// ─── `in` is checked against the schema, once, at startup ─────────────────────
//
// A policy compiles into a WHERE, so a wrong one is an empty screen with a 200
// rather than an error — the failure mode `@@allow` has by design. Everything
// decidable from the schema is therefore decided here, where the answer is a
// refusal naming the model and the expression, and not on a query nobody has
// run yet.
const VIRTUAL_KINDS = ['from', 'computed', 'derived', 'transient', 'edge']

// What a field with no column is, for the refusal — null when it has one. A
// view's fields carry no attributes, and every one of them is a column.
function noColumn(f) {
  if (!f.attributes) return null
  if (isStoredField(f)) return null
  const kind = VIRTUAL_KINDS.find(k => f.attributes.some(a => a.kind === k))
  return kind ? '@' + kind : 'not a stored column'
}

// A numeric `@from` is a value SQLite computes from the child rows, so a policy
// reads it through its own subquery (`FJS-D2240`). A picked row is a row of
// another model, and a to-one column is a parent's, so neither is one.
const FROM_AGGREGATES = new Set(['count', 'sum', 'avg', 'min', 'max', 'exists'])
const fromOp = (f) => f?.attributes?.find(a => a.kind === 'from')?.op ?? null
const isFromAggregate = (f) => FROM_AGGREGATES.has(fromOp(f))

// The column a belongsTo relation's NAME stands for in a comparison
// (`owner == auth()`). A composite key has no one column, and comparing its
// first would grade the row by whichever row shares it (`FJS-2790`), so it is
// refused by name; a path (`owner.id`) or the column itself says which.
function relationColumn(rel, name, modelName) {
  if (rel?.kind !== 'belongsTo') return name
  if (rel.foreignKeys.length === 1) return rel.foreignKeys[0]
  throw new Error(
    `${modelName}: '${name}' relates over (${rel.foreignKeys.join(', ')}), so it is not one value to compare — ` +
    `name the column, or the related row's field as '${name}.<field>'`)
}

// `outer` is the model a `rel.some(…)` is declared on, while its condition is
// checked against the child: the model `this.col` names.
function checkExpr(model, expr, relationMap, what = '@@allow/@@deny', claims = null, schema = null, outer = null) {
  const known = (name) => {
    const rel = relationMap?.[model.name]?.[name]
    if (rel) { relationColumn(rel, name, model.name); return true }
    return model.fields.some(f => f.name === name)
  }

  // Every hop before `rel` is a to-one, or the chain is two answers deep with
  // no one row at the end of it.
  const viaHome = (n, say) => {
    let home = model.name
    for (const hop of n.via ?? []) {
      const rel = relationMap?.[home]?.[hop]
      if (!rel) notRelation(hop, home, say)
      if (rel.kind !== 'belongsTo')
        say(`'${hop}' is ${rel.kind} on ${home}, and a policy crosses only to-one (belongsTo) relations ` +
            `before its column or its '.some(…)'`)
      home = rel.targetModel
    }
    return home
  }
  const notRelation = (name, home, say) => {
    const rels = Object.keys(relationMap?.[home] ?? {}).sort()
    say(`'${name}' is not a relation on ${home === model.name ? 'this model' : home}` +
        (rels.length ? `. Relations: ${rels.join(', ')}` : ''))
  }

  // A path's target field, or null when there is no schema to reach it through.
  // Shared so the general walk and the `in` section cannot come to disagree
  // about what a hop resolves to — the same shape `fieldNamed` has one model
  // closer.
  const pathTarget = (n) => {
    const rel = relationMap?.[homeOf(relationMap, model.name, n)]?.[n.rel]
    if (rel?.kind !== 'belongsTo') return null
    const target = schema?.models?.find(m => m.name === rel.targetModel)
    return target ? { rel, target, field: target.fields.find(x => x.name === n.name) ?? null } : null
  }

  // A value the enum does not declare is one no row holds, so `==` admits
  // nobody and `!=` everybody — and a role renamed in the enum and missed in
  // one policy is exactly that (`FJS-4493`).
  const enumOf = (side) => {
    const f = side.type === 'field' ? model.fields.find(x => x.name === side.name)
            : side.type === 'path'  ? pathTarget(side)?.field
            : side.type === 'this'  ? outer?.fields.find(x => x.name === side.name)
            : null
    return f ? schema?.enums?.find(e => e.name === f.type?.name) ?? null : null
  }
  const literalsOf = (side) =>
    side.type === 'literal' ? [side.value] : side.type === 'list' ? side.items : []
  const strayEnumValue = (n) => {
    for (const [col, other] of [[n.left, n.right], [n.right, n.left]]) {
      const en = enumOf(col)
      if (!en) continue
      const members = en.values.map(v => v.name)
      const stray   = literalsOf(other).find(v => v !== null && !members.includes(v))
      if (stray !== undefined) throw new Error(
        `${model.name}: '${stray}' is not a value of enum ${en.name}, so '${policyExprToString(col)}' never ` +
        `holds it — declared: ${members.join(', ')} — in ${what} '${policyExprToString(expr)}'`)
    }
  }

  const walk = (n) => {
    if (!n || typeof n !== 'object') return
    if (n.type === 'or' || n.type === 'and') { walk(n.left); walk(n.right); return }
    if (n.type === 'not') { walk(n.expr); return }
    if (n.type === 'ternary') { walk(n.cond); walk(n.then); walk(n.else); return }
    if (n.type === 'round') { walk(n.expr); return }
    if (n.type === 'arith') {
      walk(n.left); walk(n.right)
      const why = nonNumeric(model, n, relationMap, schema)
      if (why) throw new Error(`${model.name}: ${why} — in ${what} '${policyExprToString(expr)}'`)
      return
    }
    // A bare name that is not a column reaches SQLite as `"nope" > 1`, which it
    // resolves as a STRING CONSTANT rather than failing — so the predicate is
    // answered by comparing two literals and the filter silently admits or
    // excludes everything. Same fallback as FJS-202, reached from the schema.
    if (n.type === 'field' && !known(n.name)) {
      const cols = model.fields.map(f => f.name).sort()
      throw new Error(
        `${model.name}: '${n.name}' is not a field on this model — in ${what} ` +
        `'${policyExprToString(expr)}'. Fields: ${cols.join(', ')}`)
    }
    // The same string-constant fallback for a field with no column: a SELECT
    // resolves `"adults"` to its alias and a COUNT or an UPDATE does not, so
    // `@@allow(update, adults > 0)` admitted every row to updateMany.
    if (n.type === 'field' && !relationMap?.[model.name]?.[n.name]) {
      const f = model.fields.find(x => x.name === n.name)
      if (isFromAggregate(f)) return
      if (fromOp(f) === 'first' || fromOp(f) === 'last') throw new Error(
        `${model.name}: '${n.name}' is @from(…, first/last) — a row of another model, not a value; a policy ` +
        `reads a count, sum, min, max or exists — in ${what} '${policyExprToString(expr)}'`)
      const none = f && noColumn(f)
      if (none) throw new Error(
        `${model.name}: '${n.name}' is ${none}, so there is no column to compare — ` +
        `in ${what} '${policyExprToString(expr)}'`)
    }
    // A column of the row a `rel.some(…)` is declared on (`FJS-D1027`), which the
    // EXISTS reads off the outer table. Refused on the same grounds a path's
    // column is: no column, or one holding an encoding the child's value is not.
    if (n.type === 'this') {
      const say = (msg) => { throw new Error(
        `${model.name}: ${msg} — in ${what} '${policyExprToString(expr)}'`) }
      if (!outer) say(`'this.${n.name}' names the row a rule is declared on, and only inside a 'rel.some(…)'`)
      const rel = relationMap?.[outer.name]?.[n.name]
      const col = relationColumn(rel, n.name, outer.name)
      const f   = outer.fields.find(x => x.name === col)
      if (!f) say(`'${n.name}' is not a field on ${outer.name} — reached as 'this.${n.name}'. ` +
                  `Fields: ${outer.fields.map(x => x.name).sort().join(', ')}`)
      const none = (rel && rel.kind !== 'belongsTo') ? 'a to-many relation' : noColumn(f)
      if (none) say(`'this.${n.name}' is ${none} on ${outer.name}, so there is no column to correlate on`)
      if (isFromAggregate(f)) say(`'this.${n.name}' is @from on ${outer.name}; a 'rel.some(…)' compares a stored column`)
      for (const kind of ['encrypted', 'hashed', 'secret'])
        if (f.attributes?.some(a => a.kind === kind))
          say(`'this.${n.name}' is @${kind} on ${outer.name}, so the column holds an encoding ` +
              `rather than the value — a comparison against it would match nothing`)
      return
    }
    // Up to two hops across relations (`FJS-D1027`). Everything
    // refused here is a case whose alternative is a SILENT wrong answer rather
    // than an error: a bad predicate does not throw, it filters, and a filter
    // that admits too much looks exactly like one doing its job.
    if (n.type === 'path') {
      const say = (msg) => { throw new Error(
        `${model.name}: ${msg} — in ${what} '${policyExprToString(expr)}'`) }
      const home = viaHome(n, say)
      const rel  = relationMap?.[home]?.[n.rel]

      if (!rel && n.rel === 'this')
        say(`'this.${n.name}' names the row a rule is declared on from inside a 'rel.some(…)'. ` +
            `Here that row is the one being tested — write '${n.name}'`)
      if (!rel) notRelation(n.rel, home, say)
      // The same refusal `check()` makes, in the same words, so the two ways of
      // crossing a relation cannot come to accept different sets. A to-many
      // would be *does ANY child match*, which is a different question with its
      // own spelling, `.some(…)` (`FJS-D566`).
      if (rel.kind !== 'belongsTo')
        say(`'${n.rel}' is ${rel.kind}, and a policy path crosses a to-one (belongsTo) relation. ` +
            `Whether any child matches is written '${n.rel}.some(…)'`)

      const target = schema?.models?.find(m => m.name === rel.targetModel)
      // No schema is a caller validating outside a client; the relation check
      // above is all that can be asked there.
      if (target) {
        const f = target.fields.find(x => x.name === n.name)
        if (!f) {
          const cols = target.fields.map(x => x.name).sort()
          say(`'${n.name}' is not a field on ${rel.targetModel} — reached as '${relPath(n)}.${n.name}'. ` +
              `Fields: ${cols.join(', ')}`)
        }
        const none = noColumn(f)
        if (none) say(`'${relPath(n)}.${n.name}' is ${none} on ${rel.targetModel}, so there is no column to correlate on`)
        // A crossed encoded column would compare ciphertext against the
        // plaintext operand and match nothing — an empty screen with a 200,
        // which is this feature's own failure mode arriving through the fix
        // for it. `encodedCompare` encodes the operand for a LOCAL column and
        // has no counterpart across a hop.
        for (const kind of ['encrypted', 'hashed', 'secret'])
          if (f.attributes?.some(a => a.kind === kind))
            say(`'${relPath(n)}.${n.name}' is @${kind} on ${rel.targetModel}, so the column holds an ` +
                `encoding rather than the value — a comparison across the hop would match nothing`)
      }
      return
    }
    // Any row of a to-many relation (`FJS-D566`). The condition is about the
    // RELATED model, so it is checked as a policy on that model — every refusal
    // above, made against the field list the names actually belong to.
    if (n.type === 'some') {
      const say = (msg) => { throw new Error(
        `${model.name}: ${msg} — in ${what} '${policyExprToString(expr)}'`) }
      const home = viaHome(n, say)
      const rel  = relationMap?.[home]?.[n.rel]
      if (!rel) notRelation(n.rel, home, say)
      if (rel.kind === 'belongsTo')
        say(`'${relPath(n)}' is a to-one (belongsTo) relation, so there is one row and no 'some' to ask — ` +
            `read its column as '${relPath(n)}.<column>'`)
      // The join table is a second hop, which the bound refuses everywhere else.
      if (rel.kind !== 'hasMany')
        say(`'${n.rel}' is ${rel.kind}, and '.some()' crosses a to-many relation by its foreign key. ` +
            `Declare the join model and test it: '<joinRelation>.some(…)'`)
      const target = schema?.models?.find(m => m.name === rel.targetModel)
      if (target)
        checkExpr(target, n.where, relationMap, `${model.name}.${relPath(n)}.some(…) in ${what}`, claims, schema, model)
      return
    }
    // The same sentence about the OTHER side of the comparison. An absent claim
    // is `NULL` to the SQL compiler and `null` to the evaluator, and the two
    // read that opposite ways, so a misspelling is silently enforced backwards
    // depending on which verb asked (`FJS-666`).
    if (n.type === 'auth' && n.field && claims?.active && !claims.has(n.field)) {
      throw new Error(
        `${model.name}: '${n.field}' is not a claim the principal carries — in ${what} ` +
        `'${policyExprToString(expr)}'.\n` +
        `  Claims: ${claims.list().join(', ')}\n` +
        `  A claim that is on no row is declared in the schema — a top-level ` +
        `\`claim ${n.field}\`. The app still resolves the VALUE per request.`)
    }
    if (n.type !== 'compare') return
    walk(n.left); walk(n.right)
    strayEnumValue(n)
    // `encodedCompare` encodes a value the policy holds; a parent's column is
    // not one, and `scalarOperand` binds the left of an 'in' as one, so the
    // parent's column there would bind null.
    const parent = n.left.type === 'this' ? n.left : n.right.type === 'this' ? n.right : null
    if (parent) {
      const other = parent === n.left ? n.right : n.left
      const f     = other.type === 'field' && model.fields.find(x => x.name === other.name)
      for (const kind of ['encrypted', 'hashed', 'secret'])
        if (f?.attributes?.some(a => a.kind === kind)) throw new Error(
          `${model.name}: '${other.name}' is @${kind}, and 'this.${parent.name}' is a column rather than a ` +
          `value the policy can encode — in ${what} '${policyExprToString(expr)}'`)
      if (n.op === 'in' && parent === n.left && n.right.type === 'field') throw new Error(
        `${model.name}: 'this.${parent.name} in ${n.right.name}' asks a column of one row about a list on ` +
        `another, and 'in' against an array column takes a value the CALLER has on the left — in ${what} ` +
        `'${policyExprToString(expr)}'`)
    }
    if (n.op !== 'in') return

    const say = (msg) => { throw new Error(`${model.name}: ${msg} — in @@allow/@@deny '${policyExprToString(n)}'`) }
    const fieldNamed = (name) => {
      const col = relationColumn(relationMap?.[model.name]?.[name], name, model.name)
      return model.fields.find(f => f.name === col) ?? null
    }

    // Right: the list.
    if (n.right.type === 'field') {
      const f = fieldNamed(n.right.name)
      if (!f) say(`'${n.right.name}' is not a field on this model`)
      // The swap is only worth suggesting when the other side really is a list;
      // proposing `name in auth().id` would be a second wrong expression.
      if (!f.type?.array)
        say(`'${n.right.name}' is not an array field, and 'in' takes the list on the RIGHT` +
            (fieldNamed(n.left.name)?.type?.array
              ? `. Did you mean '${policyExprToString(n.right)} in ${policyExprToString(n.left)}'?`
              : ``))
      // json_each reads the stored document; an encoded column stores something
      // that is not the value, so a member would have to be encoded the same
      // way per element, which nothing does.
      for (const kind of ['encrypted', 'hashed', 'secret'])
        if (f.attributes?.some(a => a.kind === kind))
          say(`'${n.right.name}' is @${kind}, so the column holds an encoding rather than its members`)
    } else if (n.right.type === 'path') {
      // The list one hop away. Every refusal the local branch above makes,
      // made here too — `json_each` reads whatever the subquery hands it and
      // is as indifferent to a scalar column as it is locally.
      const t = pathTarget(n.right)
      if (t && !t.field) say(`'${n.right.name}' is not a field on ${t.rel.targetModel} — reached as '${n.right.rel}.${n.right.name}'`)
      if (t?.field && !t.field.type?.array)
        say(`'${n.right.rel}.${n.right.name}' is not an array field, and 'in' takes the list on the RIGHT`)
    } else if (n.right.type !== 'list' && n.right.type !== 'auth') {
      say(`the right side of 'in' must be a list — an array field, auth().something, or a literal like ['draft', 'review']`)
    }

    // Left: one value. A column on the row cannot be one, because json_each is
    // already reading a column of that same row.
    if (n.left.type === 'field') {
      const f = fieldNamed(n.left.name)
      if (!f) say(`'${n.left.name}' is not a field on this model`)
      if (f.type?.array)
        say(`'${n.left.name}' is an array field, and 'in' asks whether ONE value is in a list. ` +
            `Overlap between two lists is not expressible yet`)
      if (n.right.type === 'field')
        say(`both sides name a column on this model. 'in' compares a value the CALLER has ` +
            `against a list on the row — put auth().something on the left`)
      // `scalarOperand` binds the left side as one value, and an aggregate has
      // none until the row is read — it would bind null.
      if (n.right.type === 'path' && isFromAggregate(f))
        say(`'${n.left.name}' is @from, computed from the row, and the list is across a relation. ` +
            `'in' against a related array takes a value the CALLER has on the left`)
    } else if (n.left.type === 'path') {
      const t = pathTarget(n.left)
      if (t?.field?.type?.array)
        say(`'${n.left.rel}.${n.left.name}' is an array field, and 'in' asks whether ONE value is in a list. ` +
            `Overlap between two lists is not expressible yet`)
      // A crossed value against a LOCAL array column would need the subquery as
      // json_each's needle, and `scalarOperand` reduces the left side to one
      // bound value — so it would compile to a comparison against null and
      // filter everything out in silence.
      if (n.right.type === 'field')
        say(`'${n.left.rel}.${n.left.name}' crosses a relation and the list is a column on this row. ` +
            `Put the value the CALLER has on the left — 'auth().something in ${n.right.name}'`)
    } else if (n.left.type === 'list') {
      say(`a list cannot be the left side of 'in'`)
    } else if ((n.left.type === 'arith' || n.left.type === 'round') && (n.right.type === 'field' || n.right.type === 'path')) {
      // `scalarOperand` binds the left side as one value, and a sum over the
      // row's columns has none until the row is read — it would bind null.
      say(`'${policyExprToString(n.left)}' is computed from the row and the list is a column. ` +
          `'in' against an array column takes a value the CALLER has on the left`)
    }
  }
  walk(expr)
}

// ─── arithmetic's operands ────────────────────────────────────────────────────
//
// The grammar refuses what can never be a number; a column is one only by its
// declared type. SQLite answers the rest regardless — `'abc' * 2` is 0 and a
// Boolean is 0 or 1 — so a String in a sum is a predicate that filters by
// accident, and an encoded column multiplies its ciphertext.
const NUMERIC_TYPES = new Set(['Int', 'Float'])

function nonNumeric(model, node, relationMap = null, schema = null) {
  const columnWhy = (f, said) => {
    if (!f) return null
    if (f.type?.kind === 'relation') return `'${said}' is a relation, not a number`
    for (const kind of ['encrypted', 'hashed', 'secret'])
      if (f.attributes?.some(a => a.kind === kind))
        return `'${said}' is @${kind}, so the column holds an encoding rather than the number`
    if (f.type?.array || !NUMERIC_TYPES.has(f.type?.name))
      return `'${said}' is ${f.type?.name}${f.type?.array ? '[]' : ''}, and ${node.op ?? 'round()'} takes Int or Float operands`
    return null
  }
  const why = (n) => {
    if (!n || typeof n !== 'object') return null
    if (n.type === 'field') return columnWhy(model.fields.find(x => x.name === n.name), n.name)
    if (n.type === 'path') {
      const rel = relationMap?.[homeOf(relationMap, model.name, n)]?.[n.rel]
      const target = rel && schema?.models?.find(m => m.name === rel.targetModel)
      return columnWhy(target?.fields.find(x => x.name === n.name), `${relPath(n)}.${n.name}`)
    }
    if (n.type === 'ternary') return why(n.then) ?? why(n.else)
    return null
  }
  return node.type === 'round' ? why(node.expr) : why(node.left) ?? why(node.right)
}

// ─── @derived ─────────────────────────────────────────────────────────────────
//
// The same expression language compiled to a STATIC SQL expression — no
// context, no parameters — because a derived field is a column of the SELECT
// built once at startup, the way an `@from` subquery is. That is what lets it
// ride `@from`'s seam and reach all six SELECT-building sites, the WHERE
// substitution and the ORDER BY without new plumbing.
//
// Static is also what makes the tiers crisp. `now()` is allowed and emits
// SQLite's own clock, which SQLite fixes for the duration of a statement, so
// every occurrence is one instant. `auth()` and `check()` are NOT: both are
// per-request, and a column whose value differs by who is reading it is not a
// fact about the row. That shape is what `@@scope` and `@@allow` are for, and
// the refusal says so.

// A derived field is two-valued where a policy is three-valued (FJS-2614). The
// read coerces a Boolean's NULL to false, so a comparison over a null column
// left UNKNOWN made a row that reads false match neither `false` nor `true`,
// and `!` kept it UNKNOWN. `==`/`!=` are IS/IS NOT, so `a != b` is `!(a == b)`;
// an ordering over a null answers false. The policy compiler keeps UNKNOWN,
// which `@@deny` depends on.
const DERIVED_SQL_OPS = { '==': 'IS', '!=': 'IS NOT', '<': '<', '>': '>', '<=': '<=', '>=': '>=' }
const DERIVED_NULL_SAFE = new Set(['==', '!='])

// `now() + 2d` on the same clock `now()` reads.
function nowShifted(n) {
  return `strftime('%Y-%m-%dT%H:%M:%fZ',${DERIVED_NOW_ARG},'${sqliteShiftModifier(n)}')`
}

// A column is `%SELF%."name"`, the placeholder an @from subquery correlates on,
// so one entry serves an unaliased SELECT, a `t`-aliased one and a relation
// filter's alias alike. `fromOf(name)` answers an @from operand's own SQL in the
// same form, or a reason it is not a value (`FJS-D1364`).
export function compileDerived(model, fieldName, node, fromOf = () => null) {
  const bad = (msg) => {
    throw new Error(`${model.name}.${fieldName}: ${msg} — in @derived(${policyExprToString(node)})`)
  }
  // A nullable Boolean column under a connective is falsy, as the read shows it.
  const truth = (n) => n?.type === 'field' ? `COALESCE(${walk(n)}, 0)` : walk(n)
  const walk = (n) => {
    if (!n || typeof n !== 'object') bad('unsupported expression')
    switch (n.type) {
      case 'or':      return `(${truth(n.left)} OR ${truth(n.right)})`
      case 'and':     return `(${truth(n.left)} AND ${truth(n.right)})`
      case 'not':     return `(NOT ${truth(n.expr)})`
      case 'ternary': return `CASE WHEN ${walk(n.cond)} THEN ${walk(n.then)} ELSE ${walk(n.else)} END`
      case 'now':     return `strftime('%Y-%m-%dT%H:%M:%fZ',${DERIVED_NOW_ARG})`
      case 'shift':   return nowShifted(n)
      case 'arith':
      case 'round': {
        const sql = n.type === 'round' ? `round(${walk(n.expr)})` : `(${walk(n.left)} ${n.op} ${walk(n.right)})`
        const why = nonNumeric(model, n)
        if (why) bad(why)
        return sql
      }
      case 'field': {
        const f = model.fields.find(x => x.name === n.name)
        if (!f) bad(`'${n.name}' is not a field on this model`)
        if (f.attributes?.some(a => a.kind === 'computed'))
          bad(`'${n.name}' is @computed — a JS function over a row, which SQLite cannot see`)
        if (f.attributes?.some(a => a.kind === 'derived'))
          bad(`'${n.name}' is @derived — one derived field cannot read another yet`)
        if (f.attributes?.some(a => a.kind === 'transient'))
          bad(`'${n.name}' is @transient — the API accepts it and nothing stores it, so there is no column here`)
        // The SELECT emits this as a bare name, which SQLite cannot resolve
        // against a sibling alias and reads as a string literal, while a WHERE
        // resolves it — so the row and the filter disagree. And an aggregate
        // is recomputed under the caller's policy after the read, which a
        // value compiled into SQL would not be.
        if (f.attributes?.some(a => a.kind === 'from')) {
          const from = fromOf(n.name)
          if (typeof from === 'string') return from
          bad(from?.why ?? `'${n.name}' is @from — a read across a relation, with no column on this row`)
        }
        if (noColumn(f))
          bad(`'${n.name}' is not a stored column — relation and @edge fields have none`)
        return `%SELF%."${n.name}"`
      }
      case 'literal':
        if (n.value === null)  return 'NULL'
        if (n.value === true)  return '1'
        if (n.value === false) return '0'
        return typeof n.value === 'number' ? String(n.value) : `'${String(n.value).replace(/'/g, "''")}'`
      case 'compare': {
        // `x == null` is IS NULL, the same trap FJS-195 was: SQLite answers
        // NULL — never true — for `"col" = NULL`.
        if (n.right.type === 'literal' && n.right.value === null)
          return `(${walk(n.left)} IS ${n.op === '==' ? '' : 'NOT '}NULL)`
        if (n.left.type === 'literal' && n.left.value === null)
          return `(${walk(n.right)} IS ${n.op === '==' ? '' : 'NOT '}NULL)`
        if (n.op === 'in') {
          if (n.right.type === 'list')
            return `COALESCE((${walk(n.left)} IN (${n.right.items.map(v => walk({ type: 'literal', value: v })).join(', ')})), 0)`
          if (n.right.type === 'field')
            return `EXISTS (SELECT 1 FROM json_each(${walk(n.right)}) WHERE value = ${walk(n.left)})`
          bad(`the right side of 'in' must be an array field or a literal list`)
        }
        const cmp = `(${walk(n.left)} ${DERIVED_SQL_OPS[n.op]} ${walk(n.right)})`
        return DERIVED_NULL_SAFE.has(n.op) ? cmp : `COALESCE(${cmp}, 0)`
      }
      case 'auth':
        bad(`auth() is per-request and a @derived field is one value for the row, not one per reader. ` +
            `A per-caller predicate is @@scope(name, …), asked for as where: { $scope: 'name' }`)
        break
      case 'check':
        bad(`check() delegates to another model's policy, which is per-request — see @@scope`)
        break
      case 'path':
        // A correlated subquery is static SQL, so this is a scope refusal and
        // not an impossibility: @from already crosses a relation to bring a
        // value onto a row, and two ways to do it is the second origin this
        // language exists to avoid.
        bad(`'${n.rel}.${n.name}' crosses a relation, which a @derived field does not do — ` +
            `bring the value onto this model with @from(${n.rel}, ${n.name})`)
        break
      case 'some':
        bad(`'${n.rel}.some(…)' crosses a relation, which a @derived field does not do — ` +
            `@from(${n.rel}, …, exists: true) is the one that reads down a to-many`)
        break
      default:
        bad(`unsupported expression node '${n.type}'`)
    }
  }
  return walk(node)
}

// ─── an @from's where: ────────────────────────────────────────────────────────
//
// `@from(Line, sum: amount, where: status != 'lost')` filters the target's rows
// as every `where:` does: the policy compiler, three-valued, so a null status
// is UNKNOWN and not counted — what a screen's `evaluate` answers over a
// draft's rows (`FJS-D1368`). `compileDerived` is two-valued for a column's
// sake (`FJS-2614`) and would count it. The SQL is static, built once: the
// schema's literals are inlined and a clock node becomes the `strftime` that
// `clockedDb` stamps, so `now()` reads the client's clock as a read does.
//
// `this.col` is a column of `owner`, the row the @from is declared on
// (`FJS-D1027`), emitted as `%SELF%."col"` and listed in `self` so a recount
// that has no outer table in scope can look it up by the key.
export function compileFromWhere(target, label, node, schema, owner = null) {
  const refuse = (why) => { throw new Error(`${label} ${why}`) }
  const clocks = []
  const self   = []
  const parentColumn = (name) => {
    const f = owner?.fields.find(x => x.name === name)
    if (!f) refuse(`names 'this.${name}', and '${name}' is not a field on ${owner?.name}. ` +
                   `Fields: ${(owner?.fields ?? []).map(x => x.name).sort().join(', ')}`)
    if (f.type?.kind === 'relation' || f.type?.kind === 'implicitM2M')
      refuse(f.type.array || f.type.kind === 'implicitM2M'
        ? `names 'this.${name}', and 'this.${name}' is a to-many relation on ${owner.name}, so there is no column to compare`
        : `names 'this.${name}', a relation on ${owner.name} — name its foreign key column`)
    if (f.attributes?.some(a => a.kind === 'from'))
      refuse(`names 'this.${name}', and 'this.${name}' is @from on ${owner.name}; a @from's where: compares a stored column`)
    const none = noColumn(f)
    if (none) refuse(`names 'this.${name}', and 'this.${name}' is ${none} on ${owner.name}, so there is no column to compare`)
    for (const kind of ['encrypted', 'hashed', 'secret'])
      if (f.attributes?.some(a => a.kind === kind))
        refuse(`names 'this.${name}', and 'this.${name}' is @${kind} on ${owner.name}, so the column holds an ` +
               `encoding rather than the value — a comparison against it would match nothing`)
    if (!self.some(s => s.name === name)) self.push({ name, column: policyColumn(schema, owner.name, name) })
    return { type: 'literal', value: `\0self${self.findIndex(s => s.name === name)}\0` }
  }
  const isThis = (n) => n?.type === 'path' && n.rel === 'this'
  const swap = (n) => {
    if (!n || typeof n !== 'object') return n
    if (n.type === 'auth')  refuse(`names auth(), and a @from is one value for the row, not one per reader`)
    if (isThis(n)) {
      if (!owner) refuse(`names 'this.${n.name}', and this predicate has no declaring row`)
      return parentColumn(n.name)
    }
    if (n.type === 'compare' && (isThis(n.left) || isThis(n.right))) {
      const other = isThis(n.left) ? n.right : n.left
      const f = other?.type === 'field' && target.fields.find(x => x.name === other.name)
      for (const kind of ['encrypted', 'hashed', 'secret'])
        if (f?.attributes?.some(a => a.kind === kind))
          refuse(`compares '${other.name}', which is @${kind} on ${target.name}, against a column of ${owner?.name} — ` +
                 `the column holds an encoding rather than the value`)
      if (n.op === 'in' && isThis(n.right))
        refuse(`asks whether a value is in 'this.${n.right.name}', and 'in' takes a literal list on the right`)
    }
    if (n.type === 'check' || n.type === 'path' || n.type === 'some')
      refuse(`reads past ${target.name}, and a @from's where: reads the ${target.name} row it is counting and nothing else`)
    if (n.type === 'field' && !target.fields.some(f => f.name === n.name))
      refuse(`names '${n.name}', which is not a field of ${target.name}`)
    if (n.type === 'now' || n.type === 'shift') {
      clocks.push(n.type === 'now' ? `strftime('%Y-%m-%dT%H:%M:%fZ',${DERIVED_NOW_ARG})` : nowShifted(n))
      return { type: 'literal', value: `\0clock${clocks.length - 1}\0` }
    }
    if (Array.isArray(n)) return n.map(swap)
    return Object.fromEntries(Object.entries(n).map(([k, v]) => [k, swap(v)]))
  }
  const { sql, params } = compileStatic(swap(node), target.name, schema)
  const literal = (v) => {
    const clock = typeof v === 'string' && /^\0clock(\d+)\0$/.exec(v)
    if (clock)                  return clocks[+clock[1]]
    const parent = typeof v === 'string' && /^\0self(\d+)\0$/.exec(v)
    if (parent)                 return `%SELF%.${quoteIdent(self[+parent[1]].column)}`
    if (v === null)             return 'NULL'
    if (typeof v === 'boolean') return v ? '1' : '0'
    if (typeof v === 'number')  return String(v)
    if (typeof v === 'string')  return `'${v.replace(/'/g, "''")}'`
    refuse(`compares against ${JSON.stringify(v)}, and a @from is static SQL — compare columns against literals`)
  }
  let out = '', i = 0, quote = null
  for (const ch of sql) {
    if (quote) { out += ch; if (ch === quote) quote = null; continue }
    if (ch === "'" || ch === '"') { quote = ch; out += ch; continue }
    out += ch === '?' ? literal(params[i++]) : ch
  }
  return { sql: out, self }
}

// ─── an unquoted @generated ───────────────────────────────────────────────────
//
// The expression language as a generated column (`FJS-D1112`): `+ - *` and
// `round()` over this row's own columns, so a screen previews it with the same
// `evaluate`. Anything wider stays a quoted SQL string, which no screen can
// answer. Model-free, because the parser writes the DDL text before a model is
// known; the names it reads are graded by `generatedProblems`.
export function compileGenerated(node) {
  switch (node?.type) {
    case 'field':   return quoteIdent(node.name)
    case 'arith':   return `(${compileGenerated(node.left)} ${node.op} ${compileGenerated(node.right)})`
    case 'round':   return `round(${compileGenerated(node.expr)})`
    case 'literal': if (typeof node.value === 'number') return String(node.value)
  }
  throw new Error(`an unquoted @generated is + - * and round() over this row's numeric fields, and ` +
                  `'${policyExprToString(node)}' is not — SQL goes in double quotes: @generated("...")`)
}

// A STRICT Int column refuses the REAL that `qty * price * 0.01` produces at
// INSERT, not at build, so the round() it needs is asked for here.
export function generatedProblems(model, field, node) {
  const out = []
  const walk = (n) => {
    if (n?.type !== 'arith' && n?.type !== 'round') return
    const why = nonNumeric(model, n)
    if (why) out.push(why)
    walk(n.left); walk(n.right); walk(n.expr)
  }
  walk(node)
  const declared = field.type?.name
  if (!NUMERIC_TYPES.has(declared) || field.type.array)
    out.push(`an unquoted @generated produces a number and '${field.name}' is ${declared}${field.type.array ? '[]' : ''}`)
  // A name that is missing or not a number is already refused, and infers Float.
  else if (declared === 'Int' && !out.length && refsIn(node).every(n => model.fields.some(f => f.name === n)) &&
           inferType(model, null, node) === 'Float')
    out.push(`'${field.name}' is Int and ${policyExprToString(node)} produces Float — wrap it in round()`)
  if (!refsIn(node).length)
    out.push(`${policyExprToString(node)} names no field, so it is a constant — a column that is the same for every row belongs in @default`)
  return out
}

const refsIn = (n, out = []) => {
  if (n?.type === 'field') out.push(n.name)
  for (const k of ['left', 'right', 'expr']) if (n?.[k]) refsIn(n[k], out)
  return out
}

// ─── a @derived, answered in JS ───────────────────────────────────────────────
//
// What `compileDerived`'s SQL answers, for a row in hand: an @from it names was
// recounted under the caller's row policy after the read, so the value the SQL
// computed from the startup subquery is not this caller's (`FJS-D1364`). Two-
// valued where that SQL is: `==`/`!=` are IS/IS NOT, an ordering or a list
// membership over null is false, and a nullable column under a connective is 0.
export function evalDerived(model, node, record, now) {
  const fieldOf = (name) => model.fields.find(x => x.name === name)
  const affinity = (n) => {
    if (n?.type !== 'field') return null
    const f = fieldOf(n.name)
    if (!f || f.attributes?.some(a => a.kind === 'from')) return null
    const t = sqlType(f.type)
    return t === 'INTEGER' || t === 'REAL' ? 'NUMERIC' : t === 'BLOB' ? 'BLOB' : 'TEXT'
  }
  // The left column's collation, else the right's — an @from is a subquery and has none.
  const collation = (l, r) => {
    const of = (n) => {
      const f = n?.type === 'field' && fieldOf(n.name)
      return f && !f.attributes?.some(a => a.kind === 'from') ? { name: columnCollation(f) } : null
    }
    return (of(l) ?? of(r))?.name ?? null
  }
  const lit = (value) => ({ type: 'literal', value })
  const isNull = (n) => n?.type === 'literal' && n.value === null
  const asTruth = (n) => truth(n?.type === 'field' ? (walk(n) ?? 0) : walk(n))
  const walk = (n) => {
    switch (n.type) {
      case 'or':      return or3(asTruth(n.left), asTruth(n.right))
      case 'and':     return and3(asTruth(n.left), asTruth(n.right))
      case 'not':     return not3(asTruth(n.expr))
      case 'ternary': return truth(walk(n.cond)) === true ? walk(n.then) : walk(n.else)
      case 'now':     return now
      case 'shift':   return shiftInstant(now, n)
      case 'field':   return Object.hasOwn(record, n.name) ? record[n.name] ?? null : null
      case 'literal': return n.value
      case 'arith':   return evalPredicate({ ...n, left: lit(walk(n.left)), right: lit(walk(n.right)) })
      case 'round':   return evalPredicate({ type: 'round', expr: lit(walk(n.expr)) })
      case 'compare': {
        if (isNull(n.left) || isNull(n.right)) {
          const v = walk(isNull(n.right) ? n.left : n.right)
          return (v == null) === (n.op === '==')
        }
        const L = walk(n.left)
        if (n.op === 'in') {
          if (L == null) return false
          let items = n.right.type === 'list' ? n.right.items : walk(n.right)
          if (typeof items === 'string') { try { items = JSON.parse(items) } catch { items = [] } }
          return (Array.isArray(items) ? items : []).some(v => compare(L, '==', v, affinity(n.left), null, collation(n.left, null)) === true)
        }
        const R = walk(n.right)
        const coll = collation(n.left, n.right)
        if (n.op === '==' || n.op === '!=') {
          const same = L == null || R == null ? L == null && R == null
            : compare(L, '==', R, affinity(n.left), affinity(n.right), coll) === true
          return n.op === '==' ? same : !same
        }
        return compare(L, n.op, R, affinity(n.left), affinity(n.right), coll) === true
      }
      default: throw new Error(`${model.name}: @derived cannot answer a '${n.type}' node in JS`)
    }
  }
  return walk(node)
}

// ─── the declared type is checked against the branches ───────────────────────
//
// The obligation a ternary brings with it (FJS-234): the language now produces
// VALUES, so a field that declares `Status` and whose branches yield 'urgnet'
// is a schema error rather than a row that reads back a string no enum member
// matches. Inference is deliberately partial — `null` means *cannot tell*, and
// an unknown never fails, because a type checker that guesses is worse than one
// that is quiet.

function inferType(model, schema, n) {
  if (!n || typeof n !== 'object') return null
  switch (n.type) {
    case 'and': case 'or': case 'not': case 'compare': return 'Boolean'
    case 'now': case 'shift': return 'DateTime'
    case 'round': return 'Int'
    case 'arith':
      return inferType(model, schema, n.left) === 'Int' && inferType(model, schema, n.right) === 'Int' ? 'Int' : 'Float'
    case 'literal':
      if (n.value === null) return null
      if (typeof n.value === 'boolean') return 'Boolean'
      if (typeof n.value === 'number')  return Number.isInteger(n.value) ? 'Int' : 'Float'
      if (typeof n.value === 'string')  return 'String'
      return null
    case 'field': {
      const f = model.fields.find(x => x.name === n.name)
      return f?.type?.name ?? null
    }
    // `path` is deliberately absent and falls to the default. Resolving a hop
    // needs the relationMap, which this walk does not take, and inference here
    // is partial by design — `null` means *cannot tell*, and a checker that
    // guesses is worse than one that is quiet.
    case 'ternary': {
      const t = inferType(model, schema, n.then)
      const e = inferType(model, schema, n.else)
      if (t && e && t !== e) return { conflict: [t, e] }
      return t ?? e
    }
    default: return null
  }
}

// Which literal values a branch can produce, for an enum-typed field.
function literalValues(n, out = []) {
  if (!n || typeof n !== 'object') return out
  if (n.type === 'ternary') { literalValues(n.then, out); literalValues(n.else, out); return out }
  if (n.type === 'literal' && typeof n.value === 'string') out.push(n.value)
  return out
}

export function checkDerivedType(model, schema, field, expr) {
  const declared = field.type?.name
  const bad = (msg) => {
    throw new Error(`${model.name}.${field.name}: ${msg} — in @derived(${policyExprToString(expr)})`)
  }
  const got = inferType(model, schema, expr)
  if (got && typeof got === 'object' && got.conflict)
    bad(`the branches produce ${got.conflict[0]} and ${got.conflict[1]}, so the field cannot be one type`)
  if (!got) return   // cannot tell — say nothing

  const enumDef = schema.enums?.find(e => e.name === declared)
  if (enumDef) {
    // An enum field's branches must all name members of that enum.
    const values = literalValues(expr)
    const members = new Set(enumDef.values.map(v => v.name))
    const stray = values.filter(v => !members.has(v))
    if (stray.length)
      bad(`${stray.map(v => `'${v}'`).join(', ')} ${stray.length > 1 ? 'are' : 'is'} not a member of enum ` +
          `${declared} — declared: ${[...members].join(', ')}`)
    if (values.length && got !== 'String') bad(`declares ${declared} and the expression produces ${got}`)
    return
  }

  // Int and Float interchange; everything else has to match what was declared.
  const numeric = new Set(['Int', 'Float'])
  const ok = got === declared || (numeric.has(got) && numeric.has(declared))
  if (!ok) bad(`declares ${declared} and the expression produces ${got}`)
}

// Does this expression read the clock? The one thing a consumer has to know
// beyond the value: a derived field that depends on now() goes stale on its own,
// with no write and no event to announce it.
export function dependsOnClock(node) {
  if (!node || typeof node !== 'object') return false
  if (node.type === 'now') return true
  return ['left', 'right', 'expr', 'cond', 'then', 'else', 'where'].some(k => dependsOnClock(node[k]))
}

// Does this expression read the ROW, or only the caller?
//
// A field `@allow(read, auth().isAdmin)` has the same answer for every row in
// a result set, and it was being asked once per FIELD per ROW through the
// interpreter (`FJS-619`). Answering it once needs to know which predicates are
// row-independent, which is a property of the AST alone.
//
// **An ALLOW-LIST, and that is the whole of its safety.** A node kind not named
// here is assumed to read the row, so a kind the language grows later is
// evaluated per row — slower, and correct — where a deny-list would silently
// stop stripping a column the day it was added. `field` reads a column, `path`
// reads one across the row's own foreign key and `check` walks a relation FROM
// the row, so none of the three is listed.
//
// `now` is deliberately absent though it reads no row: a clock-dependent
// predicate hoisted across a result set would answer one instant for rows read
// at another, and the case is rare enough that paying per row for it is not
// worth a second staleness rule (`dependsOnClock` exists for the same reason
// one table along).
const ROW_FREE_NODES = new Set(['literal', 'auth', 'and', 'or', 'not', 'compare', 'ternary', 'list', 'arith', 'round'])

export function referencesRow(node) {
  if (node == null || typeof node !== 'object') return false
  if (Array.isArray(node)) return node.some(referencesRow)
  if (!ROW_FREE_NODES.has(node.type)) return true
  for (const k in node) if (referencesRow(node[k])) return true
  return false
}

// ─── @@scope ──────────────────────────────────────────────────────────────────
// { modelName: { scopeName: expr } }. A name declared twice on one model is a
// schema error rather than a last-one-wins, because the two would be
// indistinguishable at the call site.

// Compile a predicate with no caller in scope, and hand back what it BOUND.
//
// An index predicate is the one place a bound parameter is fatal rather than
// ordinary. SQLite proves that a query implies a partial index at PREPARE time,
// so a predicate holding `?` can never be matched — and litestone binds every
// filter value, which means a caller restating the predicate binds it too.
// `params.length === 0` is therefore the whole of what makes a partial index
// reachable, and ASKING the compiler is what stops that rule drifting away from
// the emitter it is a statement about.
//
// `auth()` and `now()` need no case of their own: both push a parameter and are
// refused by the same count. A subquery — a relation hop, a check() — pushes
// none, so the caller looks for SELECT in the SQL instead.
export function compileStatic(node, modelName, schema, shapes = null) {
  // A hop refused here rather than by `pathSql`, which is handed no relationMap
  // on this path and would report the relation as missing — a sentence that is
  // false about the schema and points the author at the wrong line.
  const noHops = (n) => {
    if (!n || typeof n !== 'object') return
    if (n.type === 'path') throw new Error(
      `'${n.rel}.${n.name}' crosses a relation, and this predicate reads the row it is about and nothing else`)
    if (n.type === 'some') throw new Error(
      `'${n.rel}.some(…)' crosses a relation, and this predicate reads the row it is about and nothing else`)
    for (const v of Object.values(n)) Array.isArray(v) ? v.forEach(noHops) : noHops(v)
  }
  noHops(node)
  const params = []
  const ctx    = { auth: null, _now: null, enc: {}, schema, shapes }
  const sql    = compileSql(node, params, ctx, modelName, null, new Set())
  return { sql, params }
}

// The clause @@softDelete writes, compiled as an app's own `where:` is, so the
// two compare equal on a model that maps the column.
export function livePredicate(modelName, schema) {
  const node = { type: 'compare', op: '==', left: { type: 'field', name: 'deletedAt' }, right: { type: 'literal', value: null } }
  return compileStatic(node, modelName, schema).sql
}

export function buildScopeMap(schema, relationMap, claims = null) {
  const map = {}
  for (const model of schema.models) {
    for (const attr of model.attributes) {
      if (attr.kind !== 'scope') continue
      map[model.name] ??= {}
      if (attr.name in map[model.name])
        throw new Error(`${model.name}: @@scope(${attr.name}, …) is declared twice — a name means one predicate`)
      // A scope minted from a `valueset`'s `where` holds SQL rather than an
      // expression, so there is no AST to check and nothing for `evalJs` to
      // read. It exists to give that narrowing a NAME a browser can send.
      if (attr.raw) { map[model.name][attr.name] = { __raw: attr.raw, mintedBy: attr.mintedBy }; continue }
      // Same startup check @@allow gets: a scope compiles into a WHERE, so a
      // wrong one is an empty screen with a 200.
      checkExpr(model, attr.expr, relationMap, `@@scope(${attr.name}, …)`, claims, schema)
      map[model.name][attr.name] = attr.expr
    }
  }
  return map
}

// A scope, compiled. Returns a RawClause — the same shape the `sql` tag
// produces — so `where` composition, nesting under AND/OR/NOT and positional
// parameter order all come from the one owner that already does them, rather
// than from a second implementation of each.
//
// Invariant 8, at the site it matters: `name` is a KEY looked up in the table
// the schema declared. Nothing a caller sends is ever interpolated — an unknown
// name is refused by name and never reaches SQL.
export function compileScope(modelName, name, ctx) {
  const scopes = shapeOf(ctx, modelName).scopes
  const expr   = scopes[name]
  if (!expr) {
    const known = Object.keys(scopes)
    throw new ValidationError([{ path: ['where', '$scope'], message:
      `Unknown scope '${name}' on ${modelName}.` +
      (known.length ? ` Declared: ${known.sort().join(', ')}` : ` This model declares no @@scope.`) }])
  }
  // Minted from a `valueset`'s `where`. The SQL comes from the schema and the
  // NAME is what a caller sent — which is Invariant 8 exactly: the name is a key
  // looked up in this table and is never interpolated into anything.
  if (expr.__raw) return rawClause(expr.__raw)

  const at   = atOneInstant(ctx)
  const both = eachStanding(at, half => compileScope(modelName, name, half))
  if (both !== undefined) return rawClause(both.sql, both.params)

  const params = []
  const sql    = compileSql(expr, params, at, modelName, 'read', new Set())
  return rawClause(sql, params)
}

// ─── What a check() delegation reaches, decided once ─────────────────────────
//
// `buildFilterSql` runs per query, so the two things wrong with a delegation
// cannot be said there: a warning on the compiler's path is a warning on every
// call, and by then the fix is a schema edit nobody is in a position to make.
// Both are decided by the schema alone, so they are answerable at startup beside
// every other predicate-that-can-never-mean-what-it-says (FJS-636).
//
// **A cycle** — two models each delegating to the other — re-enters a model
// already on the path and compiles to '0', which is a whitelist that admits
// nothing. Failing closed is the right direction and it is not an answer: the
// author wrote *readable if its parent is* and got *only rows with no parent*,
// which is data-dependent and therefore looks like a filter working.
//
// **A target with no rules for the delegated operation** compiles to '1' — no
// restriction — which is correct where the target is genuinely open and is a
// hole where its protection lives somewhere a compiled predicate cannot see it.
// A `@@gate` is enforced in the plugin tier and a capability grid beside it, so
// `check(vault)` at a `@@gate(7)` vault carries none of that 7 onto the child.
//
// Facts only. The two callers word their own sentence, because a refusal and a
// warning do not say the same thing about the same shape.
export function delegationProblems(policyMap, schema, relationMap) {
  const cycles   = []
  const gateOnly = []
  const seenCycle = new Set()
  const seenGate  = new Set()

  const checksIn = (node, out = []) => {
    if (!node || typeof node !== 'object') return out
    if (Array.isArray(node)) { for (const n of node) checksIn(n, out); return out }
    if (node.type === 'check') { out.push(node); return out }
    for (const v of Object.values(node)) checksIn(v, out)
    return out
  }

  const protectionOf = (name) => {
    const m = schema.models.find(x => x.name === name)
    const gate = m?.attributes?.some(a => a.kind === 'gate')
    const caps = m?.attributes?.some(a => a.kind === 'capabilities')
    return gate && caps ? 'a @@gate and a capability grid' : gate ? 'a @@gate' : caps ? 'a capability grid' : null
  }

  // The path bounds depth at one entry per model, so this terminates; the budget
  // is a backstop against a schema whose branching is pathological, and running
  // out means reporting nothing rather than half of it — the runtime guard still
  // fails closed, so an unreported cycle is the behavior that shipped.
  let budget = 50_000

  // `tenancyOnly` follows what the compiler follows: a generated delegation
  // reaches the target's tenancy denies and never its allows.
  const walk = (model, op, path, edges, tenancyOnly = false) => {
    if (budget-- <= 0) return
    const bucket = policyMap[model]?.[op]
    if (!bucket) return

    const rules = tenancyOnly
      ? bucket.denies.filter(d => d.generated === 'tenancy')
      : [...bucket.allows, ...bucket.denies]
    for (const rule of rules) {
      for (const node of checksIn(rule.expr)) {
        const rel = relationMap[model]?.[node.field]
        // A check() over anything but a to-one relation is refused by checkExpr.
        if (!rel || rel.kind !== 'belongsTo') continue

        const target   = rel.targetModel
        const targetOp = node.operation ?? op
        const edge     = { model, op, field: node.field, target, targetOp }

        // The runtime guard tests the MODEL and not the (model, op) pair, so a
        // re-entry under a different operation is the same '0'. Detect it the
        // way it is enforced, or the sentence describes a cycle the compiler
        // does not take.
        if (path.has(target)) {
          // Keyed by the loop's MEMBERS, so the same circle reached from three
          // different starting models is reported once.
          const members = [...path].slice([...path].indexOf(target))
          const key = [...new Set(members)].sort().join('|')
          if (!seenCycle.has(key)) { seenCycle.add(key); cycles.push({ edges: [...edges, edge], back: target }) }
          continue
        }

        if (!policyMap[target]?.[targetOp]) {
          const by = protectionOf(target)
          if (by) {
            const key = `${model}|${op}|${node.field}|${targetOp}`
            if (!seenGate.has(key)) { seenGate.add(key); gateOnly.push({ ...edge, protectedBy: by }) }
          }
          continue
        }

        walk(target, targetOp, new Set([...path, target]), [...edges, edge], !!node.tenancy)
      }
    }
  }

  for (const model of Object.keys(policyMap))
    for (const op of Object.keys(policyMap[model]))
      walk(model, op, new Set([model]), [])

  return { cycles, gateOnly }
}

// ─── A field policy is checked by the same walk ──────────────────────────────
//
// `@@allow` and `@@scope` refuse a name that is not a column; a FIELD `@allow`
// was checked by nothing, and it is the same expression language compiled by
// the same compiler (`FJS-D129`). A typo'd column there does not throw and does
// not leak — it strips the column from every row, which reads as the policy
// working strictly, so the schema, the build and every test on the refused side
// agree with the mistake (`FJS-667`).
//
// Separate from `buildFieldPolicyMap`, which is in `schema-maps.js` and is a
// pure schema→shape function with no relation map and no claim set. This is the
// judgement, and it belongs beside the other two.
export function checkFieldPolicies(schema, relationMap, claims = null) {
  for (const model of schema.models ?? []) {
    for (const field of model.fields ?? []) {
      for (const attr of field.attributes ?? []) {
        // A misspelled default or stamp writes NULL: a required column then
        // refuses every create naming the column, an optional one stays empty.
        const claim = stampedClaim(attr)
        if (claim)
          checkExpr(model, { type: 'auth', field: claim }, relationMap, `@${attr.kind} on ${model.name}.${field.name}`, claims, schema)
        if (attr.kind !== 'fieldAllow') continue
        const ops = attr.operations?.length === 1 ? attr.operations[0] : 'all'
        checkExpr(model, attr.expr, relationMap, `@allow(${ops}, …) on ${model.name}.${field.name}`, claims, schema)
      }
    }
  }
}

export function buildPolicyMap(schema, relationMap, claims = null) {
  const map = {}

  // Views walk with the models: a row policy on a view compiles against the
  // columns the view declares, which is why it needs no reading of `@@sql`.
  for (const model of [...schema.models, ...(schema.views ?? [])]) {
    for (const attr of model.attributes ?? []) {
      if (attr.kind === 'require') {
        // A requirement is the deny of its negation: a deny fires on TRUE or
        // UNKNOWN, so the row is refused unless the predicate is TRUE. The
        // `generated` tag is what `rulesFor` keeps under `asSystem()`.
        checkExpr(model, attr.expr, relationMap, '@@require', claims, schema)
        const bucket = (map[model.name] ??= {})
        for (const op of attr.operations) {
          bucket[op] ??= { allows: [], denies: [] }
          bucket[op].denies.push({
            expr: { type: 'not', expr: attr.expr }, message: attr.message ?? null,
            generated: 'require', claim: null, tenantColumn: null,
          })
        }
        continue
      }
      // A move's guard and its @allow are no row policy and join no bucket,
      // but they compile through the same compiler, so a name that is no column is refused here
      // rather than read by SQLite as a string constant.
      if (attr.kind === 'transitions') {
        for (const [name, move] of Object.entries(attr.transitions ?? {})) {
          if (move.guard) checkExpr(model, move.guard.expr, relationMap,
            `@@transitions(${attr.field}) '${name}' ${move.guard.when}:`, claims, schema)
          if (move.allow) checkExpr(model, move.allow, relationMap,
            `@@transitions(${attr.field}) '${name}' @allow`, claims, schema)
        }
        continue
      }
      if (attr.kind !== 'allow' && attr.kind !== 'deny') continue
      checkExpr(model, attr.expr, relationMap, '@@allow/@@deny', claims, schema)
      if (!map[model.name]) map[model.name] = {}
      const bucket = map[model.name]

      for (const op of attr.operations) {
        if (!bucket[op]) bucket[op] = { allows: [], denies: [] }
        const entry = { expr: attr.expr, message: attr.message ?? null, generated: attr.generated ?? null, claim: attr.claim ?? null, tenantColumn: attr.tenantColumn ?? null, admit: attr.admit ?? null }
        if (attr.kind === 'allow') bucket[op].allows.push(entry)
        else                       bucket[op].denies.push(entry)
      }
    }
  }

  return map
}

// ─── Columns a create policy DETERMINES ───────────────────────────────────────
//
// `@@allow(create, hostId == auth().id)` has exactly one legal value for
// `hostId` and the caller is it. A form that offers a choice there offers a
// refusal for every other row, so the fact is carried to the client as
// `x-determined`.
//
// Determined means EVERY create `@@allow` pins the column to the same claim,
// as a top-level `&&` conjunct: allows are OR'd, so one that leaves the column
// free reopens the choice, and a pin under `||` or `!` is not a pin. A
// `@@deny` only narrows further and never changes the answer.
//
// `{ hostId: 'auth().id' }`. Bare `auth()` is the id and is spelled so.
export function determinedColumns(model) {
  const allows = (model.attributes ?? []).filter(a => a.kind === 'allow' && a.operations?.includes('create'))
  if (!allows.length) return {}

  const scalars = new Set((model.fields ?? [])
    .filter(f => f.type?.kind !== 'relation' && f.type?.kind !== 'implicitM2M').map(f => f.name))

  const pins = (expr, out = {}) => {
    if (expr?.type === 'and') { pins(expr.left, out); pins(expr.right, out); return out }
    if (expr?.type !== 'compare' || expr.op !== '==') return out
    const [col, who] = expr.left?.type === 'field' ? [expr.left, expr.right] : [expr.right, expr.left]
    if (col?.type === 'field' && who?.type === 'auth' && scalars.has(col.name))
      out[col.name] = `auth().${who.field ?? 'id'}`
    return out
  }

  const [first, ...rest] = allows.map(a => pins(a.expr))
  const out = {}
  for (const [col, claim] of Object.entries(first))
    if (rest.every(p => p[col] === claim)) out[col] = claim
  return out
}

// ─── What a field write policy asks of the CALLER alone ──────────────────────
//
// `@allow(write, auth().isStaff)` reads nothing on the row, so the browser can
// answer it from the session it already holds. The subset is `auth().<claim>`
// truthiness, `auth().<claim> == <literal>` (either side) and `&&`; anything
// else -- a column, `||`, `!=`, bare `auth()` -- is not carried, and the client
// treats an unstated answer as permissive. Allows are OR'd, so a field with
// more than one write allow is not carried either: one claim set cannot say it.
//
// `{ isStaff: true }` means truthy; any other value means strictly equal.
export function writeClaims(field) {
  const allows = (field.attributes ?? []).filter(a => a.kind === 'fieldAllow' && a.operations?.includes('write'))
  if (allows.length !== 1) return null

  const out = {}
  const need = (claim, value) => {
    if (claim in out && out[claim] !== value) return false
    out[claim] = value
    return true
  }
  const walk = (expr) => {
    if (expr?.type === 'and') return walk(expr.left) && walk(expr.right)
    if (expr?.type === 'auth') return expr.field != null && need(expr.field, true)
    if (expr?.type !== 'compare' || expr.op !== '==') return false
    const [who, lit] = expr.left?.type === 'auth' ? [expr.left, expr.right] : [expr.right, expr.left]
    if (who?.type !== 'auth' || who.field == null || lit?.type !== 'literal') return false
    if (lit.value == null || typeof lit.value === 'object') return false
    return need(who.field, lit.value)
  }
  return walk(allows[0].expr) ? out : null
}

// ─── Public entry points ──────────────────────────────────────────────────────

// ─── Which rules apply to this caller ────────────────────────────────────────
//
// The ONE answer, because three callers ask it and one of them recurses: the
// SQL builder, the JS evaluator, and the builder again through a `check()`
// delegation. Written at each call site instead, a model reached through a
// delegation would be graded by a different rule than the one it was reached
// from.
//
// `asSystem()` means NO PERMISSION RULES. It does not mean no scope, and the
// difference is FJS-519: row tenancy desugars to `@@deny`, which is a policy, so
// a system context read every tenant's rows — and since a `@@gate(8)` model
// can be read by nothing else, the only client that could read a credential was
// the one that ignored tenancy.
//
// So a system context keeps exactly the denies tenancy generated, and only
// while a tenant is IN SCOPE. With no principal there is no tenant to keep and
// the generated predicate would deny everything, its first branch being
// `auth().<claim> == null` — so the null check is the rule rather than a guard
// on it: a migration, a seed and any job with no caller read everything, as
// before.
//
// `tenancyOnly` is the generated delegation's question — *is that parent in my
// tenant* — which is the parent's generated denies and none of its allows. A
// parent's read rule is also every visibility rule it has, and asked whole it
// reported a private team as another workspace's (FJS-1319).
// ─── A model's facts, as the compiler reads them ─────────────────────────────
//
// Everything per model comes from `ctx.shapes` (`shapeFor` in client.js): the
// relations a path crosses, the rules `check()` delegates to, the encoding of a
// compared column, the affinity the JS half compares with. `null` there is a
// STATED no-client compile — the parser's `compileStatic` before any client
// exists, and `testing.js` grading a predicate on its own — where a predicate
// reads its own row and nothing else, so every facet is the empty one. A
// client whose shapes lack the model is refused, never answered with that
// record: the empty answer is what let a missing map entry read as *no rule*.
const NO_CLIENT = Object.freeze({ relations: {}, policy: {}, scopes: {}, softDelete: false, fieldPolicy: {}, affinity: null, literalDefaults: [] })
function shapeOf(ctx, modelName) {
  const shapes = ctx.shapes
  if (shapes === null) return NO_CLIENT
  if (shapes === undefined) throw new Error(
    `policy: the context carries no shapes — it is neither a client's nor a stated no-client compile (shapes: null)`)
  const shape = shapes[modelName]
  if (!shape) throw new Error(`policy: '${modelName}' is not a model this client built`)
  return shape
}
const relationsOf = (ctx, modelName) => shapeOf(ctx, modelName).relations

function rulesFor(modelName, op, ctx, tenancyOnly = false) {
  const rules = shapeOf(ctx, modelName).policy[op]
  if (!rules) return null
  if (!ctx.isSystem && !tenancyOnly) return rules

  // A `@@require` is about the data and not the caller, so the system principal
  // keeps it (`FJS-D1045`). A tenancy-only question is about a parent's tenant.
  const denies = rules.denies.filter(d => d.generated === 'require' && !tenancyOnly ||
    d.generated === 'tenancy' && (!ctx.isSystem || ctx.auth?.[d.claim] != null || ctx.auth?.[tenantAdmission(d.claim)] != null))
  return denies.length ? { allows: [], denies } : null
}

// The second hop of every chain a create rule on `modelName` reads, as
// `{ first, second }` relation names: the parent this row names and the
// grandparent read through it. The create check is handed the ones the caller
// cannot read (`chainKey`), as it is handed a hidden first parent, or a rule
// comparing a hidden grandparent's column with the payload answers by that
// column (FJS-1712).
export function createChains(modelName, ctx) {
  const rules = rulesFor(modelName, 'create', ctx)
  if (!rules) return []
  const out = new Map()
  const walk = node => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) { for (const n of node) walk(n); return }
    if (node.via && (node.type === 'path' || node.type === 'some')) {
      const second = node.type === 'path' ? node.rel : node.via[1]
      if (second != null) out.set(chainKey(node.via[0], second), { first: node.via[0], second })
    }
    for (const v of Object.values(node)) walk(v)
  }
  for (const { expr } of [...rules.allows, ...rules.denies]) walk(expr)
  return [...out.values()]
}

export const chainKey = (first, second) => `${first}.${second}`

// ─── What a verdict reads ────────────────────────────────────────────────────
//
// The models whose rows an `op` verdict on `modelName` reads: the model itself,
// every model a `path` or a `.some()` crosses into, and every model a `check()`
// delegates to, with that model's own reach. A write to any other model cannot
// change who may read a row of this one; a write to one of these can, though
// the row itself never changed — a revoked share leaves the page row as it was
// (`FJS-1738`, `FJS-1743`). Read off the schema alone, so a policy that gains a
// hop widens the set with nothing to remember. The gate is not here: a level
// is the app's synchronous mapping of the principal and reads no row.
export function readReach(modelName, ctx, op = 'read') {
  return [...walkReads(modelName, ctx, op).reach].sort()
}

// The COLUMNS of each reached model a verdict on `modelName` reads, by model
// (`FJS-3127`). A write to a reached model that changes only columns outside
// its entry cannot change who may read a row, so a tap skips the regrade. A
// column is listed when the policy names it, when a relation joins on it, or
// when a filter every read of the model carries reads it (soft delete, the
// template marker, the effective window, a capability column) — over-listing
// costs a re-read, a missed column costs a screen that stays wrong.
export function readColumns(modelName, ctx, op = 'read') {
  const { reach, columns } = walkReads(modelName, ctx, op)
  const out = {}
  for (const model of [...reach].sort()) {
    const set  = columns.get(model) ?? new Set()
    const shape = shapeOf(ctx, model)
    if (shape.softDelete) set.add('deletedAt')
    if (shape.hasTemplates) set.add(shape.hasTemplates)
    if (shape.effective?.from) set.add(shape.effective.from)
    if (shape.effective?.to) set.add(shape.effective.to)
    for (const c of shape.capabilities?.columns ?? []) set.add(c)
    out[model] = [...set].sort()
  }
  return out
}

function walkReads(modelName, ctx, op) {
  const reach   = new Set([modelName])
  const columns = new Map()
  const walked  = new Set()
  const read = (model, names) => {
    let set = columns.get(model)
    if (!set) columns.set(model, set = new Set())
    for (const n of [names].flat(2)) if (n != null) set.add(n)
  }
  const delegate = (model, operation) => {
    reach.add(model)
    if (walked.has(`${model} ${operation}`)) return
    walked.add(`${model} ${operation}`)
    const rules = shapeOf(ctx, model).policy[operation]
    if (rules) for (const { expr } of [...rules.allows, ...rules.denies]) walk(expr, model, operation)
  }
  // `outer` is the model a `.some()` was declared on, which `this.col` reads.
  const walk = (node, model, operation, outer = null) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) { for (const n of node) walk(n, model, operation, outer); return }
    const rels = relationsOf(ctx, model)
    if (node.type === 'field') read(model, [node.name])
    // `claim x from Model(subject)`: the row the claim is read off decides the verdict too.
    const source = node.type === 'auth' && node.field ? ctx.schema?.claimSources?.[node.field] : null
    if (source) {
      reach.add(source.model)
      // No column named is the row's key, so a create, a delete or a move of the subject changes it.
      read(source.model, [source.subject, source.column])
    }
    if (node.type === 'this' && outer) read(outer, [fieldColumnName(ctx, outer, node.name)])
    // An aggregate is moved by a write to the rows it counts, which this row
    // never sees.
    const agg = node.type === 'field' && aggregateEntry(ctx, model, node.name)
    if (agg) {
      reach.add(agg.target)
      read(model, [...agg.keys, ...(agg.self ?? []).map(s => s.name)])
      read(agg.target, agg.reads ?? ctx.schema.models.find(m => m.name === agg.target).fields.map(f => f.name))
      const join = agg.aggRef.through && ctx.schema.models.find(m =>
        [false, true].some(p => modelToTableName(m, p) === agg.aggRef.through.joinTable))
      if (join) { reach.add(join.name); read(join.name, join.fields.map(f => f.name)) }
    }
    // A write to any row a chain passes through moves the answer.
    let home = model
    for (const hop of (node.type === 'path' || node.type === 'some') ? node.via ?? [] : []) {
      const r = relationsOf(ctx, home)[hop]
      if (!r) break
      reach.add(r.targetModel)
      read(home, r.foreignKeys)
      read(r.targetModel, r.referencedKeys)
      home = r.targetModel
    }
    const homeRels = relationsOf(ctx, home)
    if (node.type === 'path' && homeRels[node.rel]) {
      reach.add(homeRels[node.rel].targetModel)
      read(home, homeRels[node.rel].foreignKeys)
      read(homeRels[node.rel].targetModel, [homeRels[node.rel].referencedKeys, node.name])
    }
    if (node.type === 'some' && homeRels[node.rel]) {
      reach.add(homeRels[node.rel].targetModel)
      read(home, homeRels[node.rel].referencedKeys)
      read(homeRels[node.rel].targetModel, homeRels[node.rel].foreignKeys)
      walk(node.where, homeRels[node.rel].targetModel, operation, model)
      return
    }
    if (node.type === 'check' && rels[node.field]) {
      read(model, rels[node.field].foreignKeys)
      read(rels[node.field].targetModel, rels[node.field].referencedKeys)
      delegate(rels[node.field].targetModel, node.operation ?? operation)
    }
    for (const v of Object.values(node)) if (v && typeof v === 'object') walk(v, model, operation, outer)
  }
  delegate(modelName, op)
  return { reach, columns }
}

// ─── What a removal takes with it ────────────────────────────────────────────
//
// The to-many relations of `modelName` whose rows its read verdict counts: the
// first hop of a `.some()`, and the rows an aggregate a rule names is computed
// off. Where removing the row also removes, detaches or stamps those rows, the
// verdict asked afterward answers for a row with no children, so `some()`
// turns false and `every()` true (`FJS-5154`).
export function readChildren(modelName, ctx) {
  const shape = shapeOf(ctx, modelName)
  const rules = shape.policy.read
  const out   = new Set()
  if (!rules) return out
  const toMany = rel => rel && rel.kind !== 'belongsTo'
  const walk = node => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) { for (const n of node) walk(n); return }
    if (node.type === 'some') {
      const rel = shape.relations[node.via?.[0] ?? node.rel]
      if (toMany(rel)) out.add(rel)
      // Below the hop every name is the child's.
      return
    }
    const agg = node.type === 'field' && aggregateEntry(ctx, modelName, node.name)
    if (agg) for (const rel of Object.values(shape.relations)) if (toMany(rel) && rel.targetModel === agg.target) out.add(rel)
    for (const v of Object.values(node)) if (v && typeof v === 'object') walk(v)
  }
  for (const { expr } of [...rules.allows, ...rules.denies]) walk(expr)
  return out
}

// ─── What a value reads ──────────────────────────────────────────────────────
//
// The models whose rows an `@from` on `modelName` is computed off, itself not
// included unless a field reads its own table. A write to one of them moves the
// value on a row of this model that the write never touched: a child
// removed leaves the parent row as it was and its count wrong on every screen
// holding it (`FJS-2632`). `through` is the parent a to-one column reads past.
export function fromReach(modelName, ctx) {
  const reach = new Set()
  for (const entry of Object.values(shapeOf(ctx, modelName).fromFields ?? {})) {
    if (entry.target) reach.add(entry.target)
    for (const m of entry.through ?? []) reach.add(m)
  }
  return [...reach].sort()
}

// The COLUMNS of each `fromReach` model the values read, by model: the key the
// child joins on, the aggregated column, the `where:` columns and the default
// filters. A write to a listed model that moves none of them leaves every value
// as it was. A model some value cannot narrow (a picked row, a join table, a
// to-one or @derived read) is absent, and its every write moves the value. A
// model counting its own rows also lists the key its children name.
export function fromColumns(modelName, ctx) {
  const out = new Map()
  const whole = new Set()
  for (const entry of Object.values(shapeOf(ctx, modelName).fromFields ?? {})) {
    for (const m of entry.through ?? []) whole.add(m)
    if (!entry.target) continue
    if (!entry.reads) { whole.add(entry.target); continue }
    let set = out.get(entry.target)
    if (!set) out.set(entry.target, set = new Set())
    for (const c of entry.reads) set.add(c)
    if (entry.target === modelName) for (const c of entry.keys ?? []) set.add(c)
  }
  const answer = {}
  for (const [model, set] of [...out].sort(([a], [b]) => a.localeCompare(b)))
    if (!whole.has(model)) answer[model] = [...set].sort()
  return answer
}

// Returns { sql, params } to AND-merge into a query WHERE, or null (no filter).
// Pass op = 'read' | 'update' | 'delete' for SQL-based enforcement.
// ─── One clock per evaluation ────────────────────────────────────────────────
// `now()` used to resolve where it was REACHED, so `startAt < now() && now() <
// endAt` bound two timestamps microseconds apart and a report had no single
// "as of" instant to reconcile against. Resolved once per policy evaluation and
// carried on a prototype view of ctx — O(1), and every nested compile (a
// `check(field)` delegation recurses) reads the same moment.
//
// `createClient({ now })` is the injection point: a test freezes it and a
// report pins it, which is the only way a time-dependent assertion is
// deterministic.
export function atOneInstant(ctx) {
  if (ctx?._now) return ctx
  const raw  = typeof ctx?.now === 'function' ? ctx.now() : new Date()
  const view = Object.create(ctx ?? null)
  view._now  = raw instanceof Date ? raw.toISOString() : String(raw)
  return view
}

// ─── A FIELD's predicate, as SQL ──────────────────────────────────────────────
//
// `@allow(read|write, …)` on a FIELD is a predicate, and `FJS-D129` rules
// that it is answered where the row is — the database — rather than in JS
// against whatever the caller sent. Two callers and two positions:
//
//   read   AND-ed into the query's top-level WHERE, so a row whose column this
//          caller may not read cannot be distinguished by filtering or sorting
//          on it (`FJS-442`)
//   write  the WHEN of a `CASE WHEN <pred> THEN ? ELSE col END` in a SET, so
//          the predicate reads the STORED row and a bulk update grades every
//          row separately (`FJS-433`)
//
// Several `@allow`s on one field are OR-ed, which is how allows compose
// everywhere else. Returns null when there is nothing to apply — no predicate,
// or a system context, which bypasses field policy exactly as it bypasses a
// row one.
/** @param {string} modelName @param {unknown[] | null | undefined} exprs @param {string} op @param {any} ctx @returns {{ sql: any, params: any[] } | null} */
export function compileFieldPredicate(modelName, exprs, op, ctx) {
  if (!exprs?.length) return null
  ctx = atOneInstant(ctx)
  if (ctx.isSystem) return null
  const both = eachStanding(ctx, half => compileFieldPredicate(modelName, exprs, op, half))
  if (both !== undefined) return both

  const params = []
  const parts  = exprs.map(expr =>
    compileSql(expr, params, ctx, modelName, op, new Set()))
    .filter(Boolean)

  if (!parts.length) return null
  return { sql: parts.length === 1 ? parts[0] : `(${parts.join(' OR ')})`, params }
}

// A caller with a delegate, compiled whole as each of the two and ANDed, the
// person's half first so the binds stay in text order (`FJS-262`). `undefined`
// where there is one caller and the ordinary path answers. A half that is null
// narrows nothing. Two halves that came out the same are one: a rule naming no
// claim, or only the id, costs what it costs an ordinary caller.
function eachStanding(ctx, compile) {
  const pair = standingCtxs(ctx)
  if (!pair) return undefined
  const [a, b] = pair.map(compile)
  if (!a || !b) return a ?? b ?? null
  if (a.sql === b.sql && a.params.length === b.params.length && a.params.every((p, i) => Object.is(p, b.params[i]))) return a
  return { sql: `((${a.sql}) AND (${b.sql}))`, params: [...a.params, ...b.params] }
}

export function buildPolicyFilter(modelName, op, ctx) {
  ctx = atOneInstant(ctx)
  const both = eachStanding(ctx, half => buildPolicyFilter(modelName, op, half))
  if (both !== undefined) return both && sqlFragment(both.sql, both.params)
  if (!rulesFor(modelName, op, ctx)) {
    if (ctx.policyDebug === 'verbose')
      plog(ctx, op, modelName, ctx.isSystem ? '[2mskipped (asSystem)[0m' : '[2mno policy[0m')
    return null
  }

  const params = []
  const sql    = buildFilterSql(modelName, op, params, ctx, new Set())
  if (!sql) return null

  // Guard BEFORE building the log strings — this path runs on every policied
  // query, and the template + per-param JSON.stringify were previously
  // evaluated even with policyDebug off.
  if (ctx.policyDebug) {
    plog(ctx, op, modelName,
      `[33m→ WHERE[0m (${sql})`,
      params.length ? `[2m[${params.map(p => JSON.stringify(p)).join(', ')}][0m` : ''
    )
  }
  return sqlFragment(sql, params)
}

// A model's table as this caller may read it: the FROM source for a statement
// that reads the rows of ANOTHER model to filter or sort its own. A column
// compared or sorted on is a column read, so a relation filter over the bare
// table returned a hidden row's values one comparison at a time (`FJS-4919`).
//
// A narrowed source rather than a term beside the join: the policy names its
// columns bare or by table name, and both stop resolving once a second table or
// an alias is in scope (`FJS-4920`). SQLite flattens it, so the join key still
// searches its index.
export function readableSource(modelName, table, ctx) {
  const policy = ctx.hasPolicies ? buildPolicyFilter(modelName, 'read', ctx) : null
  return policy
    ? sqlFragment(`(SELECT * FROM ${quoteIdent(table)} WHERE ${policy.sql})`, policy.params)
    : sqlFragment(quoteIdent(table))
}

// The SQL a row must satisfy for a guarded move to be made (`FJS-D1286`). It
// reads the STORED row, so it is AND-ed into the move's compare-and-swap and a
// guard that fails between the read and the write leaves the row unmoved.
// UNKNOWN refuses in both spellings: a related row that is absent says nothing
// either way, and a move is the thing being asked to happen.
export function compileMoveGuard(modelName, guard, ctx) {
  ctx = atOneInstant(ctx)
  const both = eachStanding(ctx, half => compileMoveGuard(modelName, guard, half))
  if (both !== undefined) return sqlFragment(both.sql, both.params)
  const params = []
  const sql    = compileSql(guard.expr, params, ctx, modelName, 'update', new Set())
  return sqlFragment(guard.when === 'unless' ? `COALESCE(NOT (${sql}), 0)` : `COALESCE((${sql}), 0)`, params)
}

/**
 * Does this policy admit this row, evaluated in JS — `{ ok }`, plus the
 * refusing rule's own message where it has one.
 *
 * **The one answer to that question**, because there are now three callers and
 * two of them are the boundary. `create` and `post-update` are checks — they
 * throw, and the row is refused or the write rolled back. `transitions()` is an
 * AFFORDANCE — it needs the same verdict and must not throw, because it is
 * answering *which buttons should this screen draw* (`FJS-495`). Written as two
 * copies they agreed for a while and then would not: deny-before-allow, an
 * empty `allows` meaning *no opinion* rather than *nobody*, and `asSystem()`
 * skipping outright are three rules, and a screen getting any of them wrong
 * offers a move the boundary refuses or hides one it allows.
 *
 * **It does not catch.** `evalJs` throws on a `check()` over a relation that is
 * not to-one, and at the boundary an undecidable policy must refuse rather than
 * pass — so the throw belongs to the caller. The affordance catches it and
 * answers permissively, which is what every other `x-*` affordance does and is
 * exactly the decision this function must not make on anyone's behalf.
 * @returns {{ ok: boolean, message?: any, rule?: string, parent?: any }}
 */
export function policyVerdict(modelName, row, ctx, op) {
  ctx = atOneInstant(ctx)
  // Both standings, and a `parent` refusal from either is still answered last.
  const pair = standingCtxs(ctx)
  if (pair) {
    const [person, delegate] = pair.map(half => policyVerdict(modelName, row, half, op))
    return [person, delegate].find(v => !v.ok && !v.parent) ?? (person.ok ? delegate : person)
  }
  const rules = rulesFor(modelName, op, ctx)
  if (!rules) {
    if (ctx.policyDebug === 'verbose')
      plog(ctx, op, modelName, ctx.isSystem ? '[2mskipped (asSystem)[0m' : '[2mno policy[0m')
    return { ok: true }
  }

  const { allows, denies } = rules

  // Deny first — an explicit deny wins over every allow beside it.
  //
  // A generated tenancy delegation that fires names a parent outside the
  // caller's tenant, missing or another tenant's, and is answered last, as a
  // missing parent: a hidden parent inside the tenant does not fire it, so
  // every other rule is still asked, or the next refusal tells the two apart.
  let parent
  for (const { expr, message, claim } of denies) {
    if (denyFires(evalJs(expr, ctx, row, modelName, op))) {
      // A caller carrying no tenant is refused as that, whatever parent it names.
      if (!(expr.type === 'not' && expr.expr.tenancy && ctx.auth?.[claim] != null))
        return { ok: false, message, rule: 'deny' }
      parent ??= { ok: false, message, rule: 'deny', parent: expr.expr.field }
    }
  }

  // An allow list is a whitelist ONLY once it is non-empty. A model with denies
  // and no allows admits everything the denies did not name.
  if (allows.length && !allows.some(({ expr }) => allowHolds(evalJs(expr, ctx, row, modelName, op))))
    return { ok: false, message: allows.find(({ message }) => message)?.message, rule: 'allow' }
  if (parent) return parent

  if (ctx.policyDebug === 'verbose') plog(ctx, op, modelName, '[32mallowed[0m')
  return { ok: true }
}

// Throws AccessDeniedError if the create policy denies the operation.
// Evaluates purely in JS against the data being created (no SQL — INSERT has no WHERE).
//
// Graded on the row as it will LAND: an omitted column with a literal @default
// is read at that default, because SQLite writes it there. Only an absent key
// is filled, so what the caller sent is graded as sent, and the payload itself
// is untouched, so the @guarded/@system refusals still see the caller's keys
// alone. The auth stamps are already applied by every caller (FJS-1402).
//
// Returns, rather than throws, a verdict whose only refusal is a generated
// tenancy delegation (`parent` names the relation): the caller answers it as a
// missing parent, where SQLite would refuse one, or the place it is thrown
// tells it from a hidden one (FJS-1704).
//
// `hidden` names the relations whose parent the caller cannot read, and
// `chains` the `chainKey`s whose grandparent it cannot; a path or a check()
// across either answers as across a missing parent (FJS-1712).
//
// `chains` is a pair of Sets where the caller has a delegate: a grandparent one
// standing reads and the other does not is absent for that one alone, or a rule
// asking `== null` passes for a standing that would have been refused.
export function checkCreatePolicy(modelName, data, ctx, hidden = null, chains = null) {
  if (Array.isArray(chains)) {
    ctx = atOneInstant(ctx)
    const [person, delegate] = standingCtxs(ctx).map((half, i) => {
      try { return { parent: checkCreatePolicy(modelName, data, half, hidden, chains[i]) } }
      catch (error) { return { error } }  // thrown below, once both have answered
    })
    const refused = person.error ?? delegate.error
    if (refused) throw refused
    return person.parent ?? delegate.parent
  }
  if (hidden?.size || chains?.size)
    ctx = Object.assign(Object.create(ctx), { _hiddenParents: new Set([...(hidden ?? []), ...(chains ?? [])]) })
  const v = policyVerdict(modelName, withLiteralDefaults(data, shapeOf(ctx, modelName).literalDefaults), ctx, 'create')
  if (v.ok) return
  plog(ctx, 'create', modelName, `[31mDENIED[0m (${v.rule === 'deny' ? '@@deny fired' : 'no @@allow passed'})`)
  if (v.parent) return v
  throw new AccessDeniedError(
    v.message ?? `Create denied by @@${v.rule} policy on "${modelName}"`,
    { model: modelName, operation: 'create' })
}

export function withLiteralDefaults(data, list) {
  if (!list?.length) return data
  let out = data
  for (const { field, value } of list)
    if (out?.[field] === undefined) out = { ...(out ?? {}), [field]: value }
  return out
}

// Whether a row sits in the caller's tenant, by its generated tenancy denies
// alone. Its whole read rule cannot answer it: a private row of the caller's
// own tenant fails that too (FJS-1319).
export function inCallerTenant(modelName, row, ctx) {
  ctx = atOneInstant(ctx)
  const pair = standingCtxs(ctx)
  if (pair) return pair.every(half => inCallerTenant(modelName, row, half))
  const rules = rulesFor(modelName, 'read', ctx, true)
  return !rules || !rules.denies.some(({ expr }) => denyFires(evalJs(expr, ctx, row, modelName, 'read')))
}

// Evaluates a post-update policy against a row object in JS.
// Call after the write, inside a transaction — throw to trigger rollback.
export function checkPostUpdatePolicy(modelName, row, ctx) {
  const v = policyVerdict(modelName, row, ctx, 'postUpdate')
  if (v.ok) return
  plog(ctx, 'postUpdate', modelName, `[31mDENIED[0m (${v.rule === 'deny' ? '@@deny fired' : 'no @@allow passed'}) — rolling back`)
  throw new AccessDeniedError(
    v.message ?? `Update denied by @@${v.rule} post-update policy on "${modelName}"`,
    { model: modelName, operation: 'postUpdate' })
}

// ─── SQL compiler ─────────────────────────────────────────────────────────────

function buildFilterSql(modelName, op, params, ctx, visited, tenancyOnly = false) {
  // Cycle guard. Two models each holding `@@allow(read, check(other))` are
  // deny-by-default whitelists on both sides, and re-entry compiling to '1' made
  // that pair readable by a stranger — measured. There is no sound answer to a
  // cycle, so it takes the direction every other refusal here takes; a chain
  // (A → B → C) never reaches this line.
  //
  // `delegationProblems` refuses the same shape at startup, so nothing reaching
  // here got past createClient — this is the floor under a policyMap assembled
  // some other way, and it is what makes the guard's direction (deny) the one
  // the refusal describes.
  if (visited.has(modelName)) return '0'
  const next = new Set([...visited, modelName])

  const rules = rulesFor(modelName, op, ctx, tenancyOnly)
  if (!rules) return null

  const { allows, denies } = rules
  if (!allows.length && !denies.length) return null

  const parts = []

  if (allows.length) {
    const sqls = allows.map(({ expr }) => compileSql(expr, params, ctx, modelName, op, next))
    parts.push(sqls.length === 1 ? sqls[0] : `(${sqls.join(' OR ')})`)
  }

  for (const deny of denies) {
    const pass = deny.tenantColumn && tenantColumnPass(deny, params, ctx, modelName, op, next)
    if (pass) { parts.push(pass); continue }
    const sql = compileSql(deny.expr, params, ctx, modelName, op, next)
    parts.push(`NOT (${sql})`)
  }

  return parts.length === 1 ? parts[0] : parts.join(' AND ')
}

// The generated tenant column deny fires on TRUE or UNKNOWN, so a row passes
// only when the caller holds a tenant claim and the column equals it. Spelled
// `NOT (... OR col != ?)` no index serves it and every scoped read scans every
// tenant's rows (FJS-1724); the pass form has the same truth table and `col = ?`
// is a term SQLite searches on. The claim is known when the statement is
// compiled, so the member claim or, failing it, the admission twin is the one
// compared; a caller holding neither binds the member claim's null and passes
// nothing. Any other deny compiles as written. A `@@tenant(admit:)` row also
// passes where its expression holds — the deny's `expr` already says so, and
// the pass is that expr's truth table, so leaving it out here hid every
// admitted row from SQL while the JS half let it through (FJS-3031).
function tenantColumnPass(deny, params, ctx, modelName, op, visited) {
  const member = claimValue(ctx, deny.claim, modelName)
  const twin   = tenantAdmission(deny.claim)
  const field  = member == null && claimValue(ctx, twin, modelName) != null ? twin : deny.claim
  const claim  = { type: 'auth', field }

  const present = compileSql({ type: 'compare', op: '!=', left: claim, right: { type: 'literal', value: null } }, params, ctx, modelName, op, visited)
  const equal   = compileSql({ type: 'compare', op: '==', left: { type: 'field', name: deny.tenantColumn }, right: claim }, params, ctx, modelName, op, visited)
  if (!deny.admit) return `(${present} AND ${equal})`
  return `((${present} AND ${equal}) OR (${compileSql(deny.admit, params, ctx, modelName, op, visited)}))`
}

function sqlOp(op) {
  return op === '==' ? '=' : op === '!=' ? '!=' : op
}

// ─── An encoded column inside a predicate ─────────────────────────────────────
// A `where` encodes its operand before comparing (client.js rewriteEncryptedWhere);
// a policy predicate must make the SAME translation, or the plaintext is compared
// against the stored bytes, nothing matches, and the model reads as empty for every
// caller with nothing raised. `comparisonEncoderFor` is the one owner of the choice
// of encoding, so the two paths cannot drift apart again.
//
// Only equality survives an encoding and a column under a random IV survives
// nothing. createClient refuses both against the schema, so a throw from here means
// a predicate reached the compiler some other way — it is a backstop, not the
// message a developer is meant to read.
function encodedCompare(node, params, ctx, modelName) {
  if (!ctx.enc?.key) return null

  const { left, right } = node
  const fieldNode = left.type === 'field' ? left : right.type === 'field' ? right : null
  if (!fieldNode) return null

  const col = relationColumn(relationsOf(ctx, modelName)[fieldNode.name], fieldNode.name, modelName)
  const enc = comparisonEncoderFor(shapeOf(ctx, modelName).fieldPolicy[col])
  if (!enc) return null

  const subject = `"${modelName}.${col}" is ${enc.label}`
  if (!enc.encode) throw new Error(
    `${subject} — the same value stores different bytes every write, so no operand can be encoded to match it. ` +
    `Declare it @encrypted(deterministic: true) or @hashed for a policy to compare it`)
  if (node.op !== '==' && node.op !== '!=') throw new Error(
    `${subject} — it can answer equality and cannot answer '${node.op}', because neither encoding preserves ordering`)

  const other = fieldNode === left ? right : left
  if (other.type === 'field') throw new Error(
    `${subject} — it is compared against the column "${other.name}", and only a value the policy can encode ` +
    `may be compared against an encoded column`)

  const raw = other.type === 'literal' ? other.value
            : other.type === 'auth'    ? claimValue(ctx, other.field, modelName)
            : other.type === 'now'     ? ctx._now
            : undefined
  if (raw === undefined) throw new Error(
    `${subject} — it is compared against something with no value to encode`)

  // An auth field the caller does not carry stays null, so the comparison is
  // against NULL and denies. That is the direction to fail in: encoding the
  // absence would match every row whose column holds the encoding of null.
  params.push(raw === null ? null : enc.encode(raw, ctx.enc.key))
  return `${fieldSql(ctx, modelName, fieldNode.name)} ${sqlOp(node.op)} ?`
}

// The left operand of `in` reduced to one bound value. A field there is a
// column on the row being tested, which json_each cannot compare against
// itself — `buildPolicyMap` refuses that shape at startup, so anything
// reaching here is an auth value, a literal or the clock.
function scalarOperand(node, ctx, modelName) {
  switch (node.type) {
    case 'auth':    return claimValue(ctx, node.field, modelName)
    case 'literal': return node.value
    case 'now':     return ctx._now
    case 'shift':   return shiftInstant(ctx._now, node)
    default:        return null
  }
}

// field → column for the model a policy is being compiled against, memoized per
// schema. `modelName` follows the recursion into a related model's policy, so
// the answer is that model's own map rather than the one we started from.
const _policyColumnMaps = new WeakMap()
function fieldColumnName(ctx, modelName, name) {
  return relationColumn(relationsOf(ctx, modelName)[name], name, modelName)
}

function policyColumn(schema, modelName, field) {
  if (!schema || !modelName) return field
  let byModel = _policyColumnMaps.get(schema)
  if (!byModel) _policyColumnMaps.set(schema, byModel = new Map())
  let map = byModel.get(modelName)
  if (map === undefined) {
    const model = schema.models?.find(m => m.name === modelName)
    map = model ? columnMapFor(model) : null
    byModel.set(modelName, map)
  }
  return map?.[field] ?? field
}

// A field, or a to-one relation's name, as the quoted column SQL reads. Every
// branch of `compileSql` that writes a column takes it from here: SQLite reads
// an unknown `"ident"` as a STRING, so a field name left in the SQL of a mapped
// model is never NULL and in no list, and a deny over it stops firing.
function fieldSql(ctx, modelName, name) {
  return quoteIdent(policyColumn(ctx.schema, modelName, fieldColumnName(ctx, modelName, name)))
}

// The `@from` entry a policy reads as a value, or null for a stored column. The
// subquery counts every child row that exists: it is built once per schema, and
// a reader's policy is bound per request (`FJS-D2240`).
function aggregateEntry(ctx, modelName, name) {
  const field = ctx.schema?.models?.find(m => m.name === modelName)?.fields.find(f => f.name === name)
  if (!isFromAggregate(field)) return null
  const entry = ctx.shapes ? shapeOf(ctx, modelName).fromFields?.[name] : null
  // Emitted as a quoted name, SQLite would compare against the string constant.
  if (!entry?.aggRef) throw new Error(`${modelName}.${name}: a policy reads this @from through the client's subquery, and none was built`)
  return entry
}

// Correlated on the outer table by name, as `pathSql` and `check()` are.
function aggregateSql(entry, ctx, modelName) {
  const def = ctx.schema.models.find(m => m.name === modelName)
  return entry.subquerySqlFor(quoteIdent(modelToTableName(def, false)))
}

// A column one or two to-one hops away, as a correlated scalar subquery (`FJS-D1027`).
//
// Same correlation `check()` builds and for the same reason — the relation's
// key is known at compile time, so the join is derivable and the copied column
// it replaces was a restatement. It differs from `check()` in ONE answer, and
// deliberately: an absent foreign key ALLOWS there, because `check(parent)`
// delegates a policy and a row naming no parent is not a row naming somebody
// else's. A path yields a VALUE, so an absent parent is an absent value —
// SQL's NULL, which an @@allow fails closed on and a @@deny fires on. Nothing
// extra is written to get that: a scalar subquery over no row IS NULL.
//
// The correlation names the outer TABLE. A model name is not a table name
// (`model LogLine` is `log_line`), and the column is `@map`'s, since an unknown
// quoted identifier is a STRING CONSTANT to SQLite rather than an error
// (`FJS-761`). One hop is a chain of one, so its table is aliased too: on a
// self-relation the outer name would otherwise resolve to the parent.
function pathSql(node, ctx, modelName, bound = false) {
  const hops = chainHops(ctx, modelName, [...(node.via ?? []), node.rel], node)
  const last = hops.at(-1)
  const { from, where } = chainSql(ctx, modelName, hops, bound)
  const sql = `(SELECT ${quoteIdent(last.alias)}.${quoteIdent(policyColumn(ctx.schema, last.rel.targetModel, node.name))} FROM ${from} WHERE ${where})`
  // A subquery drops the column's collation, so `team.name == ?` over a
  // `@collate(nocase)` name compared in BINARY.
  const collation = pathCollation(node, ctx, modelName)
  return collation ? `(${sql} COLLATE ${collation.toUpperCase()})` : sql
}

// Does ANY row of a to-many relation satisfy the condition (`FJS-D566`) — a
// correlated EXISTS, the SQL the query where builds for `{ rel: { some } }`
// (`relationFilterOn` in client.js), and like it a soft-deleted row is not one
// of the relation's rows: a removed membership would otherwise go on granting.
//
// The child is ALIASED because a self-relation (`User.reports User[]`) names
// one table on both sides, and unaliased the correlation compares the child
// with itself. The condition compiles unqualified against the child model: the
// subquery is the innermost scope, so a bare column resolves to the alias, and
// startup refused every name the child does not have.
//
// `bound` is `evalSome`'s case — one row in hand and no outer table, so it is
// the parent's key, which the caller has already pushed. A `this.col` then
// reads the parent's STORED column by that key, as the correlated half does.
function someSql(node, params, ctx, modelName, op, visited, bound = null) {
  const schema = ctx.schema
  if (node.via) return chainedSomeSql(node, params, ctx, modelName, op, visited, bound)
  const rel = relationsOf(ctx, modelName)[node.rel]
  if (!rel || rel.kind !== 'hasMany')
    throw new Error(`${modelName}.${node.rel}.some(…): only a to-many (hasMany) relation is tested with some()`)

  const selfDef     = schema?.models?.find(m => m.name === modelName)
  const targetDef   = schema?.models?.find(m => m.name === rel.targetModel)
  const selfTable   = selfDef   ? modelToTableName(selfDef, false)   : modelName
  const targetTable = targetDef ? modelToTableName(targetDef, false) : rel.targetModel
  const corr        = rel.foreignKeys.map((f, i) =>
    `"__some"."${policyColumn(schema, rel.targetModel, f)}" = ` +
    (bound ? '?' : `"${selfTable}"."${policyColumn(schema, modelName, rel.referencedKeys[i])}"`)).join(' AND ')
  const live        = shapeOf(ctx, rel.targetModel).softDelete
    ? ` AND "__some"."${policyColumn(schema, rel.targetModel, 'deletedAt')}" IS NULL` : ''
  const outer = { model: modelName, table: selfTable, keys: rel.referencedKeys, key: bound }
  const cond  = compileSql(node.where, params, Object.assign(Object.create(ctx), { _outer: outer }), rel.targetModel, op, visited)

  return quantified(node, `"${targetTable}" AS "__some" WHERE ${corr}${live}`, cond)
}

// ─── Chains (`FJS-D1027`) ──────────────────────────────────────────────────────
//
// One or two to-one hops, then a column or a `.some(…)`. Every hop's table is aliased,
// so a chain that passes back through the table the rule is declared on cannot
// capture the outer row's name; the joins are on the relations' keys, every
// pair of a composite one (`FJS-2790`), so each hop is a primary-key or
// indexed-foreign-key lookup.

const tableOf = (ctx, model) => {
  const def = ctx.schema?.models?.find(m => m.name === model)
  return def ? modelToTableName(def, false) : model
}

function chainHops(ctx, modelName, names, node) {
  const hops = []
  let from = modelName
  for (const name of names) {
    const rel = relationsOf(ctx, from)[name]
    // Startup refuses this by name; a throw here means a predicate reached
    // the compiler some other way.
    if (rel?.kind !== 'belongsTo')
      throw new Error(`${modelName}.${relPath(node)}: a policy chain crosses to-one (belongsTo) relations`)
    hops.push({ rel, from, alias: `__h${hops.length + 1}` })
    from = rel.targetModel
  }
  return hops
}

// `from` joins the hops; `where` ties the first to the row the rule is about —
// its outer table, or `?` for each foreign key when `bound` (the JS half binds
// the row's values in the order the keys are listed).
function chainSql(ctx, modelName, hops, bound) {
  const col = (model, f) => `${quoteIdent(policyColumn(ctx.schema, model, f))}`
  const self = `${quoteIdent(tableOf(ctx, modelName))}`
  const from = hops.map((h, i) => {
    const t = `${quoteIdent(tableOf(ctx, h.rel.targetModel))} AS ${quoteIdent(h.alias)}`
    if (!i) return t
    const prev = hops[i - 1]
    return `JOIN ${t} ON ` + h.rel.referencedKeys.map((r, j) =>
      `${quoteIdent(h.alias)}.${col(h.rel.targetModel, r)} = ${quoteIdent(prev.alias)}.${col(h.from, h.rel.foreignKeys[j])}`).join(' AND ')
  }).join(' ')
  const first = hops[0]
  const where = first.rel.referencedKeys.map((r, j) =>
    `${quoteIdent(first.alias)}.${col(first.rel.targetModel, r)} = ` +
    (bound ? '?' : `${self}.${col(modelName, first.rel.foreignKeys[j])}`)).join(' AND ')
  return { from, where }
}

// `bound` is the row in hand (`evalSome`'s case): its first-hop foreign key is
// pushed here, ahead of the condition's own parameters, because it is written
// ahead of them. Where the to-many hangs off the key the last hop points at —
// `invoice.organization.memberships`, both on `organization.id` — the last hop
// is read as its foreign key and its table is never joined.
function chainedSomeSql(node, params, ctx, modelName, op, visited, bound) {
  const schema = ctx.schema
  const hops = chainHops(ctx, modelName, node.via, node)
  const home = hops.at(-1).rel.targetModel
  const rel  = relationsOf(ctx, home)[node.rel]
  if (!rel || rel.kind !== 'hasMany')
    throw new Error(`${modelName}.${relPath(node)}.some(…): only a to-many (hasMany) relation is tested with some()`)

  const col  = (model, f) => `${quoteIdent(policyColumn(schema, model, f))}`
  const last = hops.at(-1)
  const collapse = rel.referencedKeys.every(r => last.rel.referencedKeys.includes(r))
  const kept = collapse ? hops.slice(0, -1) : hops
  const self = `${quoteIdent(tableOf(ctx, modelName))}`
  // The parent's key, column by column, as the to-many's foreign key reads it.
  const parentKey = rel.referencedKeys.map(r => {
    if (!collapse) return `${quoteIdent(last.alias)}.${col(home, r)}`
    const fk = last.rel.foreignKeys[last.rel.referencedKeys.indexOf(r)]
    if (kept.length) return `${quoteIdent(kept.at(-1).alias)}.${col(last.from, fk)}`
    if (bound) { params.push(bound[fk] ?? null); return '?' }
    return `${self}.${col(modelName, fk)}`
  })
  const corr = rel.foreignKeys.map((f, i) => `"__some".${col(rel.targetModel, f)} = ${parentKey[i]}`).join(' AND ')
  const live = shapeOf(ctx, rel.targetModel).softDelete
    ? ` AND "__some".${col(rel.targetModel, 'deletedAt')} IS NULL` : ''
  const child = `${quoteIdent(tableOf(ctx, rel.targetModel))} AS "__some"`

  let scope
  if (kept.length) {
    const { from, where } = chainSql(ctx, modelName, kept, !!bound)
    if (bound) params.push(...kept[0].rel.foreignKeys.map(f => bound[f] ?? null))
    scope = `${from} JOIN ${child} ON ${corr} WHERE ${where}`
  } else {
    scope = `${child} WHERE ${corr}`
  }
  // `this.col` is the row the rule is declared on, whichever hop the test
  // reached — read from the outer table, or from the row in hand.
  const outer = { model: modelName, table: tableOf(ctx, modelName), row: bound }
  const cond  = compileSql(node.where, params, Object.assign(Object.create(ctx), { _outer: outer }), rel.targetModel, op, visited)
  return quantified(node, `${scope}${live}`, cond)
}

function compileSql(node, params, ctx, modelName, op, visited) {
  const schema = ctx.schema
  // The branches below that quote a field's column take only a stored one; an
  // aggregate reaches them through its subquery instead.
  const column = (n) => n.type === 'field' && !aggregateEntry(ctx, modelName, n.name)
  switch (node.type) {

    case 'or':
      return `(${compileSql(node.left, params, ctx, modelName, op, visited)} OR ${compileSql(node.right, params, ctx, modelName, op, visited)})`

    case 'and':
      return `(${compileSql(node.left, params, ctx, modelName, op, visited)} AND ${compileSql(node.right, params, ctx, modelName, op, visited)})`

    case 'not':
      return `NOT (${compileSql(node.expr, params, ctx, modelName, op, visited)})`

    case 'literal':
      if (node.value === null)  return 'NULL'
      if (node.value === true)  return '1'
      if (node.value === false) return '0'
      params.push(node.value)
      return '?'

    case 'field': {
      // The JS half needs no counterpart to the column map: `evalJs` reads a
      // row that is already field-keyed.
      //
      // A `belongsTo` name is the RELATION and the value is on its foreign key,
      // as every other operand position already reads it; left alone it is the
      // same unknown identifier, and `owner == auth().id` admitted no row.
      const agg = aggregateEntry(ctx, modelName, node.name)
      if (agg) return aggregateSql(agg, ctx, modelName)
      return fieldSql(ctx, modelName, node.name)
    }

    case 'path':
      return pathSql(node, ctx, modelName)

    case 'some':
      return someSql(node, params, ctx, modelName, op, visited)

    // The parent row's column inside its `rel.some(…)` (`FJS-D1027`). The child
    // is aliased, so the table name is the outer row even on a self-relation.
    case 'this': {
      const o = ctx._outer
      if (!o) throw new Error(`${modelName}: 'this.${node.name}' is read only inside a 'rel.some(…)'`)
      const t   = quoteIdent(o.table)
      const col = `${t}.${quoteIdent(policyColumn(schema, o.model, fieldColumnName(ctx, o.model, node.name)))}`
      if (o.row) { params.push(o.row[fieldColumnName(ctx, o.model, node.name)] ?? null); return '?' }
      if (!o.key) return col
      params.push(...o.key)
      return `(SELECT ${col} FROM ${t} WHERE ` +
             `${o.keys.map(k => `${t}.${quoteIdent(policyColumn(schema, o.model, k))} = ?`).join(' AND ')})`
    }

    case 'auth':
      params.push(claimValue(ctx, node.field, modelName))
      return '?'

    case 'now':
      params.push(ctx._now)
      return '?'

    // The moved instant is bound like the instant itself, computed by the
    // function the JS interpreter calls, so the halves cannot land on different
    // rows.
    case 'shift':
      params.push(shiftInstant(ctx._now, node))
      return '?'

    // CASE WHEN … THEN … ELSE … END. Params are pushed in emission order —
    // condition, then, else — because positional binds make the order the
    // correctness, and a CASE is the one node here whose operands are not all
    // on one side of an operator.
    case 'ternary': {
      const c = compileSql(node.cond, params, ctx, modelName, op, visited)
      const t = compileSql(node.then, params, ctx, modelName, op, visited)
      const e = compileSql(node.else, params, ctx, modelName, op, visited)
      return `CASE WHEN ${c} THEN ${t} ELSE ${e} END`
    }

    // Params left then right, the order the operands are emitted in.
    case 'arith': {
      const L = compileSql(node.left,  params, ctx, modelName, op, visited)
      const R = compileSql(node.right, params, ctx, modelName, op, visited)
      return `(${L} ${node.op} ${R})`
    }

    case 'round':
      return `round(${compileSql(node.expr, params, ctx, modelName, op, visited)})`

    case 'compare': {
      const { left, right } = node

      // ── membership ────────────────────────────────────────────────────────
      // `X in LIST`: the right operand is always the list, whichever side it
      // lives on. Three sources, three shapes of SQL, and the empty case is the
      // one that has to be said out loud — `IN ()` is a syntax error, and
      // nothing is in a list that is empty.
      //
      // A claim the caller does not hold is UNKNOWN on either side, never the
      // empty list: read as `0`, a deny over it did not fire and the row was
      // let through (`FJS-4983`).
      if (node.op === 'in') {
        if (left.type === 'auth' && claimValue(ctx, left.field, modelName) == null) return 'NULL'
        // the list is an array column one hop away — json_each takes an
        // expression, so the correlated subquery goes where the column went.
        if (right.type === 'path') {
          params.push(scalarOperand(left, ctx, modelName))
          return `EXISTS (SELECT 1 FROM json_each(${pathSql(right, ctx, modelName)}) WHERE value = ?)`
        }
        // the list is an array COLUMN on the row
        if (right.type === 'field') {
          params.push(scalarOperand(left, ctx, modelName))
          // json_each over the stored document, the same SQL `where: { col: { has } }`
          // compiles to — one definition of what membership means in SQLite.
          return `EXISTS (SELECT 1 FROM json_each(${fieldSql(ctx, modelName, right.name)}) WHERE value = ?)`
        }
        // the list is on the principal, or written literally
        const items = right.type === 'list'
          ? right.items
          : right.type === 'auth'
            ? claimValue(ctx, right.field, modelName)
            : undefined
        // A claim is a list only when it IS an array: a scalar named where a
        // list is read is a principal built wrong, and wrapping it admits the
        // one row the JS half refuses.
        if (right.type === 'auth' && !Array.isArray(items)) return 'NULL'
        const list = Array.isArray(items) ? items : []
        if (!list.length) return '0'
        const L = column(left)
          ? fieldSql(ctx, modelName, left.name)
          : compileSql(left, params, ctx, modelName, op, visited)
        // `pathSql` is reached through the line above, which is what keeps the
        // parameter ORDER right: the subquery binds nothing, so the list's
        // values stay the only params and they are pushed after it. A column
        // takes `inList`; a path is an expression whose affinity the cast would
        // not match, so it keeps the bound list.
        if (column(left)) return inList(L, list, params)
        params.push(...list)
        return `${L} IN (${list.map(() => '?').join(', ')})`
      }

      // auth() == null  /  auth() != null
      //
      // Only the claim's presence is bound: a list claim pushed whole is one
      // parameter bun:sqlite refuses, or is spread into binds the statement
      // does not have (`FJS-4200`).
      if (left.type === 'auth' && right.type === 'literal' && right.value === null) {
        params.push(claimValue(ctx, left.field, modelName) == null ? null : 1)
        return node.op === '==' ? '? IS NULL' : '? IS NOT NULL'
      }
      if (right.type === 'auth' && left.type === 'literal' && left.value === null) {
        params.push(claimValue(ctx, right.field, modelName) == null ? null : 1)
        return node.op === '==' ? '? IS NULL' : '? IS NOT NULL'
      }

      // field == null  /  field != null
      //
      // SQLite answers NULL — never true — for `"col" = NULL`, so a policy
      // written this way filtered every row out and raised nothing: an empty
      // screen with a 200, which is the failure mode `@@allow` has by design.
      // The JS evaluator below compares with `===` and always got this right,
      // so create ALLOWED a row that read then hid.
      if (column(left) && right.type === 'literal' && right.value === null) {
        return `${fieldSql(ctx, modelName, left.name)} ${node.op === '==' ? 'IS NULL' : 'IS NOT NULL'}`
      }
      if (column(right) && left.type === 'literal' && left.value === null) {
        return `${fieldSql(ctx, modelName, right.name)} ${node.op === '==' ? 'IS NULL' : 'IS NOT NULL'}`
      }
      // Same sentence one hop away. A subquery answers NULL for an absent
      // parent AND for a parent whose column is null, and `= NULL` is never
      // true for either, so without this the predicate keeps no row and says
      // nothing — the exact shape the two branches above exist for.
      if (left.type === 'path' && right.type === 'literal' && right.value === null)
        return `${pathSql(left, ctx, modelName)} ${node.op === '==' ? 'IS NULL' : 'IS NOT NULL'}`
      if (right.type === 'path' && left.type === 'literal' && left.value === null)
        return `${pathSql(right, ctx, modelName)} ${node.op === '==' ? 'IS NULL' : 'IS NOT NULL'}`
      // Any other operand — a sum, a ternary — is the same trap: `(a * b) = NULL`
      // keeps no row where the JS half answers the presence test.
      const isNull = (n) => n.type === 'literal' && n.value === null
      if (isNull(left) || isNull(right)) {
        const other = isNull(right) ? left : right
        return `(${compileSql(other, params, ctx, modelName, op, visited)}) ${node.op === '==' ? 'IS NULL' : 'IS NOT NULL'}`
      }

      // A column holding encoded bytes is compared against the operand encoded the
      // same way — after the null branches above, which stay a plain IS NULL.
      const encoded = encodedCompare(node, params, ctx, modelName)
      if (encoded) return encoded

      // field == auth()  →  resolve FK if it's a belongsTo relation
      if (column(left) && right.type === 'auth' && right.field === null) {
        params.push(ctx.auth?.id ?? null)
        return `${fieldSql(ctx, modelName, left.name)} ${sqlOp(node.op)} ?`
      }
      if (column(right) && left.type === 'auth' && left.field === null) {
        params.push(ctx.auth?.id ?? null)
        return `${fieldSql(ctx, modelName, right.name)} ${sqlOp(node.op)} ?`
      }

      const L = compileSql(left,  params, ctx, modelName, op, visited)
      const R = compileSql(right, params, ctx, modelName, op, visited)
      return `${L} ${sqlOp(node.op)} ${R}`
    }

    case 'check': {
      const rel = relationsOf(ctx, modelName)[node.field]
      if (!rel || rel.kind !== 'belongsTo')
        throw new Error(`check(${node.field}): only to-one (belongsTo) relations are supported in policy expressions`)

      const targetModel = rel.targetModel
      const checkOp     = node.operation ?? op   // default to containing rule's operation
      const subParams   = []
      const subSql      = buildFilterSql(targetModel, checkOp, subParams, ctx, visited, !!node.tenancy)

      params.push(...subParams)

      const targetDef   = schema.models.find(m => m.name === targetModel)
      const targetTable = targetDef ? modelToTableName(targetDef, false) : targetModel

      if (!subSql) return '1'   // target has no policy — allow

      // The correlation names the OUTER TABLE, and a table name is not a model
      // name: `model LogLine` is table `log_line`, so `"LogLine"."deployId"` is
      // `no such column`. Single-word models hid it — `Deploy` matches `deploy`
      // because SQLite compares identifiers case-insensitively (FJS-333).
      const selfDef   = schema.models.find(m => m.name === modelName)
      const selfTable = selfDef ? modelToTableName(selfDef, false) : modelName

      // An ABSENT foreign key allows, in SQL exactly as it does in JS. Without
      // the guard the EXISTS is simply false for a null column, so a delegated
      // child with an OPTIONAL parent — a dashboard widget with no server, a
      // note on no document — was invisible to every scoped read while
      // `evalCheck` allowed the same row on write. Two implementations of one
      // rule, disagreeing, and `verifyRowPolicies` skips a `check()` policy by
      // name, so the net that grades the other rules could not see this one.
      // A composite key with any column NULL references nothing (MATCH SIMPLE).
      const ownCol    = (f) => policyColumn(schema, modelName, f)
      const targetCol = (f) => policyColumn(schema, targetModel, f)
      const absent = rel.foreignKeys.map(f => `"${selfTable}".${quoteIdent(ownCol(f))} IS NULL`).join(' OR ')
      return `(${absent} OR EXISTS (SELECT 1 FROM "${targetTable}" WHERE ${pairsOn(rel.foreignKeys, `"${selfTable}".`, rel.referencedKeys, `"${targetTable}".`, ownCol, targetCol)} AND (${subSql})))`
    }

    default:
      throw new Error(`Unknown policy AST node type: ${node.type}`)
  }
}

// ─── check() outside a WHERE ─────────────────────────────────────────────────
//
// `check(parent)` delegates to another model's policy. In a WHERE it compiles to
// a correlated EXISTS, which is exact. In the JS evaluator — create, and
// post-update — there is no WHERE to correlate against, so it used to answer
// `true` conservatively: the rule held for read, update and delete and permitted
// a cross-tenant CREATE in silence. Half-enforcement in the one feature whose
// whole job is enforcement, and the reason tenancy could not generate a rule for
// a model scoped only through its parent (FJS-282).
//
// So the row is looked up. The foreign key is in the data being written, the
// target's own filter is what `buildFilterSql` already builds for the WHERE, and
// bun:sqlite is synchronous — the same SQL, run uncorrelated:
//
//   SELECT 1 FROM "<target>" WHERE "<referencedKeys…>" = ? AND (<target policy>) LIMIT 1
//
// Reads go through `ctx.readDb`, which routes to the write connection while a
// transaction is open — a create inside one has to see rows that transaction
// wrote, or a parent and child created together would deny the child.
//
// An ABSENT foreign key allows. On create it is the same answer the tenant
// column gets: the stamp has not run, and a row naming no parent is not a row
// naming somebody else's. SQLite refuses it afterwards if the column is
// required, which is the check that belongs to the column rather than to a
// policy.
function evalCheck(node, ctx, data, modelName, op) {
  const rel = relationsOf(ctx, modelName)[node.field]
  // Same refusal compileSql makes, so the two halves cannot disagree about what
  // check() accepts.
  if (!rel || rel.kind !== 'belongsTo')
    throw new Error(`check(${node.field}): only to-one (belongsTo) relations are supported in policy expressions`)

  const key = rel.foreignKeys.map(f => data?.[f])
  if (key.some(v => v == null)) return true

  const schema = ctx.schema
  const db     = ctx.readDbFor?.(rel.targetModel) ?? ctx.readDb
  // No schema and no connection is a caller evaluating a policy outside a
  // client — the old conservative answer is the only one available there.
  if (!schema || !db?.query) return true

  const targetDef = schema.models.find(m => m.name === rel.targetModel)
  if (!targetDef) return true
  const targetTable = modelToTableName(targetDef, false)

  const checkOp = node.operation ?? op ?? 'read'
  const params  = []
  const subSql  = buildFilterSql(rel.targetModel, checkOp, params, ctx, new Set([modelName]), !!node.tenancy)
  if (!subSql) return true   // target has no policy — allow, as compileSql does
  // The lookup below finds a row the caller cannot read, where a missing one
  // finds none (FJS-1712).
  if (ctx._hiddenParents?.has(node.field)) return false

  const keyed = rel.referencedKeys.map(r => `"${targetTable}"."${r}" = ?`).join(' AND ')
  const sql = `SELECT 1 FROM "${targetTable}" WHERE ${keyed} AND (${subSql}) LIMIT 1`
  const hit = db.query(sql).get(...key, ...params)
  if (ctx.policyDebug === 'verbose')
    plog(ctx, checkOp, modelName, `\x1b[2mcheck(${node.field}) → ${hit ? 'allowed' : 'denied'}\x1b[0m`, `(${sql})`)
  return !!hit
}

// One hop, evaluated. `create` has no WHERE to correlate against, so the row is
// looked up the way `evalCheck` looks one up — the foreign key is in the data
// being written, and bun:sqlite is synchronous.
//
// Where this DIFFERS from evalCheck is the answer when the hop cannot be made,
// and the difference is the node's type rather than a change of mind.
// `check()` is a PREDICATE and answers `true` conservatively; a path yields a
// VALUE, and this language already spells *absent* as `null` with SQL's three
// values over it — so an @@allow fails closed and an @@deny fires, which is the
// direction the cost of being wrong points in. It is also the same answer the
// SQL half gives, where a scalar subquery over no row IS NULL: one language,
// two compilers, `FJS-195`'s rule.
//
// `ctx.readDb` routes to the write connection while a transaction is open, or a
// parent and child created together would deny the child.
function evalPath(node, ctx, data, modelName) {
  if (node.via) return evalChain(node, ctx, data, modelName, 'path')
  const rel = relationsOf(ctx, modelName)[node.rel]
  if (!rel || rel.kind !== 'belongsTo') return null

  const key = rel.foreignKeys.map(f => data?.[f])
  if (key.some(v => v == null)) return null
  // The lookup below reads past the parent's own rules, so a parent the caller
  // cannot read is absent here, or the rule answers by its column (FJS-1712).
  if (ctx._hiddenParents?.has(node.rel)) return null

  const schema = ctx.schema
  const db     = ctx.readDbFor?.(rel.targetModel) ?? ctx.readDb
  if (!schema || !db?.query) return null

  const targetDef = schema.models?.find(m => m.name === rel.targetModel)
  if (!targetDef) return null
  const targetTable = modelToTableName(targetDef, false)
  const col   = policyColumn(schema, rel.targetModel, node.name)
  const keyed = rel.referencedKeys.map(r => `"${policyColumn(schema, rel.targetModel, r)}" = ?`).join(' AND ')

  const row = db.query(`SELECT "${col}" AS v FROM "${targetTable}" WHERE ${keyed} LIMIT 1`).get(...key)
  return row?.v ?? null
}

// `rel.some(…)` for one row, where there is no outer table to correlate
// against — create, post-update, and a broadcast graded by `$readAs`. The SAME
// SQL the WHERE runs, with the parent's key bound instead of correlated, so the
// two halves cannot come to disagree about which child counts — `evalCheck`'s
// approach, for `evalCheck`'s reason.
//
// A row with no key has no children: false for `some`, which is what the
// EXISTS answers for it too. On create that is the ordinary case — nothing can
// point at a row that does not exist yet — so a create rule that needs a
// member fails closed, and an `every`/`none` rule passes, as NOT EXISTS does.
function evalSome(node, ctx, data, modelName, op) {
  if (node.via) return evalChain(node, ctx, data, modelName, 'some', op)
  const rel = relationsOf(ctx, modelName)[node.rel]
  if (!rel || rel.kind !== 'hasMany')
    throw new Error(`${modelName}.${node.rel}.${quantifierOf(node)}(…): only a to-many (hasMany) relation is tested with some()`)

  const key = rel.referencedKeys.map(r => data?.[r])
  if (key.some(v => v == null)) return quantifierOf(node) !== 'some'

  const schema = ctx.schema
  const db     = ctx.readDbFor?.(modelName) ?? ctx.readDb
  if (!schema || !db?.query) return null

  const params = [...key]
  const sql    = `SELECT ${someSql(node, params, ctx, modelName, op, new Set([modelName]), key)} AS hit`
  const hit    = db.query(sql).get(...params)?.hit
  if (ctx.policyDebug === 'verbose')
    plog(ctx, op ?? 'read', modelName, `\x1b[2m${node.rel}.${quantifierOf(node)}(…) →${hit ? 'true' : 'false'}\x1b[0m`, `(${sql})`)
  return !!hit
}

// A chain for one row: the SQL half's own subquery with the row's first-hop key
// bound, so the halves walk the same joins. No first hop is no row at the end —
// a path answers null, a `.some(…)` false and an `.every(…)`/`.none(…)` true,
// as the correlated half does. A parent or grandparent the caller cannot read
// answers the same (FJS-1712).
function evalChain(node, ctx, data, modelName, kind, op) {
  const absent = kind === 'path' ? null : quantifierOf(node) !== 'some'
  const first  = relationsOf(ctx, modelName)[node.via[0]]
  if (first?.kind !== 'belongsTo') return absent
  const key = first.foreignKeys.map(f => data?.[f])
  if (key.some(v => v == null)) return absent
  const second = kind === 'path' ? node.rel : node.via[1]
  if (ctx._hiddenParents?.has(node.via[0])) return absent
  if (second != null && ctx._hiddenParents?.has(chainKey(node.via[0], second))) return absent

  const db = ctx.readDbFor?.(first.targetModel) ?? ctx.readDb
  if (!ctx.schema || !db?.query) return null

  if (kind === 'path') {
    const sql = `SELECT ${pathSql(node, ctx, modelName, true)} AS v`
    return db.query(sql).get(...key)?.v ?? null
  }
  const params = []
  const sql    = `SELECT ${someSql(node, params, ctx, modelName, op, new Set([modelName]), data)} AS hit`
  const hit    = db.query(sql).get(...params)?.hit
  if (ctx.policyDebug === 'verbose')
    plog(ctx, op ?? 'read', modelName, `\x1b[2m${relPath(node)}.${quantifierOf(node)}(…) →${hit ? 'true' : 'false'}\x1b[0m`, `(${sql})`)
  return !!hit
}

// ─── JS evaluator (create + post-update) ──────────────────────────────────────
// Evaluates a policy expression against a data/row object in JavaScript.
// Used when there's no WHERE clause available (create) or for post-update checks.

// ─── SQL's three values, in the interpreter that has only two ────────────────
//
// The SQL half and the JS half are one policy language and they disagreed about
// ONE value: absent. `NULL = 1` is NULL, `NOT (NULL)` is NULL, and a WHERE that
// is NULL keeps no row — so a deny naming a claim the caller does not carry
// DENIES on read, update and delete. In JS the same expression was `null ===
// true`, which is `false`, so the deny did not fire and create allowed it
// (`FJS-668`). Same rule, same caller, opposite answers, decided by which verb
// asked — which is `FJS-195`'s shape and is why the two halves are one language.
//
// So `null` propagates here the way it does in SQLite, and the verdict asks for
// TRUE rather than for truthiness. It is not the typo case — that is refused at
// startup now — it is the ordinary one: an anonymous caller, or a claim a
// resolver only sets on some requests.
//
// `truth()` and not `Boolean()` at the edges: the language admits a predicate
// that is not a boolean (`@@allow(read, auth())`), and SQLite coerces those
// the same way, so only NULL is special.


// Which half refused a transition: `client.js` `transitions()` returns one of these, or null
// when allowed. Listed here for readers that must name the set (`litestone spec`).
export const REFUSED_BY = ['system', 'gate', 'capability', 'policy', 'guard']

// Does this rule fire? An ALLOW is a whitelist and only TRUE admits; a DENY
// excludes on TRUE and on UNKNOWN alike, because `AND NOT (NULL)` keeps no row.
export const allowHolds = (v) => truth(v) === true
export const denyFires  = (v) => truth(v) !== false

// An aggregate the predicate names, read by the subquery the WHERE inlines with
// the row's key bound in place of the outer table, so both halves count the
// same children. A hydrated row's value is recounted under the caller's policy
// and is not the one the SQL half reads (`FJS-D2240`). A row with no key yet
// has no children.
function withAggregates(node, ctx, data, modelName) {
  const entries = new Map()
  ;(function walk(n) {
    if (!n || typeof n !== 'object' || n.type === 'some' || n.type === 'check') return
    if (Array.isArray(n)) { n.forEach(walk); return }
    if (n.type === 'field' && !entries.has(n.name)) {
      const entry = aggregateEntry(ctx, modelName, n.name)
      if (entry) entries.set(n.name, entry)
    }
    for (const v of Object.values(n)) walk(v)
  })(node)
  if (!entries.size) return data
  const db  = ctx.readDbFor?.(modelName) ?? ctx.readDb
  const out = { ...data }
  for (const [name, entry] of entries) {
    if (!db?.query) { out[name] = null; continue }
    const self = (entry.self ?? []).filter(s => !entry.keys.includes(s.name))
    const row = `(SELECT ${[...entry.keys.map(k => policyColumn(ctx.schema, modelName, k)), ...self.map(s => s.column)].map(k => `? AS ${quoteIdent(k)}`).join(', ')}) AS "_row"`
    const v   = db.query(`SELECT ${entry.subquerySqlFor('"_row"')} AS v FROM ${row}`)
      .get(...entry.keys.map(k => data?.[k] ?? null), ...self.map(s => data?.[s.name] ?? null))?.v ?? null
    out[name] = entry.isBool && v != null ? !!v : v
  }
  return out
}

/** @param {string | null} [op] the verb asking — `null` for a field predicate */
export function evalJs(node, ctx, data, modelName, op = null) {
  if (isDelegated(ctx.auth)) throw undividedError()
  return evalPredicate(node, {
    record: withAggregates(node, ctx, data, modelName),
    auth:   ctx.auth,
    now:    ctx._now,
    // A `belongsTo` field names the RELATION and the value is on the foreign
    // key. Nothing below the graph has a relation map, so this is the one thing
    // litestone has to say about how to read its own rows.
    columnOf: (name) => relationColumn(relationsOf(ctx, modelName)[name], name, modelName),
    affinityOf:   (n) => affinityOf(n, ctx, modelName),
    collationOf:  (l, r) => collationOf(l, r, ctx, modelName),
    // The three nodes that read ANOTHER MODEL. Each opens a database, which is
    // why none could move and why all three are injected here.
    resolvePath:  (n) => evalPath(n, ctx, data, modelName),
    resolveCheck: (n) => evalCheck(n, ctx, data, modelName, op),
    resolveSome:  (n) => evalSome(n, ctx, data, modelName, op),
    claimOf:      (field) => claimValue(ctx, field, modelName),
  })
}

// ─── SQLite's comparison, in the interpreter that has JavaScript's ───────────
//
// The second value the two halves disagreed about, after `FJS-668`'s absent
// one. SQLite applies the COLUMN's affinity to the other operand before
// comparing and then orders by storage class; JS `===` does neither. So
// `ownerId == auth().id` over an `Int` column and a caller whose id is the
// string `'5'` — which is every junction principal, since a `SessionContext`
// carries `userId` as text — is TRUE through a query and FALSE here: the owner
// reads their own row over HTTP and is then graded out of the broadcast for it
// (`FJS-713`). Measured across column type × operator × operand, 54 of 594
// cells disagreed, in both directions and on every operator.
//
// Affinity is the whole of why `toDataPrincipal` coercing one claim is not the
// fix: it closes four of those cells and leaves fifty.



// The affinity of one side of a comparison. A literal and a claim have none —
// they are the parameter — so this only ever answers for a column.
function affinityOf(node, ctx, modelName) {
  // A crossed column has an affinity too, and it is the TARGET's. Answering
  // null here would let `evalJs` compare with no affinity where the WHERE
  // applies one, which is `FJS-713` reached through a relation.
  if (node?.type === 'path') {
    const home = homeOf((m) => relationsOf(ctx, m), modelName, node)
    const rel  = home && relationsOf(ctx, home)[node.rel]
    if (rel?.kind !== 'belongsTo') return null
    return affinityOf({ type: 'field', name: node.name }, ctx, rel.targetModel)
  }
  if (node?.type !== 'field') return null
  const col = relationColumn(relationsOf(ctx, modelName)[node.name], node.name, modelName)
  // A client builds the map once; a caller evaluating a policy outside one —
  // `testing.js` imports this function — falls back to the scan rather than to
  // no affinity, or the two entry points would answer differently.
  const mapped = shapeOf(ctx, modelName).affinity
  if (mapped) return mapped[col] ?? null
  const f = ctx?.schema?.models?.find(m => m.name === modelName)?.fields?.find(x => x.name === col)
  if (!f?.type) return null
  const t = sqlType(f.type)
  return t === 'INTEGER' || t === 'REAL' ? 'NUMERIC' : t === 'BLOB' ? 'BLOB' : 'TEXT'
}

// ─── Collation ────────────────────────────────────────────────────────────────
//
// The WHERE compares under SQLite's choice of collation, so the JS half asks
// the same question (`FJS-4816`): an explicit `COLLATE` wins over a column's
// own, the left operand wins over the right, and an operand that is not a
// column has none. A path is a scalar subquery, which carries no column
// collation, so `pathSql` writes the target's as an explicit `COLLATE` and it
// is explicit here too. A `@collate(binary)` path writes nothing.
function collationOfColumn(ctx, modelName, col) {
  const mapped = shapeOf(ctx, modelName).collation
  if (mapped) return mapped[col] ?? null
  return columnCollation(ctx?.schema?.models?.find(m => m.name === modelName)?.fields?.find(x => x.name === col))
}

function pathCollation(node, ctx, modelName) {
  const home = homeOf((m) => relationsOf(ctx, m), modelName, node)
  const rel  = home && relationsOf(ctx, home)[node.rel]
  if (rel?.kind !== 'belongsTo') return null
  const c = collationOfColumn(ctx, rel.targetModel, node.name)
  return c && c !== 'binary' ? c : null
}

function operandCollation(node, ctx, modelName) {
  if (node?.type === 'path') {
    const name = pathCollation(node, ctx, modelName)
    return name ? { name, explicit: true } : null
  }
  if (node?.type !== 'field') return null
  const col = relationColumn(relationsOf(ctx, modelName)[node.name], node.name, modelName)
  return { name: collationOfColumn(ctx, modelName, col), explicit: false }
}

function collationOf(left, right, ctx, modelName) {
  const l = operandCollation(left, ctx, modelName)
  const r = right && operandCollation(right, ctx, modelName)
  if (l?.explicit) return l.name
  if (r?.explicit) return r.name
  return (l ?? r)?.name ?? null
}


// ─── Rows a picker may offer ──────────────────────────────────────────────────
//
// `@@allow(create, schedule.hostId == auth().id)` accepts a `scheduleId` only
// from the caller's own schedules, and a picker over every readable Schedule
// offers a refusal for the rest. The one-hop shape is carried as
// `x-pick-where` (`FJS-D303`): `{ scheduleId: { hostId: 'auth().id' } }`, the
// filter the related query takes with the claim filled from the session.
//
// Same rule as `determinedColumns`: EVERY create `@@allow` must state the pin
// as a top-level `&&` conjunct, or one that leaves the relation free reopens
// the choice. A relation with a composite key has no single column to filter
// the picker by and is left out.
export function pickWhere(model) {
  const allows = (model.attributes ?? []).filter(a => a.kind === 'allow' && a.operations?.includes('create'))
  if (!allows.length) return {}

  const fkOf = new Map()
  for (const f of model.fields ?? []) {
    if (f.type?.kind !== 'relation' || f.type.array) continue
    const rel = f.attributes?.find(a => a.kind === 'relation')
    if (rel?.fields?.length === 1) fkOf.set(f.name, rel.fields[0])
  }

  const pins = (expr, out = {}) => {
    if (expr?.type === 'and') { pins(expr.left, out); pins(expr.right, out); return out }
    if (expr?.type !== 'compare' || expr.op !== '==') return out
    const [col, who] = expr.left?.type === 'path' ? [expr.left, expr.right] : [expr.right, expr.left]
    if (col?.type === 'path' && !col.via && who?.type === 'auth' && fkOf.has(col.rel))
      out[`${fkOf.get(col.rel)}\0${col.name}`] = `auth().${who.field ?? 'id'}`
    return out
  }

  const [first, ...rest] = allows.map(a => pins(a.expr))
  const out = {}
  for (const [key, claim] of Object.entries(first)) {
    if (!rest.every(p => p[key] === claim)) continue
    const [fk, col] = key.split('\0')
    ;(out[fk] ??= {})[col] = claim
  }
  return out
}
