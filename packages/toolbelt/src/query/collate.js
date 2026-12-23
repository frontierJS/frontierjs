/*
 * collate.js — how a column's text compares, once.
 *
 * Shared by /query (where a row sorts), /predicate (a row policy) and /match (a
 * live filter). Reached by path, not an entry.
 *
 * SQLite's NOCASE folds ASCII only and RTRIM drops trailing spaces only. There
 * is no ICU on bun, so `É` and `é` stay two letters in the database and must
 * here: a Unicode fold keeps `CAFÉ` in a live list for `contains: 'é'` that the
 * server returns nothing for.
 */

// A string with nothing past U+007F folds the same under `toLowerCase`, which is
// several times cheaper than the replace a graded document would pay per cell.
const ASCII_ONLY = /^[^\u0080-\uffff]*$/

/**
 * @param {string} s
 * @param {string|null} [collation]  `nocase` or `rtrim`; anything else is BINARY and answers `s`
 * @returns {string}
 */
export function collated(s, collation) {
  if (collation === 'nocase') return ASCII_ONLY.test(s) ? s.toLowerCase() : s.replace(/[A-Z]+/g, m => m.toLowerCase())
  if (collation === 'rtrim')  return s.replace(/ +$/, '')
  return s
}

/**
 * A `@big` value as the integer it stores. It travels as a string of digits,
 * and as text '9' is past '10'; as a Number, two ids above 2^53 are one.
 * Anything that is not a whole number written in digits comes back as it is.
 *
 * @param {unknown} v
 * @returns {unknown}
 */
export function integerOf(v) {
  return typeof v === 'string' && /^\s*[+-]?\d+\s*$/.test(v) ? BigInt(v.trim().replace(/^\+/, '')) : v
}
