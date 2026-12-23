// @ts-check
// reach.js — which models does this call touch, beyond the one it names?
//
// A rule declared on a model has to fire for every model the CALL reaches, not
// just the one the caller addressed: `team.findMany({ include: { secrets: true } })`
// is a read of Vault, and `create({ data: { author: { create: … } } })` is a create
// on User. Both walks are a property of the arguments and the relation graph, so
// they belong to neither rule that asks — the gate and the capability grid ask the
// same question and must not answer it twice.

// ─── Nested write preflight ───────────────────────────────────────────────────

// The keys that make a relation's value a nested write rather than a row. A
// value naming none of them is not one, and junction carries a relation key
// past its input schema on this same test (`FJS-2633`) — so a list kept here
// and a second one there would disagree on what reaches the gate.
const NESTED_WRITE_OPS = new Set(['create', 'connect', 'connectOrCreate', 'disconnect', 'delete', 'update', 'set'])

export function isNestedWrite(/** @type {any} */ value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).some(op => NESTED_WRITE_OPS.has(op))
}

export function collectNestedOps(/** @type {any} */ data, /** @type {any} */ tableName, /** @type {any} */ shapes, /** @type {any} */ ops = []) {
  if (!data || typeof data !== 'object') return ops
  const rels = shapes[tableName].relations

  for (const [key, val] of Object.entries(data)) {
    if (!(key in rels) || !isNestedWrite(val)) continue
    const rel = rels[key]
    const target = rel.targetModel

    if (val.create)          ops.push({ model: target, op: 'create' })
    if (val.connect)         ops.push({ model: target, op: 'update' })
    if (val.disconnect)      ops.push({ model: target, op: 'update' })
    if (val.set)             ops.push({ model: target, op: 'update' })
    if (val.delete)          ops.push({ model: target, op: 'delete' })
    if (val.update)          ops.push({ model: target, op: 'update' })
    if (val.connectOrCreate) {
      ops.push({ model: target, op: 'create' })
      ops.push({ model: target, op: 'update' })
    }

    if (val.create) {
      const rows = Array.isArray(val.create) ? val.create : [val.create]
      for (const row of rows) collectNestedOps(row, target, shapes, ops)
    }
  }
  return ops
}

// ─── Nested read preflight ────────────────────────────────────────────────────
//
// A relation reached through `include:` is a read of the target model, and it
// used to be a read nothing graded. Includes are resolved by their own SQL
// below the query pipeline, so `@@gate` — which fires in onBeforeRead for the
// model being addressed — never saw them: a caller refused `Vault.findMany`
// outright could ask for `team.findMany({ include: { secrets: true } })` and
// get every row of the model they had just been refused.
//
// The walk follows both spellings, because a relation can be named under
// `select:` as well as `include:`, and `_count` counts rows of the target,
// which is a read of it too. Deduped by model: the answer is per model, so a
// tree that mentions the same one ten times asks once.

function pushRelationTargets(/** @type {any} */ spec, /** @type {any} */ model, /** @type {any} */ shapes, /** @type {any} */ out, /** @type {any} */ seenPaths) {
  if (!spec || typeof spec !== 'object') return out

  const rels = shapes[model].relations

  for (const [key, val] of Object.entries(spec)) {
    if (!val) continue

    if (key === '_count') {
      const counted = val === true ? null : (val.select ?? val)
      if (counted === null) {
        for (const rel of Object.values(rels))
          if (rel.kind === 'hasMany' || rel.kind === 'manyToMany') out.add(rel.targetModel)
        continue
      }
      if (typeof counted !== 'object') continue
      for (const [alias, cs] of Object.entries(counted)) {
        if (!cs) continue
        const relName = (typeof cs === 'object' && cs.relation) ? cs.relation : alias
        const rel     = rels[relName]
        if (rel) out.add(rel.targetModel)
      }
      continue
    }

    const rel = rels[key]
    if (!rel) continue
    out.add(rel.targetModel)

    if (typeof val !== 'object') continue

    // A cycle in the schema (Team → members → team) would otherwise recurse
    // forever on a self-referential include; the pair is what repeats.
    const path = `${model}.${key}`
    if (seenPaths.has(path)) continue
    seenPaths.add(path)

    pushRelationTargets(val.include, rel.targetModel, shapes, out, seenPaths)
    pushRelationTargets(val.select,  rel.targetModel, shapes, out, seenPaths)
  }

  return out
}

const WHERE_LOGIC = new Set(['AND', 'OR', 'NOT'])
const REL_MODES   = new Set(['some', 'every', 'none', 'is', 'isNot'])
const SORT_AGGS   = new Set(['_count', '_sum', '_avg', '_min', '_max'])

// Every model a call's `where` and `orderBy` read a column of, each with the
// field names they name on it. The call's own model is always the first entry.
// A related model is here because comparing its column reads it: a filter
// through a relation answered for rows of a model the caller cannot open
// (`FJS-4919`).
export function collectNamedModels(/** @type {any} */ args, /** @type {any} */ model, /** @type {any} */ shapes) {
  /** @type {Map<string, Set<string>>} */
  const out   = new Map([[model, new Set()]])
  const names = (/** @type {string} */ m) => {
    let set = out.get(m)
    if (!set) out.set(m, set = new Set())
    return set
  }

  const walkWhere = (/** @type {any} */ w, /** @type {string} */ m) => {
    if (Array.isArray(w)) { for (const x of w) walkWhere(x, m); return }
    if (!w || typeof w !== 'object') return
    for (const [k, v] of Object.entries(w)) {
      if (WHERE_LOGIC.has(k)) { walkWhere(v, m); continue }
      names(m).add(k)
      const rel = shapes[m].relations[k]
      if (!rel || !v || typeof v !== 'object') continue
      names(rel.targetModel)
      for (const [mode, inner] of Object.entries(v)) if (REL_MODES.has(mode)) walkWhere(inner, rel.targetModel)
    }
  }

  const walkOrder = (/** @type {any} */ o, /** @type {string} */ m) => {
    if (Array.isArray(o)) { for (const x of o) walkOrder(x, m); return }
    if (typeof o === 'string') { names(m).add(o.replace(/^-/, '')); return }
    if (!o || typeof o !== 'object') return
    for (const [k, v] of Object.entries(o)) {
      if (SORT_AGGS.has(k)) { if (v && typeof v === 'object') walkOrder(v, m); continue }
      names(m).add(k)
      const rel = shapes[m].relations[k]
      if (!rel || !v || typeof v !== 'object') continue
      names(rel.targetModel)
      walkOrder(v, rel.targetModel)
    }
  }

  walkWhere(args?.where, model)
  walkOrder(args?.orderBy, model)
  return out
}

export function collectIncludedModels(/** @type {any} */ args, /** @type {any} */ model, /** @type {any} */ shapes) {
  if (!args) return []
  const out   = new Set()
  const paths = new Set()
  pushRelationTargets(args.include, model, shapes, out, paths)
  pushRelationTargets(args.select,  model, shapes, out, paths)
  out.delete(model)
  return [...out]
}

