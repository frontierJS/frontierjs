/**
 * mesa-vite/hmr.js — wrap compiled Mesa output with an HMR boundary.
 *
 * Exported as `@frontierjs/mesa/vite/hmr`, and exported at all because it has
 * two callers: this package's own Vite plugin, and Sierra's, which reimplements
 * the PLUGIN — frontmatter stripping, the fence preprocessor, slot rewriting,
 * auto-imports — but has no reason to reimplement the boundary. It was private
 * here, so Sierra copied it, and the copy is where the three fixes below were
 * made (`FJS-D16`).
 *
 * Why a boundary is needed at all: without an `import.meta.hot.accept` anywhere
 * in the module chain, Vite escalates every `.mesa` edit to a full page reload —
 * so a plugin that returns the affected modules and emits its own event has that
 * event discarded by the reload arriving ~4ms later.
 *
 * The transform applied to compiled output:
 *
 *   export default function Name(__anchor, __props) { … }
 *
 * becomes
 *
 *   import { __mesa_register, __mesa_hot_update } from '<client>'
 *   function __mesaOrigFn(__anchor, __props, __mark = __hmrMark) {
 *     …
 *     if (import.meta.hot) __mesa_register(id, __mark, __anchor, __props, __mesaOrigFn,
 *                                          $$runtime.captureRemount(__anchor))
 *   }
 *   let __hmrMark
 *   export function __setMark(mark) { __hmrMark = mark }
 *   export default function __mesaHMRWrap(__anchor, __props) {
 *     __hmrMark = document.createComment(' mesa:hmr:Name ')
 *     __anchor.before(__hmrMark)
 *     __mesaOrigFn(__anchor, __props)
 *   }
 *   import.meta.hot.accept(m => { … __mesa_hot_update(id, m.__mesaOrigFn ?? m.default) })
 *
 * DOM after mount:
 *   <!--mesa:hmr:Name-->   hmrMark — stable, lives in the old module's closure
 *   ...rendered DOM...
 *   <!---->                anchor  — the runtime comment passed as __anchor
 */

import { createHash } from 'node:crypto'
import { stripSourceMarks } from '../src/compiler.js'

// Both regexes were verified against compiled output for a page, a layout, a
// co-located component and a feature route. If the compiler's output shape
// changes, `canInject` fails CLOSED and the caller keeps the old full-reload
// behavior rather than emitting broken code — which is what a bare pair of
// `.replace()` calls does, since a pattern that matches nothing is silent.
const RE_DEFAULT_FN = /export default function (\w+)\(__anchor,\s*__props\)/
const RE_POP        = /(\.pop_component\(\);)([\s\S]*?\n\})(?=\n\$\$runtime\.\$\$delegate|\s*$)/

/** Can this compiled output be wrapped? Ask before calling injectHMR. */
export function canInject(js) {
  return RE_DEFAULT_FN.test(js) && RE_POP.test(js)
}

const RE_TEMPLATE = /^var \$\$tpl\d+ = [\s\S]*?`, \d+\);$/gm
const RE_STYLE    = /\$\$runtime\.addStyles\('([^']+)'/

/**
 * What a component's `<script module>` exports, as a digest of the module code
 * they are made by, or '' when it exports nothing but the component.
 */
function moduleExports(js) {
  const head = stripSourceMarks(js.slice(0, js.search(RE_DEFAULT_FN))).replace(RE_TEMPLATE, '')
  return /^\s*export\b/m.test(head) ? createHash('sha256').update(head).digest('hex').slice(0, 12) : ''
}

/**
 * @param {string} js       compiled component JS
 * @param {string} id       resolved module id (absolute)
 * @param {string} root     Vite root, for normalizing the registry key
 * @param {string} clientId the virtual id the caller serves its HMR client at
 * @returns {string}
 */
export function injectHMR(js, id, root, clientId) {
  // Root-relative, so the registry key matches between transform() — called
  // with Vite's resolved absolute id — and any consumer keyed on file path.
  const normalId  = root && id.startsWith(root) ? id.slice(root.length) : id
  const escapedId = normalId.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
  // Escaped for the same reason the id is: it lands inside a single-quoted
  // string, and a filename may legally contain an apostrophe.
  const shortName = id.split('/').pop().replace(/'/g, "\\'")
  const exported  = moduleExports(js)
  const styleId   = js.match(RE_STYLE)?.[1] ?? ''

  // The mark is taken at the call: a component nested in itself mounts, and sets
  // the module's `__hmrMark`, before this one registers.
  //
  // Renaming the component also hides any collision on its name, so a module
  // that redeclares it parses here and fails `vite build` (FJS-1751). The
  // compiler's safeComponentIdent is what keeps that name free.
  let out = js.replace(RE_DEFAULT_FN, 'function __mesaOrigFn(__anchor, __props, __mark = __hmrMark)')

  // Registration goes after pop_component(), and takes __hmrMark explicitly so
  // the client never has to search the DOM for it. After pop_component is also
  // the one moment the parent's owner and context are current, which is what
  // captureRemount must see — a swap runs with neither (`FJS-4097`).
  out = out.replace(RE_POP, (_, pop, rest) => {
    const reg = `
  if (import.meta.hot) {
    __mesa_register('${escapedId}', __mark, __anchor, __props, __mesaOrigFn, $$runtime.captureRemount(__anchor))
  }`
    // A function, not a replacement string: in one, `$$runtime` reads as `$runtime`.
    return `${pop}${rest.replace(/^(\n\})/, (close) => reg + close)}`
  })

  // A module that accepts its own update is not re-imported by its parents, so a
  // copy they mount later still comes through this one: `__mesaNext` hands it on.
  //
  // __hmrMark is module-level so both the wrapper and __mesaOrigFn see it. On a
  // hot update the client calls __setMark(existingMark) before __mesaOrigFn, so
  // registration reuses the marker already in the DOM instead of creating one.
  //
  // `__setMark` is set on the NEW function, which is the one passed to
  // __mesa_hot_update and the one the client tests for it. Setting it on the old
  // module's `__mesaOrigFn` instead leaves the new module's `__hmrMark`
  // undefined: the first update then registers with `hmrMark: undefined` and the
  // SECOND drops the entry as stale, so HMR works once per page load and then
  // reports no connected instances.
  out += `
let __hmrMark, __mesaNext
export function __setMark(mark) { __hmrMark = mark }
export default function __mesaHMRWrap(__anchor, __props) {
  if (__mesaNext) return __mesaNext(__anchor, __props)
  __hmrMark = document.createComment(' mesa:hmr:${shortName} ')
  __anchor.before(__hmrMark)
  __mesaOrigFn(__anchor, __props)
}
export { __mesaOrigFn }
__mesaOrigFn.__exports = '${exported}'
if (import.meta.hot) {
  $$runtime.hotStyles('${escapedId}', '${styleId}')
  import.meta.hot.accept((m) => {
    if (!m) return
    // Whoever imports a name from here holds the old value until it runs again.
    if ((m.__mesaOrigFn?.__exports ?? '') !== __mesaOrigFn.__exports) return import.meta.hot.invalidate()
    if (m.default !== __mesaHMRWrap) __mesaNext = m.default
    const next = m.__mesaOrigFn ?? m.default
    if (next) { next.__setMark = m.__setMark; __mesa_hot_update('${escapedId}', next) }
  })
}
`

  return `import { __mesa_register, __mesa_hot_update } from '${clientId}';\n` + out
}
