/**
 * The server target's runtime (`target: 'server'`, `FJS-D1634`): what a
 * module the host emitter's string mode writes imports as `$$host`. The one
 * escaper, the one attribute serializer and the one island marker, and
 * nothing else — because every byte the string mode cannot write at compile
 * time passes through one of them, and a second owner of any is a second
 * place to get XSS wrong. The emitter imports both and calls them at compile
 * time on static text, so a static and a live value escape identically.
 *
 * The output is graded against happy-dom's serializer, since parity with the
 * DOM path is what makes the mode admissible: text escapes `&`, `<`, `>` and
 * the non-breaking space, an attribute value escapes `&` and `"`.
 */

import * as P from './hydration-protocol.js'

const TEXT = /[&<>\u00A0]/g
const TEXT_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '\u00A0': '&nbsp;' }
const ATTR = /[&"]/g
const ATTR_MAP = { '&': '&amp;', '"': '&quot;' }

/** Text content: `null` and `undefined` are empty, as `set_text` reads them. */
export function esc(value) {
  const s = value == null ? '' : '' + value
  return TEXT.test(s) ? s.replace(TEXT, (c) => TEXT_MAP[c]) : s
}

// What `set_attribute` writes as the DOM path writes it, read from the same
// sets so the two paths serialize alike. A boolean attribute is written as
// `name=""` for any truthy value; a property (`checked`, `selected`, a
// `<select>`'s `value`) is set on the node and never serialized, while an
// `<input>`'s live `value` is reflected to its attribute. A URL naming a
// scheme that executes is refused, as on the DOM path.
// Present or absent, by truthiness. Both paths read this one list.
export const BOOL = new Set([
  'disabled', 'readonly', 'required', 'checked', 'multiple', 'open',
  'hidden', 'selected', 'autofocus', 'autoplay', 'controls', 'default',
  'defer', 'formnovalidate', 'ismap', 'loop', 'muted', 'nomodule',
  'novalidate', 'playsinline', 'reversed', 'scoped', 'inert',
])
// The spread keys that are property names, by the attribute each is written as.
export const PROP_ATTR = {
  __proto__: null, className: 'class', htmlFor: 'for', readOnly: 'readonly',
  noValidate: 'novalidate', autoFocus: 'autofocus', formNoValidate: 'formnovalidate',
  playsInline: 'playsinline', isMap: 'ismap', noModule: 'nomodule',
}
const PROPS = new Set([
  'checked', 'selected', 'indeterminate', 'scrollTop', 'scrollLeft', 'selectedIndex',
  'defaultValue', 'defaultChecked', 'volume', 'currentTime', 'playbackRate', 'muted',
  'loop', 'autoplay', 'controls', 'open',
])
// The properties a browser reflects to an attribute, on the elements that
// have them: the DOM path's property write shows in its HTML, so the string
// mode writes the attribute too, or a prerendered <details open={x}> ships
// closed (FJS-4450). On any other element the name is an expando, written by
// a spread's setAttribute and by nothing else.
const MEDIA = ['audio', 'video']
const REFLECTS = new Map([
  ['open',           { tags: ['details', 'dialog'], attr: 'open' }],
  ['loop',           { tags: MEDIA,                 attr: 'loop' }],
  ['controls',       { tags: MEDIA,                 attr: 'controls' }],
  ['autoplay',       { tags: MEDIA,                 attr: 'autoplay' }],
  ['muted',          { tags: MEDIA,                 attr: 'muted' }],
  ['defaultChecked', { tags: ['input'],             attr: 'checked' }],
  ['defaultValue',   { tags: ['input'],             attr: 'value' }],
])
const ARIA_FALSE = new Set(['aria-expanded', 'aria-selected', 'aria-checked', 'aria-pressed'])

// The attributes whose VALUE is executed when its scheme says so. A URL out of
// a user-editable column — a profile website, a link in a comment, a redirect
// target read off a row — reaches these the way any other bound attribute does,
// so `javascript:` there is script in the app's own origin. HTML reads a name in
// any case (`HREF`, the IDL spelling `formAction`) and `<svg><a xlink:href>`
// navigates as `href` does, so the name is folded before it is looked up: a
// spread's keys come from data. Both paths ask this one function.
const URL_ATTRS = new Set(['href', 'src', 'action', 'formaction'])

// A URL parser drops ASCII whitespace and C0 controls before it reads a scheme,
// so `Java\nscript:` and ` JaVaScRiPt:` are the same URL to a browser. Stripped
// for the TEST only — nothing rewrites the value that gets written.
export const refusedURL = (name, value) =>
  value != null && URL_ATTRS.has(name.toLowerCase().replace(/^xlink:/, '')) &&
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the control characters are what this pattern removes or refuses
  /^(?:javascript:|data:text\/html)/.test(('' + value).replace(/[\u0000-\u0020]/g, '').toLowerCase())

/** A style attribute's `[property, value]` pairs. A `;` inside a string or a
 *  `url(…)` is part of the value. */
export function styleParts(s) {
  const out = []
  for (const [d] of ('' + s).matchAll(/(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\((?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^()"'])*\)|\\.|[^;])+/gs)) {
    const i = d.indexOf(':')
    if (d.trim()) out.push(i < 0 ? [d.trim()] : [d.slice(0, i).trim(), d.slice(i + 1).trim()])
  }
  return out
}

/** The pairs as the CSSOM writes them, which is how a `style:` directive leaves the attribute. */
export const joinStyle = (parts) => parts.map((p) => `${p.join(': ')};`).join(' ')

const cssText = (s) => joinStyle(styleParts(s))

/** Whether a `style:` value takes its property off the element. */
export const styleOff = (v) => v == null || v === '' || v === false

// Where the DOM path writes a live `value` as a property: `<textarea>` and
// `<select>` always, `<input>` unless its type is one of VALUE_ATTR_INPUTS.
const VALUE_PROP = new Set(['textarea', 'select', 'output'])
const VALUE_ATTR_INPUTS = new Set(['checkbox', 'radio', 'hidden', 'submit', 'button', 'reset', 'image'])

/**
 * The attributes of one element as ` name="value"…`, in the DOM path's order:
 * the template's static attributes with `class` last, then each live one as
 * its effect first ran. `entries` is `[name, value, live?]` in that order: a
 * plain attribute, `class:name` and `style:prop` directives, or `['...', obj]`
 * for a spread, which overrides an earlier name in place and appends a new
 * one. `scope` is the component's CSS class, written after the authored
 * classes and before any live one. `null`, `undefined` and `false` write
 * nothing; `true` writes the empty string on a boolean attribute and the word
 * on any other. `tag` decides whether a live `value` is a property.
 */
// The symbol `recorded()` in runtime.js writes under; `Symbol.for` makes the
// two modules agree without one importing the other's state.
const PROVENANCE = Symbol.for('mesa.provenance')

/**
 * The line of the field `read()` names as `[object, key]`, when that field was
 * recorded and still holds the value the line wrote (`FJS-D1231`); otherwise
 * undefined and the template's stamp stands. Both paths' `data-fjs-loc` on a
 * field read come from here.
 */
export function stampAt(read) {
  try {
    const [box, key] = read()
    const p = box?.[PROVENANCE]?.[key]
    if (p && p[1] === box[key]) return p[0]
  } catch {}
}

// A spread's keys come from data. The DOM path asks `setAttribute`, so this
// asks the document `initRenderer` installs, once per name; with none, a name
// holding a character that ends an attribute name in HTML's tokenizer would
// write the rest of the key as markup (FJS-872).
const NAME_BREAK = /[\s"'>/=\0]/
const _names = new Map()
function attributeName(name) {
  if (name === '' || NAME_BREAK.test(name)) return false
  const doc = globalThis.document
  // Only the document's answer is kept: one given with none installed would
  // outlive the render that had no document.
  if (!doc) return true
  let ok = _names.get(name)
  if (ok !== undefined) return ok
  ok = true
  try { doc.createElement('div').setAttribute(name, '') } catch { ok = false }
  if (_names.size > 4096) _names.clear()
  _names.set(name, ok)
  return ok
}

/*
 * The keys a spread may not carry, on both paths. A spread's KEYS come from
 * data — `{...record}` over a fetched row, and `{...$attributes}` through
 * every kit component — while an authored `innerHTML=` names itself in the
 * source the way `{@html}` does. Refused with a warning, since a spread that
 * silently stops carrying a key is what FJS-612 cost.
 */
export const SPREAD_REFUSED = new Set(['innerHTML', 'outerHTML', 'srcdoc', 'text'])

export function warnRefusedMarkup(tag, name) {
  console.warn(
    `[Mesa] {...spread} — ${name} refused on <${tag}>. ` +
    `A spread's keys come from data, so this one parses that data as markup. ` +
    `Write {@html} where the markup is the author's own.`
  )
}

/** Whether a spread key is an `on*` attribute; HTML reads attribute names in any case. */
export const isHandlerName = (name) => name.length > 2 && name.slice(0, 2).toLowerCase() === 'on'

/** An `on*` key holding anything but a function is a handler compiled from data. */
export function warnRefusedHandler(tag, name, value) {
  console.warn(
    `[Mesa] {...spread} — ${name} refused on <${tag}>: ` +
    `got ${typeof value}, and a non-function handler is source code. Pass the function itself.`
  )
}

/** The one warning for a spread key that is not an attribute name, on both paths. */
export function warnRefusedName(tag, name) {
  console.warn(
    `[Mesa] {...spread} — the DOM refused ${JSON.stringify(name)} as an attribute name on ` +
    `<${tag}>, so it was skipped and nothing was written. ` +
    `A spread's keys come from data; this one is not a name an attribute can have.`
  )
}

export function attrs(tag, entries, scope) {
  const out = new Map()
  // `class` and `style` are serialized where the FIRST write put them, and a
  // `class:` or a live `class=` adds its tokens in the order they ran.
  const classes = []
  const styles = []
  // Classes a `class:` turned off, the written ones included.
  const off = new Set()
  // happy-dom drops a `style=""` the moment a `style:` runs after the write
  // that put it there, and re-serializes a non-empty one the moment a
  // `style:` runs anywhere, even one that writes nothing.
  let styleDirective = false, styleTouchedAfter = false, liveValue = false
  const reserve = (name) => { if (!out.has(name)) out.set(name, '') }
  const set = (name, value, live, spread) => {
    // The scope class is in the DOM path's template, so with no authored
    // class it sits after the statics and ahead of the first live write.
    if (live && scope) reserve('class')
    if (name === '...') { for (const k in value) set(PROP_ATTR[k] ?? k, value[k], true, true); return }
    // A handler a spread carries is listened to on the DOM path, never written.
    if (live && typeof value === 'function') return
    if (spread) {
      // A key holding undefined was not given, so what is written before it stays.
      if (value === undefined) return
      if (!attributeName(name)) { warnRefusedName(tag, name); return }
      if (SPREAD_REFUSED.has(name)) { if (value != null) warnRefusedMarkup(tag, name); return }
      if (isHandlerName(name) && value != null) { warnRefusedHandler(tag, name, value); return }
      // The DOM path's `setAttribute` writes the word for a key no boolean
      // property answers.
      if (value === false && !BOOL.has(name) && !ARIA_FALSE.has(name)) { out.set(name, 'false'); return }
    }
    if (live && !value && BOOL.has(name)) { out.delete(name); return }
    if (name.startsWith('class:')) {
      const cls = name.slice(6)
      reserve('class')
      if (value) { off.delete(cls); classes.push(cls) } else off.add(cls)
      return
    }
    // A directive that writes nothing creates no attribute, so a later
    // write decides where `style` sits.
    if (name.startsWith('style:')) {
      const prop = name.slice(6)
      styleDirective = styleTouchedAfter = true
      if (!styleOff(value)) {
        // The DOM refuses a value holding a second declaration.
        if (styleParts(`p:${value}`).length === 1) { reserve('style'); styles.push(`${prop}: ${value};`) }
        return
      }
      // No value takes the property off, the written one included.
      const kept = styles.filter((d) => !d.startsWith(`${prop}: `))
      styles.length = 0
      styles.push(...kept)
      if (out.get('style')) out.set('style', joinStyle(styleParts(out.get('style')).filter(([p]) => p !== prop)))
      return
    }
    // A live `style` replaces the whole attribute, every directive before it
    // included; from a spread it is the CSSOM's text.
    if (name === 'style') {
      styleTouchedAfter = false
      if (live) styles.length = 0
      if (spread) { out.set('style', cssText(value ?? '')); return }
    }
    if (live && name === 'class') {
      reserve('class')
      if (value == null || value === false || value === '') return
      for (const c of ('' + value).split(/\s+/)) off.delete(c)
      classes.push('' + value)
      return
    }
    if (live && refusedURL(name, value)) { out.delete(name); return }
    const reflects = live && REFLECTS.get(name)
    if (reflects && reflects.tags.includes(tag)) {
      if (reflects.attr === 'value') out.set('value', value == null ? '' : '' + value)
      else if (value) out.set(reflects.attr, '')
      else out.delete(reflects.attr)
      return
    }
    if (reflects && spread) { if (value == null) out.delete(name); else out.set(name, '' + value); return }
    if (live && (PROPS.has(name) || (name === 'value' && VALUE_PROP.has(tag)))) return
    if (live && name === 'value' && tag === 'input') liveValue = true
    if (value === false && ARIA_FALSE.has(name)) { out.set(name, 'false'); return }
    if (value == null || value === false) { out.delete(name); return }
    if (value === true) { out.set(name, BOOL.has(name) || !live ? '' : 'true'); return }
    out.set(name, '' + value)
  }
  for (const [name, value, live] of entries) set(name, value, live)
  // A text-like input's value is a property on the DOM path, so no attribute;
  // a checkbox, radio, hidden or button input keeps it as HTML does.
  if (liveValue && !VALUE_ATTR_INPUTS.has(('' + (out.get('type') ?? 'text')).toLowerCase())) out.delete('value')
  // A class anything touched — a live write, a toggle, the scope — is the
  // DOM path's token list, each token once; a lone static class is the
  // template's text.
  const touched = scope || classes.length || out.has('class') && entries.some(([n, , l]) => (l && n === 'class') || n.startsWith('class:'))
  const cls = [out.get('class'), scope, ...classes].filter((c) => c)
  const tokens = touched ? [...new Set(cls.flatMap((c) => ('' + c).split(/\s+/)).filter((c) => c && !off.has(c)))] : cls
  if (tokens.length) out.set('class', tokens.join(' '))
  else out.delete('class')
  if (styles.length) out.set('style', [out.get('style') && cssText(out.get('style')), ...styles].filter(Boolean).join(' '))
  else if (out.get('style') === '') { if (styleTouchedAfter) out.delete('style') }
  else if (styleDirective && out.has('style')) out.set('style', cssText(out.get('style')))
  let s = ''
  for (const [name, value] of out) {
    s += ` ${name}="${ATTR.test(value) ? value.replace(ATTR, (c) => ATTR_MAP[c]) : value}"`
  }
  return s
}

// ── Islands — the marker a client loader reads ────────────────────────────────
//
// The payload lives here and not in runtime.js because both paths write it:
// the DOM path's `island()` wraps a comment node around it and the string
// mode pushes it as text, and a loader parses one shape. Why the marker is a
// pair of comments and not an element, and what `mount` does with it, is
// runtime.js § Islands.
export const ISLAND_OPEN  = 'mesa-island '
export const ISLAND_CLOSE = '/mesa-island'

export function islandPayload(props, meta) {
  const payload = {
    component: meta?.component ?? null,
    directive: meta?.directive ?? 'load',
  }
  if (meta?.media) payload.media = meta.media
  if (props && typeof props === 'object' && Object.keys(props).length) payload.props = props

  const dropped = []
  const retyped = []
  // Holder object -> the path that reached it, so a warning can name
  // `nested.inner` rather than `inner`: the walk is depth-first over the whole
  // payload and a bare key from it is indistinguishable from a top-level prop
  // (an array index arrives as `0`).
  const paths = new WeakMap()
  let json
  try {
    // A `function`, not an arrow, and that is the whole mechanism: JSON.stringify
    // calls a replacer with `this` bound to the HOLDER, so `this[key]` is the
    // value before `toJSON` ran. `value` is what will be written. The two
    // disagreeing is the class of bug JSON reports nothing about — a Date
    // prerenders as a Date and mounts as a string, a Map and a Set arrive as
    // `{}` — and the loader cannot recover it, because by then a Date IS a
    // string and a Map IS `{}`.
    json = JSON.stringify(payload, function (key, value) {
      if (typeof value === 'function' || typeof value === 'symbol') { dropped.push(key); return undefined }
      const raw = this?.[key]
      const at = key === '' ? '' : Array.isArray(this) ? `${paths.get(this) ?? ''}[${key}]`
        : paths.get(this) ? `${paths.get(this)}.${key}` : key
      if (value && typeof value === 'object') paths.set(value, at)
      // Map and Set are their own case: they carry no `toJSON`, so the replacer
      // is handed the collection itself and the retype test below cannot see
      // them — `raw === value` right up to the point JSON writes `{}`, because
      // neither has an enumerable own property to write.
      if (raw instanceof Map || raw instanceof Set) retyped.push(`${at} (${raw.constructor.name} -> {})`)
      else if (raw && typeof raw === 'object' && raw !== value) retyped.push(`${at} (${raw.constructor?.name ?? 'object'} -> ${typeof value})`)
      return value
    })
  } catch (e) {
    // Circular reference, BigInt, or a throwing toJSON. The island is still
    // worth marking — a loader can mount it with its own defaults — so degrade
    // to identity only rather than losing the marker altogether.
    console.warn(
      `[Mesa island] <${payload.component}> props could not be serialized (${e.message}). ` +
      `The marker is emitted without props; a client loader will mount this island with none.`
    )
    delete payload.props
    json = JSON.stringify(payload)
  }
  if (dropped.length) {
    console.warn(
      `[Mesa island] <${payload.component}> — ${dropped.join(', ')} dropped from the island marker. ` +
      `Functions and symbols do not survive JSON, so a client loader remounts this island without them. ` +
      `Pass serializable props to an island, or mount it from the client instead.`
    )
  }
  if (retyped.length) {
    console.warn(
      `[Mesa island] <${payload.component}> — ${retyped.join(', ')} changed type in the island marker. ` +
      `The server render holds the original value and the client mounts the JSON one, so this island's ` +
      `text changes when it wakes up — which reads as the component being wrong. ` +
      `Convert at the call site (a Date to \`.toISOString()\`, a Map or Set to an array or object), ` +
      `or mount this island from the client.`
    )
  }
  // Escape every `-` and `>` out of the payload.
  //
  // Only `-->` (and `--!>`) actually terminates a comment per the HTML spec, so
  // escaping `--` is enough for a conforming parser, and both parsers this
  // marker crosses are conforming today — happy-dom ended a comment at the
  // FIRST `>` in 14.12.3, which truncated a marker carrying one and made
  // `JSON.parse` throw on the fragment, and 20 does not. The `>` escape stays
  // anyway: the payload is written once for two parsers, only one of which this
  // package pins, and six bytes per occurrence is cheaper than finding out
  // again from a broken island.
  //
  // Both substitutions are inside JSON strings by construction — a number
  // cannot contain `-` except a leading minus or an exponent, neither of which
  // can produce `--`, and `>` occurs nowhere else in JSON — so `-` and
  // `>` parse back to exactly the original characters.
  return json.replace(/--/g, '\\u002d\\u002d').replace(/>/g, '\\u003e')
}


/**
 * The string mode's `client:*` call: the markers around the child's pushes.
 * A module compiled for the server never runs in a browser, so there is no
 * client branch here, where the DOM path's `island()` has one.
 */
export function island(out, Comp, props, meta) {
  out.push(`<!--${ISLAND_OPEN}${islandPayload(props, meta)}-->`)
  const r = Comp(out, props)
  out.push(`<!--${ISLAND_CLOSE}-->`)
  return r
}

// ── What the emitter asks at run time ─────────────────────────────────────────

/** HTML's void elements: no close tag, and nothing a child could be. */
export const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'])

/*
 * Tag names `<mesa:element this={tag}>` may not take, on either path. Each of
 * these ACTS on insertion rather than rendering: a `<script>` built with
 * createElement is not parser-inserted, so appending the authored children and
 * inserting it EXECUTES them -- with a `{code}` interpolation inside, the pair
 * is eval with two data inputs, and it survives SSR into whatever public file
 * `target: 'static'` writes. `<style>` runs the children as CSS, `<base>` and
 * `<meta http-equiv>` redirect the whole page, and `<link>`, `<iframe>`,
 * `<object>` and `<embed>` fetch and run something the copied attributes name.
 */
const ELEMENT_NAME = /^[a-zA-Z][^\s/>\0]*$/
const DYNAMIC_TAG_REFUSED = new Set(['script', 'style', 'base', 'link', 'meta', 'iframe', 'object', 'embed'])

/**
 * The tag a dynamic element is built from: the DOM path hands it to
 * `createElement`, the string mode writes it. Lowercased, as an HTML document
 * serializes any element it creates.
 */
export function dynamicTag(tag) {
  // A browser's createElement refuses any other name; happy-dom's accepts
  // `div onmouseover=…` and serializes it as written, so on a server the
  // tag would carry the attributes in it.
  if (typeof tag === 'string' && tag && !ELEMENT_NAME.test(tag)) {
    throw new Error(
      `[Mesa] <mesa:element this={…}> — ${JSON.stringify(tag)} refused: not a name an element ` +
      `can have. A tag starts with a letter and holds no space, '/' or '>'.`
    )
  }
  if (typeof tag === 'string' && DYNAMIC_TAG_REFUSED.has(tag.toLowerCase())) {
    throw new Error(
      `[Mesa] <mesa:element this={…}> — <${tag.toLowerCase()}> refused. A dynamic tag is ` +
      `markup, not a script host: this element acts when it is inserted, and the tag came ` +
      `from an expression. Write the element literally where it is the author's own.`
    )
  }
  if (typeof tag !== 'string' || !tag) {
    throw new Error(
      `[Mesa] <mesa:element this={…}> — expected a tag name, got ${
        typeof tag === 'string' ? "''" : String(tag)
      }. A dynamic element always has a tag; render nothing with {#if} instead.`
    )
  }
  return tag.toLowerCase()
}

/**
 * `<mesa:head>`'s buffer: the DOM path appends to `document.head`, which no
 * serializer reads, so the string mode keeps the head beside the body on
 * the one array a render owns and `wrapPage` splices it (`renderToHTML`
 * with `full`). Nested heads share the buffer.
 */
export function head(out) {
  // The buffer answers itself, so a `<mesa:head>` written inside one lands in
  // the page's head.
  const buf = (out.head ??= [])
  buf.head = buf
  return buf
}

// `_settle` awaits these one by one, so one that rejects while an earlier one is
// pending has no handler yet, and Node ends the process on it. The catch marks
// it handled; `_settle`'s own await still throws it.
function _wait(out, p) { p.catch(() => {}); out.push(p) }

/**
 * `{#await}` (`FJS-D1647`): a value that is not a promise writes `{:then}` in
 * place, as the DOM path mounts it; a promise pushes itself, settling to the
 * buffer of the branch it took, which `settle` writes where the block sat.
 * Neither path writes `{:pending}`. `scope` is `captureScope()` at the block,
 * so the branch's effects belong to the render and its `$context` reads find
 * their providers.
 */
export function awaitBlock(out, scope, value, then, fail, id, key) {
  if (!value?.then) { then?.(out, value); return }
  const buf = []
  const into = id == null ? null : _state
  _wait(out, Promise.resolve(value).then(
    (v) => { if (into) into[id + ' ' + key] = v; if (then) scope(() => then(buf, v)); return buf },
    (e) => { if (fail) scope(() => fail(buf, e)); return buf },
  ))
}

/**
 * A flagged `<mesa:boundary>`: written in place when its states have landed,
 * otherwise pushed as a promise `settle` writes once each has, either way.
 */
export function boundaryWait(out, scope, states, body) {
  if (!states.some((s) => s.loading)) { body(out); return }
  const buf = []
  _wait(out, Promise.all(states.map((s) => s.settled())).then(() => { scope(() => body(buf)); return buf }))
}

// A flagged render's settled `{#await}` values, by instance id and binding key
// (`IDEAS/hydration.md` 3.1): the client reads its entry instead of fetching the
// value a second time. Renders run one at a time (`render.js` `_queue`), so one
// collection is open at most.
let _state = null

/** Open the collection a flagged render's awaits write into. */
export function collectState(page) {
  _state = {}
  _page = page
  for (const [obj, rec] of _stores) { rec.start = _snap(obj); rec.seen = false }
}

/** Close it, handing back what the render settled. */
export function takeState() {
  for (const [obj, rec] of _stores) {
    const end = _snap(obj)
    if (end === rec.pristine) rec.writer = null
    else if (end !== rec.start) rec.writer = _page
  }
  const state = _state
  _state = _page = null
  return state ?? {}
}

// ─── carry-over (FJS-D2285) ───────────────────────────────────────────────────
//
// A build renders every page in one process, so a module store one page's
// route wrote still holds that value when the next page starts, and the next
// page publishes it as its own. Registered at import, before any route writes,
// so the value it was imported with is the one to compare against.

const _stores = new Map()
let _page = null
const _snap = (v) => { try { return JSON.stringify(v) } catch { return null } }

/** A flagged module's watched store, at import. */
export function store(obj, name) {
  if (obj === null || typeof obj !== 'object' || _stores.has(obj)) return
  _stores.set(obj, { name, pristine: _snap(obj), start: null, seen: false, writer: null })
}

/** A flagged component watches the store during this render. */
export function watched(obj) {
  const rec = _stores.get(obj)
  if (!rec || rec.seen || _page === null) return
  rec.seen = true
  if (rec.writer !== null && rec.start !== rec.pristine)
    console.warn(`[Mesa] hydratable: store '${rec.name}' starts page ${_page} holding a value page ${rec.writer} wrote. ` +
      'A build renders every page in one process, so this page publishes that value as its own. ' +
      "Write the store from this page's own data, or reset it before the page renders.")
}

/** A flagged awaited `const`: its value, once it lands in this render, under
 *  the id its call site gave this instance and the const's own key. */
export function asyncState(out, key, state, get) {
  const into = _state
  if (!into) return
  const id = out.$$hid ?? '0'
  state.settled().then(() => { if (_state === into && state.error === null) into[id + ' ' + key] = get() })
}

/** Replace each promise `awaitBlock` pushed with its branch, the branch's own
 *  awaits first; a branch's `<mesa:head>` joins the render's head. Null when
 *  nothing waits, so the render does not yield (`settleAwaits` says why). */
export function settle(out) {
  const waits = (buf) => buf?.some((x) => typeof x !== 'string' && x?.then)
  return waits(out) || waits(out.head) ? _settle(out) : null
}
async function _settle(out) {
  for (let i = 0; i < out.length; i++) {
    if (!out[i]?.then) continue
    const buf = await out[i]
    await _settle(buf)
    if (buf.head) head(out).push(...buf.head)
    out[i] = buf.join('')
  }
  // An `{#await}` inside `<mesa:head>` waits on the head's own buffer.
  if (out.head && out.head !== out) await _settle(out.head)
}

/**
 * The comment data Mesa owns: the root marker and every `$`-prefixed anchor
 * (`ANCHOR_DATA`). The static renderer strips these and nothing else, so an
 * `<!--[if mso]>` conditional and a comment an author wrote through `{@html}`
 * survive (`FJS-906`). One test, read by `render.js` for the DOM path and by
 * `parsedHTML()` for the string one.
 */
export function isAnchorComment(data) {
  return data === 'mesa-root' || data.startsWith('$')
}

/**
 * `{@html expr}`: the DOM path parses the string through a `<template>`
 * (`setInnerHTML`) and the page is serialized from the parsed nodes, so a
 * malformed string comes out repaired and a `$`-anchor in it stripped.
 * Pushed verbatim the two paths would disagree on exactly those strings, so
 * the string mode parses it the same way and writes the parse — through the
 * document `initRenderer` installs, since the mode owns no window
 * (`IDEAS/server-render-without-dom.md` Q2 B, Q1 A).
 */
export function parsedHTML(value) {
  if (value == null || value === '') return ''
  const doc = globalThis.document
  if (!doc) {
    throw new Error(
      '[Mesa] {@html} in string mode parses its markup through the document initRenderer() ' +
      'installs, and none is installed. Call initRenderer() before rendering, as renderToHTML does.'
    )
  }
  const tpl = doc.createElement('template')
  tpl.innerHTML = '' + value
  const box = doc.createElement('div')
  box.appendChild(tpl.content)
  dropAnchors(box)
  return box.innerHTML
}
// A hand walk, as `render.js` walks: happy-dom's TreeWalker changed what
// `SHOW_COMMENT` matches between the versions this package has pinned.
function dropAnchors(node) {
  for (let n = node.firstChild, next; n; n = next) {
    next = n.nextSibling
    if (n.nodeType === 8) { if (isAnchorComment(n.data)) n.remove() }
    else if (n.nodeType === 1) dropAnchors(n)
  }
}

// ─── hydration markers ────────────────────────────────────────────────────────
//
// What a `hydratable` render writes (`FJS-D2286`, `IDEAS/hydration.md` Phase 1),
// spelled by `hydration-protocol.js`, which the client parses with. An id is
// the parent's id, a call site's source offset and a row key, so a block
// rendering a different number of children moves no id outside itself.

/** The id a call site handed this instance, or `parent` when none did. */
export function hid(out, parent) {
  const id = out.$$hid
  out.$$hid = undefined
  return id ?? parent
}

/** Run a component or snippet call with the id its call site gives it. */
export function call(out, parent, site, fn) {
  out.$$hid = parent + '.' + site
  try { fn() } finally { out.$$hid = undefined }
}

export const rowIds = P.rowIds
export const instance = (id, scope) => `<!--${P.INSTANCE} ${id} ${scope || '-'}-->`
export const mark = (id, key) => `<!--${P.MARK} ${id} ${key}-->`
export const blockOpen = (id, key, state) => `<!--${P.OPEN} ${id} ${key}${state == null ? '' : ' ' + state}-->`
export const row = (id) => `<!--${P.ROW} ${id}-->`
export const blockClose = (id, key) => `<!--${P.CLOSE} ${id} ${key}-->`

/** The marker of a live text whose element holds no comment, written after that element. */
export const innerMark = (id, key) => `<!--${P.MARK} ${id} ${key} ${P.INNER}-->`

/** A live text run, escaped already, and its marker. */
export function textMark(value, id, key) {
  return value === '' ? `<!--${P.MARK} ${id} ${key} ${P.EMPTY}-->` : value + mark(id, key)
}
