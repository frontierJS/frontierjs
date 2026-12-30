/**
 * @frontierjs/mesa — CSS inliner
 *
 * Inlines CSS rules into element `style` attributes.
 * Designed for email (where <style> blocks are stripped by clients)
 * and fragment rendering (where isolated HTML must carry its own styles).
 *
 * Pipeline:
 *   1. Parse CSS with css-tree
 *   2. Extract CSS custom property values from :root
 *   3. Collect inlineable rules (skip @media, @keyframes, @font-face etc.)
 *   4. Match each rule against the DOM with querySelectorAll
 *   5. Sort matched declarations by specificity — higher wins
 *   6. Resolve var() references against collected custom properties
 *   7. Write merged declarations as inline style="" attributes
 *   8. Optionally keep non-inlineable rules in a <style> block
 *      (@media, :hover, ::before, for clients that support them)
 *
 * Usage:
 *   import { inlineCSS } from './css-inliner.js'
 *   const html = await inlineCSS(htmlString, cssString, options)
 */

import { missingPeer, NO_LOADING } from './optional-peer.js'

const PEERS = 'happy-dom css-tree'
const { Window } = await import('happy-dom').catch(missingPeer('happy-dom', 'inlineCSS', PEERS))
const csstree    = await import('css-tree').catch(missingPeer('css-tree', 'inlineCSS', PEERS))

// ── Specificity ────────────────────────────────────────────────────────────────
// Calculates [a, b, c] specificity from a selector string.
// a = id selectors, b = class/attr/pseudo-class, c = type/pseudo-element
// Returns a single integer for easy comparison: a*10000 + b*100 + c

