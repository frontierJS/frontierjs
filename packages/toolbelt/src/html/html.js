/*
 * html.js — the one escape for a value written into HTML by hand.
 *
 * Some thirty private copies answered this with five different character sets,
 * each right for the one position its author had in mind. The set here is safe
 * as text and inside an attribute quoted either way, so a caller never has to
 * know which position a value lands in.
 *
 * XML reads all five references too, so an SVG takes the same function.
 *
 * It is written with nothing outside its own body: sierra's error overlay puts
 * the function's SOURCE into a script it generates.
 */

/**
 * `value` as text HTML cannot read as markup. Nullish is the empty string.
 * @param {unknown} value
 * @returns {string}
 */
export function escapeHTML(value) {
  // `&` first, or the ampersand of an escape written here is escaped again.
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}
