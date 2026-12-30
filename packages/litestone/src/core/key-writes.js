// @ts-check
// key-writes.js — a row's key does not change once the row exists. The three
// answers an update path asks for: which key columns a payload names, whether a
// named value is the one stored, and the refusal when it is not.
//
// `asSystem()` does not lift it. A changed key orphans every reference no
// foreign key covers — the audit trail, a plain userId column — and reports
// success.

import { ValidationError } from './validate.js'

/** The key columns `data` names. An undefined value is an omitted one. */
export function keysNamed(/** @type {any} */ data, /** @type {string[]} */ keyCols) {
  if (!data || typeof data !== 'object') return []
  return keyCols.filter(k => data[k] !== undefined)
}

const bindOf = (/** @type {any} */ v) => {
  if (v instanceof Date) return v.toISOString()
  if (typeof v === 'boolean') return v ? 1 : 0
  return v
}

/**
 * Whether two spellings are one key value. Compared as text, because a form and
 * a URL send `'5'` for an Int key. An object is an operator, never a value.
 */
export function sameKey(/** @type {any} */ a, /** @type {any} */ b) {
  const [x, y] = [bindOf(a), bindOf(b)]
  if (x == null || y == null || typeof x === 'object' || typeof y === 'object') return false
  return String(x) === String(y)
}

export function keyChangeRefusal(/** @type {string} */ modelName, /** @type {string[]} */ fields, /** @type {string} */ why) {
  return new ValidationError(
    fields.map(f => ({
      path: [f],
      message: `${f} is the key of ${modelName}, and a row's key does not change. ${why}`,
    }))
  )
}
