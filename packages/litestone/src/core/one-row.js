// @ts-check
// one-row.js — whether a `where` names exactly one row, asked by every verb
// that writes one row and answers it. A where that names several wrote all of
// them and answered the first, so the caller was told of one row and changed
// many. `updateMany`, `deleteMany` and `removeMany` are the verbs for several.

import { ValidationError } from './validate.js'

/**
 * The column sets that each hold at most one row, the primary key first. A
 * partial unique is not one: rows outside its predicate may repeat the value.
 * @param {any} model
 * @returns {string[][]}
 */
export function rowKeysOf(model) {
  const composite = model.attributes?.find((/** @type {any} */ a) => a.kind === 'id')?.fields
  const has       = (/** @type {any} */ f, /** @type {string} */ kind) => f.attributes?.some((/** @type {any} */ a) => a.kind === kind)
  const keys      = composite?.length
    ? [[...composite]]
    : model.fields.filter((/** @type {any} */ f) => has(f, 'id')).map((/** @type {any} */ f) => [f.name])
  for (const f of model.fields) if (has(f, 'unique')) keys.push([f.name])
  for (const a of model.attributes ?? []) if (a.kind === 'uniqueIndex') keys.push([...a.fields])
  return keys
}

// NULL never names a row: two NULLs are distinct to a unique index. An array
// is an IN list, and any object but `{ equals }` is a range or a pattern.
/** @type {(v: any) => boolean} */
function isOneValue(v) {
  if (v == null || Array.isArray(v)) return false
  if (typeof v !== 'object') return true
  if (v instanceof Date || ArrayBuffer.isView(v)) return true
  return Object.hasOwn(v, 'equals') && isOneValue(v.equals)
}

/**
 * Whether `where` holds, at its top level, one value for every column of one
 * of `keys`. Further conditions beside them are ANDed, so they only narrow.
 * @param {any} where
 * @param {string[][]} keys
 * @param {string | null} [pinned] a column the caller's own row scope already holds to one value
 */
export function namesOneRow(where, keys, pinned = null) {
  if (!where) return false
  return keys.some(cols => cols.every(c => (c === pinned && !(c in where)) || isOneValue(where[c])))
}

/**
 * The column a tenant client's own rows all share one value of, or null. Read
 * off the generated deny, not the tenancy block: `@@tenant(none)` leaves the
 * column unfiltered, and `admit:` lets another tenant's rows in.
 * @param {any} model
 * @param {any} ctx
 * @returns {string | null}
 */
function tenantPinOf(model, ctx) {
  const deny = model.attributes?.find((/** @type {any} */ a) =>
    a.kind === 'deny' && a.generated === 'tenancy' && a.tenantColumn && a.operations.includes('update'))
  if (!deny || deny.admit) return null
  // A system client keeps the deny only while a tenant is in scope.
  return ctx.isSystem && ctx.auth?.[deny.claim] == null ? null : deny.tenantColumn
}

/**
 * The refusal for a single-row verb, or null. `asSystem()` with no tenant in
 * scope reads every one, so there a per-tenant unique needs the tenant column named as well.
 * @param {string} verb
 * @param {any} where
 * @param {any} model
 * @param {any} ctx
 */
export function oneRowRefusal(verb, where, model, ctx) {
  const keys   = rowKeysOf(model)
  const pinned = tenantPinOf(model, ctx)
  if (namesOneRow(where, keys, pinned)) return null
  const wanted = keys.map(cols => cols.filter(c => c !== pinned || cols.length === 1).join(' + '))
  const many   = verb === 'delete' ? 'deleteMany' : verb === 'remove' ? 'removeMany' : verb === 'upsert' ? 'upsertMany' : 'updateMany'
  return new ValidationError([{
    path: ['where'],
    message:
      `${model.name}.${verb}() writes one row, and this where does not name one. ` +
      (wanted.length
        ? `Give one value for every column of a key: ${[...new Set(wanted)].join(', or ')}. `
        : `${model.name} declares no @id and no @unique, so no where can. `) +
      `To write every row that matches, use ${many}().`,
  }])
}
