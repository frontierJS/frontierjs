// strip-comments.js — imports nothing: `install-host.js` reaches it through
// `ports.js` before fli has any dependency installed.

/**
 * Comments blanked to spaces, strings left whole. Every line the house writes
 * as a comment is a candidate fake edge — the doc block at the top of
 * `@frontierjs/email-kit` shows four import lines nobody runs.
 */
export function stripComments(text) {
  let out = '', i = 0, quote = null
  while (i < text.length) {
    const c = text[i], d = text[i + 1]
    if (quote) {
      if (c === '\\') { out += text.slice(i, i + 2); i += 2; continue }
      if (c === quote) quote = null
      out += c; i++; continue
    }
    if (c === '/' && d === '*') { const e = text.indexOf('*/', i + 2), chunk = text.slice(i, e < 0 ? text.length : e + 2); out += chunk.replace(/[^\n]/g, ' '); i += chunk.length; continue }
    if (c === '/' && d === '/') { const e = text.indexOf('\n', i), end = e < 0 ? text.length : e; out += ' '.repeat(end - i); i = end; continue }
    if (c === '"' || c === "'" || c === '`') quote = c
    out += c; i++
  }
  return out
}