function calcSpecificity(selector) {
  let a = 0, b = 0, c = 0
  // Strip pseudo-elements and :not() internals for counting
  // An escaped `\:` or `\.` is part of a name, and an attribute selector's value
  // is text: neither is another class, id or pseudo-class.
  let attrs = 0
  const s = selector
    .replace(/\\(?:[0-9a-f]{1,6}\s?|.)/gi, 'x')
    .replace(/\[(?:"[^"]*"|'[^']*'|[^\]"'])*\]/g, () => { attrs++; return '' })
    .replace(/::[a-z-]+/gi, '')           // pseudo-elements
    .replace(/:not\(([^)]*)\)/gi, '$1')   // :not() — count contents
  const idMatches    = s.match(/#[a-z_-][a-z0-9_-]*/gi)    ?? []
  const classMatches = s.match(/\.[a-z_-][a-z0-9_-]*/gi)   ?? []
  const pseudoMatches = s.match(/:[a-z-]+/gi)               ?? []
  const typeMatches  = s.match(/(?:^|[\s>~+])([a-z][a-z0-9-]*)/gi) ?? []
  a = idMatches.length
  b = classMatches.length + attrs + pseudoMatches.length
  c = typeMatches.length
  return a * 10000 + b * 100 + c
}

const STYLE_ONLY = /::|:(?:hover|focus|focus-visible|focus-within|active|visited|link|target|before|after|first-line|first-letter)(?![\w-])/i
const QUOTED_OR_ESCAPED = /\\.|"[^"]*"|'[^']*'/g

// ── CSS parsing ────────────────────────────────────────────────────────────────

/**
 * Parse a CSS string into two buckets:
 *   - inlineableRules: { selector, specificity, declarations[] }
 *     (top-level rules only — these get inlined as style="" attributes)
 *   - preservedCSS: string
 *     (at-rules that email clients with partial CSS support can use:
 *      @media, @supports — NOT @keyframes or @font-face which are useless inlined)
 */
function parseCSS(cssString) {
  if (!cssString?.trim()) return { inlineableRules: [], preservedCSS: '', customProps: {} }

  let ast
  try {
    ast = csstree.parse(cssString, { parseValue: true, parseCustomProperty: false })
  } catch {
    return { inlineableRules: [], preservedCSS: '', customProps: {} }
  }

  const inlineableRules = []
  const preservedBlocks = []   // @media/@supports blocks kept verbatim
  const customProps     = {}   // --name → value (from :root)

  // A nested rule's declarations belong to its own selector, not to its parent's.
  const readRule = (node, parents) => {
    let selectors = splitSelectors(csstree.generate(node.prelude).trim())
    if (parents) selectors = parents.flatMap((p) => selectors.map((c) =>
      c.includes('&') ? c.replaceAll('&', p) : `${p} ${c}`))

    const children = node.block.children.toArray()
    const declarations = children.filter((d) => d.type === 'Declaration').map((d) => ({
      prop:      d.property.trim(),
      value:     csstree.generate(d.value).trim(),
      important: !!d.important,
    }))

    // :root — extract custom properties, don't inline as style=""
    if (selectors.join() === ':root') {
      for (const { prop, value } of declarations) {
        if (prop.startsWith('--')) customProps[prop] = value
      }
    } else if (declarations.length) {
      for (const selector of selectors) {
        const rule = { selector, specificity: calcSpecificity(selector), declarations }
        // A state or a pseudo-element matches no element here, so it can only
        // work from a <style>.
        if (STYLE_ONLY.test(selector.replace(QUOTED_OR_ESCAPED, ''))) preservedBlocks.push(ruleText(rule))
        else inlineableRules.push(rule)
      }
    }

    for (const child of children) {
      if (child.type === 'Rule') readRule(child, selectors)
      else if (child.type === 'Atrule' && child.block && /^(media|supports)$/i.test(child.name)) {
        const inner = csstree.generate(child.block).slice(1, -1)
        preservedBlocks.push(`@${child.name} ${csstree.generate(child.prelude)}{${selectors.join(',')}{${inner}}}`)
      }
    }
  }

  // Only top-level rules inline; an at-rule's are collected whole below.
  for (const node of ast.children?.toArray() ?? []) {
    if (node.type === 'Rule' && node.prelude.type !== 'Raw') readRule(node)
  }

  // Collect @media and @supports blocks verbatim for preservation
  const nested = new Set()
  csstree.walk(ast, {
    visit: 'Atrule',
    enter(node) {
      if (nested.has(node) || this.rule) return
      const name = node.name?.toLowerCase()
      if (name === 'media' || name === 'supports') {
        preservedBlocks.push(csstree.generate(node))
        // Its nested blocks are inside that text; collecting them again emits a
        // second copy outside the outer condition.
        csstree.walk(node, (inner) => { if (inner.type === 'Atrule') nested.add(inner) })
      }
    },
  })

  return {
    inlineableRules,
    preservedCSS: preservedBlocks.join('\n'),
    customProps,
  }
}

// Splits "a, b, .c" respecting brackets: "a:not(.x, .y), b" → ["a:not(.x,.y)", "b"]
function splitSelectors(selector) {
  const parts = []
  let depth = 0, current = ''
  for (const ch of selector) {
    if (ch === '(' || ch === '[') { depth++; current += ch }
    else if (ch === ')' || ch === ']') { depth--; current += ch }
    else if (ch === ',' && depth === 0) { parts.push(current.trim()); current = '' }
    else { current += ch }
  }
  if (current.trim()) parts.push(current.trim())
  return parts
}

// ── var() resolution ─────────────────────────────────────────────────────────

// `keep` leaves a name nothing defines as written, for CSS a browser still reads.
function resolveVars(value, customProps, { depth = 0, keep = false } = {}) {
  if (depth > 10) return value
  let out = ''
  let from = 0
  for (let at; (at = value.indexOf('var(', from)) !== -1;) {
    const end = closingParen(value, at + 4)
    if (end === -1) break
    const inner = value.slice(at + 4, end)
    const comma = inner.indexOf(',')
    const name = (comma === -1 ? inner : inner.slice(0, comma)).trim()
    const read = customProps[name] ?? (comma === -1 ? undefined : inner.slice(comma + 1).trim())
    out += value.slice(from, at)
    if (read !== undefined && !(keep && customProps[name] === undefined)) out += resolveVars(read, customProps, { depth: depth + 1, keep })
    else if (keep) out += value.slice(at, end + 1)
    from = end + 1
  }
  return out + value.slice(from)
}

function closingParen(text, i) {
  for (let depth = 1; i < text.length; i++) {
    if (text[i] === '(') depth++
    else if (text[i] === ')' && !--depth) return i
  }
  return -1
}

const STATE = /:(?:hover|focus|focus-visible|focus-within|active|target)(?![\w-])/i

/**
 * The kept rules with each declaration under an `@media`, an `@supports` or a
 * state `!important`. What they override is on the element's `style=` by then,
 * which beats any other rule, so a phone or a hover style never showed. A
 * `:link` or a `::before` stays as written: it is a base style, and `a:link`
 * would recolor every button in the mail.
 */
function overrideInline(css) {
  if (!css.trim()) return css
  const ast = csstree.parse(css, { parseValue: false })
  csstree.walk(ast, {
    visit: 'Declaration',
    enter(node) {
      if (!this.rule || node.property.startsWith('--') || /keyframes$/i.test(this.atrule?.name ?? '')) return
      if (this.atrule || STATE.test(csstree.generate(this.rule.prelude))) node.important = true
    },
  })
  return csstree.generate(ast)
}

/**
 * The @media and @supports blocks with their variables filled in, since `:root`
 * is not kept beside them. A variable a block sets for itself stays a variable,
 * and brings the value it starts from.
 */
function resolvePreserved(css, customProps) {
  const own = Object.keys(customProps).filter((name) => new RegExp(`[{;\\s]${name}\\s*:`).test(css))
  const fixed = Object.fromEntries(Object.entries(customProps).filter(([name]) => !own.includes(name)))
  const root = own.length ? `:root{${own.map((name) => `${name}:${customProps[name]}`).join(';')}}\n` : ''
  return root + resolveVars(css, fixed, { keep: true })
}

// ── Style attribute merging ───────────────────────────────────────────────────

// Parse an existing inline style string into a property map
// preserving order and existing specificity-equivalent priority.
function parseInlineStyle(styleAttr) {
  const map = new Map()
  if (!styleAttr) return map
  // A ";" inside a string or url() is part of the value.
  for (const [decl] of styleAttr.matchAll(/(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\((?:"[^"]*"|'[^']*'|[^)"'])*\)|[^;"'(])+/g)) {
    const colon = decl.indexOf(':')
    if (colon === -1) continue
    const prop  = decl.slice(0, colon).trim().toLowerCase()
    const value = decl.slice(colon + 1).trim()
    if (prop) map.set(prop, { value, important: false, specificity: 99999 })
  }
  return map
}

function serializeInlineStyle(map) {
  return [...map.entries()]
    .map(([prop, { value }]) => `${prop}:${value}`)
    .join(';')
}

// ── Main export ───────────────────────────────────────────────────────────────

/**
 * Inline CSS into an HTML string.
 *
 * @param {string} html            — HTML string to process
 * @param {string} [extraCSS='']  — additional CSS to inline (e.g. from UnoCSS)
 * @param {object} [options={}]
 * @param {boolean} [options.preserveMediaQueries=true]
 *   Keep @media/@supports in a <style> block in <head> for clients that support it.
 * @param {boolean} [options.removeStyleTags=true]
 *   Strip <style> blocks from the output after inlining.
 * @param {boolean} [options.inlineStyleTags=true]
 *   Process <style> blocks found inside the HTML string.
 * @param {Record<string,string>} [options.customProps={}]
 *   Additional CSS custom properties to seed (merged with :root values).
 *
 * @returns {string} HTML with inlined styles
 */
export function inlineCSS(html, extraCSS = '', options = {}) {
  return inlineDocument(html, extraCSS, options).html
}

// A rule whose subject is the document root has no element here to inline onto:
// the output is a fragment, and the scratch <body> it is matched in is dropped.
const ROOT_SUBJECT = /(?:^|[\s>+~])(?:html|body)(?![\w-])[^\s>+~]*$/

const rootRules = (rules) => rules.filter((r) => ROOT_SUBJECT.test(r.selector))

const WHOLE_DOCUMENT = /^\s*(?:<!--[\s\S]*?-->\s*)*<(?:!doctype|html)(?![\w-])/i
const TABLE_PART = /^\s*(?:<!--[\s\S]*?-->\s*)*<(tr|td|th|tbody|thead|tfoot|caption|colgroup|col)(?![\w-])/i
const TABLE_WRAPPERS = {
  tbody: ['table'], thead: ['table'], tfoot: ['table'], caption: ['table'], colgroup: ['table'],
  col: ['table', 'colgroup'], tr: ['table', 'tbody'], td: ['table', 'tbody', 'tr'], th: ['table', 'tbody', 'tr'],
}

const ruleText = (r) => `${r.selector}{${r.declarations
  .map((d) => `${d.prop}:${d.value}${d.important ? ' !important' : ''}`).join(';')}}`

/**
 * `inlineCSS`, plus `rootStyle`: what `html` and `body` rules declare, for a
 * caller that writes its own <body> tag.
 */
export function inlineDocument(html, extraCSS = '', options = {}) {
  const {
    preserveMediaQueries = true,
    removeStyleTags       = true,
    inlineStyleTags       = true,
    customProps: seedProps = {},
  } = options

  // ── 1. Extract <style> blocks from the HTML ──────────────────────────────
  // One inside a comment is for the client that reads the comment (Outlook).
  const styleTagCSS = []
  if (inlineStyleTags) {
    html = html.replace(/<!--[\s\S]*?-->|<style(?:[^>]*)>([\s\S]*?)<\/style>/gi, (tag, content) => {
      if (content === undefined) return tag
      styleTagCSS.push(content)
      return removeStyleTags ? '' : tag   // preserved @media is re-added below
    })
  }

  const allCSS = [...styleTagCSS, extraCSS].join('\n')

  // ── 2. Parse all CSS ─────────────────────────────────────────────────────
  const { inlineableRules, preservedCSS, customProps } = parseCSS(allCSS)
  const mergedCustomProps = { ...customProps, ...seedProps }

  const authoredVars = Object.keys(mergedCustomProps).length > 0 && /style\s*=[^>]*var\(/i.test(html)
  if (!inlineableRules.length && !preservedCSS && !authoredVars) return { html, rootStyle: '' }

  const rootStyle = rootRules(inlineableRules)
    .sort((a, b) => a.specificity - b.specificity)
    .flatMap((r) => r.declarations)
    .map((d) => `${d.prop}:${resolveVars(d.value, mergedCustomProps)}${d.important ? ' !important' : ''};`)
    .join('')

  // ── 3. Build a DOM from the HTML string ──────────────────────────────────
  const win = new Window({ url: 'http://localhost', settings: NO_LOADING })
  const doc = win.document
  // A body drops the tags of a whole document, and of a table row or cell with
  // no table around it.
  const whole = WHOLE_DOCUMENT.test(html)
  const wrappers = whole ? [] : TABLE_WRAPPERS[TABLE_PART.exec(html)?.[1].toLowerCase()] ?? []
  let host = doc.body
  if (whole) doc.write(html)
  else {
    host.innerHTML = wrappers.map((tag) => `<${tag}>`).join('') + html + wrappers.toReversed().map((tag) => `</${tag}>`).join('')
    for (const _ of wrappers) host = host.firstElementChild
  }

  // ── 4. For each rule, match elements and stage declarations ─────────────
  //
  // Per-element staging map:
  //   element → Map<property, { value, specificity, important }>
  const staged = new Map()

  for (const rule of inlineableRules) {
    let elements
    try {
      elements = doc.querySelectorAll(rule.selector)
    } catch {
      // Malformed or unsupported selector (e.g. :has() in older clients) — skip
      continue
    }
    if (!elements.length) continue

    for (const el of elements) {
      if (!staged.has(el)) staged.set(el, new Map())
      const elMap = staged.get(el)

      for (const { prop, value, important } of rule.declarations) {
        const existing = elMap.get(prop)
        // Higher specificity wins; !important always wins
        if (!existing
          || important && !existing.important
          || rule.specificity >= existing.specificity && (!existing.important || important)
        ) {
          elMap.delete(prop)  // re-insert at the end: Map.set keeps the old position
          elMap.set(prop, { value, specificity: rule.specificity, important })
        }
      }
    }
  }

  for (const el of doc.querySelectorAll('[style*="var("]')) {
    if (!staged.has(el)) staged.set(el, new Map())
  }

  // The custom properties an element sees: its own and its ancestors' over :root's.
  const scopeOf = (el) => {
    const scope = el.parentElement ? scopeOf(el.parentElement) : { ...mergedCustomProps }
    for (const [prop, { value }] of [...(staged.get(el) ?? []), ...parseInlineStyle(el.getAttribute('style'))]) {
      if (prop.startsWith('--')) scope[prop] = value
    }
    return scope
  }
  const scopes = new Map([...staged.keys()].map((el) => [el, scopeOf(el)]))

  // ── 5. Apply staged declarations to elements ─────────────────────────────
  for (const [el, ruleMap] of staged) {
    // Merge with any existing inline style (inline always wins — treat as max specificity)
    const existing = parseInlineStyle(el.getAttribute('style') ?? '')
    // Write weakest first: a shorthand and its longhand are separate keys, so the
    // later one applies. The sort is stable, which keeps source order on a tie.
    const merged   = new Map([...ruleMap].sort(([, a], [, b]) =>
      a.important - b.important || a.specificity - b.specificity))

    for (const [prop, entry] of existing) {
      merged.delete(prop)
      merged.set(prop, entry)  // inline style overrides everything
    }

    // Resolve var() references in all values
    const resolved = new Map()
    for (const [prop, entry] of merged) {
      const value = resolveVars(entry.value, scopes.get(el))
      // Nothing defines the name: an authored value stays, a rule's is dropped.
      if (value.trim()) resolved.set(prop, { ...entry, value })
      else if (existing.has(prop)) resolved.set(prop, entry)
    }

    el.setAttribute('style', serializeInlineStyle(resolved))
  }

  // ── 6. Serialize back to HTML ─────────────────────────────────────────────
  let result = whole
    ? (/<!doctype[^>]*>/i.exec(html)?.[0] ?? '') + doc.documentElement.outerHTML
    : host.innerHTML

  // ── 7. Prepend preserved @media/@supports if requested ───────────────────
  // A `<style>` tag left in place already carries its own at-rules.
  const kept = removeStyleTags ? { inlineableRules, preservedCSS } : parseCSS(extraCSS)
  const prepend = [
    ...(whole ? [] : rootRules(kept.inlineableRules).map(ruleText)),
    preserveMediaQueries ? overrideInline(kept.preservedCSS) : '',
  ].filter((css) => css.trim()).join('\n')
  if (prepend) {
    const style = `<style>\n${resolvePreserved(prepend, mergedCustomProps)}\n</style>\n`
    result = whole ? result.replace('</head>', () => `${style}</head>`) : style + result
  }

  return { html: result, rootStyle }
}

/**
 * Extract all <style> block contents from an HTML string.
 * Useful when you want the CSS separately before inlining.
 */
export function extractStyles(html) {
  const blocks = []
  html.replace(/<style(?:[^>]*)>([\s\S]*?)<\/style>/gi, (_, content) => {
    blocks.push(content)
  })
  return blocks.join('\n')
}

/**
 * Resolve all CSS custom properties in a string.
 * Public utility — useful when you need to pre-process values
 * before passing to another renderer.
 */
export function resolveCSSVars(value, customProperties) {
  return resolveVars(value, customProperties)
}
