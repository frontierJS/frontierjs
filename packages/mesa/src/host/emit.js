/**
 * The host emitter: the stage compile() runs for every target in
 * `targets.js` (`FJS-D699`, `FJS-D1074`). Reads `ctx.ir` and writes the
 * component's template block as calls on `$$host`, the target's runtime,
 * into `ctx.module.body`, where the DOM builder would have written its
 * template and traversal. Every function here takes the target's profile
 * as `t`; nothing names a target or an engine.
 *
 * It refuses rather than approximates: a tag or event missing from the
 * target's tables, any directive and every `unlowered` node throw
 * `X at File.mesa:L:C has no <target> lowering`, the first offender in
 * document order. `hostOffenses` is the one list of them — the emitter
 * throws its head and the portability report (`scripts/corpus.mjs
 * --portability <target>`) tallies all of it, so the report cannot count a
 * node the emitter would paint or miss one it refuses. A file with a
 * `<script module>` is not refused at compile: the compiler keeps that half
 * and moves the throw into the default export (`targetRefusal`, `FJS-2182`).
 *
 * A profile with `mode: 'string'` (the server, `FJS-D1634`) takes the same
 * walk and a different line body: the template is written as pushes onto
 * `$$out`, the array `__anchor` names on that path, with `{#if}` a JS `if`,
 * `{#each}` a `for` and a snippet a function pushing to its own anchor. No
 * render effects and no blocks: a server render runs the graph once. Static
 * text and attributes are escaped here at compile time by the functions the
 * runtime (`runtime-server.js`) applies to live values, so the two cannot
 * drift. A child component is called with `$$out` as its anchor, so a tree
 * is string mode throughout or not at all (`render-component.js` falls the
 * whole tree back). A kind the string mode does not lower yet throws the
 * same refusal as a missing tag.
 *
 * The lines are built EAGERLY and the xNode only writes them. The head
 * declarations (`$$props`, `$$emit`, …) are emitted only when
 * `ctx.inuse` says a template expression reached for them, and the head
 * resolves before the body — a `detectDependency` made at write time would
 * come too late, which is why the DOM builder makes its own at build time.
 */

import { xNode, Q, PRESERVE_WHITESPACE, CHEAP_PROP, contentFallback, componentPropsObject, liveBinding, bindingKey, hydrationSite, dynamicElementBlock, LOC_ATTR } from '../compiler.js'
import { htmlEntitiesToText } from '../entities.js'
import { eachNode } from '../ir.js'
import { esc, attrs as attrString, VOID } from '../runtime-server.js'

const IDENT = /^[A-Za-z_$][\w$]*$/
/** A single-quoted JS string literal. */
function q1(s) {
  return "'" + String(s)
    .replace(/\\/g, '\\\\').replace(/'/g, "\\'")
    .replace(/\n/g, '\\n').replace(/\r/g, '\\r') + "'"
}
/** The static part of a template literal. */
const tq = (s) => Q(s, true)

const refusalText = (t, what, loc) => `${what}${loc ? ` at ${loc}` : ''} has no ${t.name} lowering`

/** The source spelling of a node the IR did not lower, for the refusal. */
function spelling(u) {
  const n = u.node
  switch (u.what) {
    case 'component':    return `<${n.name}>`
    case 'mesa-element': return `<mesa:${n.elArg}>`
    case 'await':        return '{#await}'
    case 'snippet':      return '{#snippet}'
    case 'fragment':     return '{#fragment}'
    case 'virtual-each': return '{#virtual each}'
    case 'block':        return `{#${n.name}}`
    case 'render':       return '{@render}'
    case 'html':         return '{@html}'
    case 'debug':        return '{@debug}'
    case 'js-text':      return '{*…}'
    case 'systag':       return `{${n.value.match(/^@[\w-]*/)?.[0] ?? '@'}}`
    default:             return `{${u.what}}`
  }
}

/** The source spelling of a lowered node the string mode does not write yet. */
function kindSpelling(n) {
  switch (n.kind) {
    case 'component':       return `<${n.name}>`
    case 'dynamic-element': return '<mesa:element>'
    case 'portal':          return '<mesa:portal>'
    case 'boundary':        return '<mesa:boundary>'
    case 'head':            return '<mesa:head>'
    case 'html':            return '{@html}'
    case 'await':           return '{#await}'
    default:                return `{${n.kind}}`
  }
}

/** Groups a directive's name for the report: `bind:value` and `bind:checked` are one gap. */
function directiveShape(name) {
  if (name === '{@attach}') return name
  if (name.startsWith('{...')) return '{...spread}'
  if (name.startsWith('{*') || name.startsWith('*{')) return '{*…}'
  if (name[0] === '{') return '{…}'
  if (name[0] === ':') return ':…'
  return name.match(/^[\w-]+:/)?.[0] ?? name
}

// ─── what does not lower ──────────────────────────────────────────────────────

/**
 * Every node in `ir` the target cannot paint, in document order, then every
 * `<style>` rule its stylesheet cannot (`cssOffense`), as
 * `{ what, shape, loc }`: `what` is the refusal's subject (`<table>`,
 * `bind:value`), `shape` the group a report counts it under (`<table>`,
 * `bind:`, `{...spread} on a component`).
 *
 * The walk goes on under a refused element, because a lowering for the outer
 * tag lowers none of its contents. It cannot go under an `unlowered` node —
 * the IR keeps no children there — so what an `{#await}` or a `<component
 * this>` holds is unseen until that node lowers. A component's own file is
 * not read: whether the CHILD lowers is the caller's question, which the
 * portability report answers by following the import.
 */
const blank = (n) => n.kind === 'comment' ||
  (n.kind === 'text' && n.parts.every((p) => p.kind === 'static' && !p.value.trim()))

/** The attribute `tags.js` says an image cannot be painted without, if `n` lacks it. */
const missing = (t, n) => [t.tags[n.tag]?.text].filter((a) => a && !n.attrs.some((x) => x.name === a))
const paints = (t, n) => !!t.tags[n.tag] && !missing(t, n).length

const ariaHidden = (n) => n.attrs.some((a) => a.name === 'aria-hidden' && a.value === 'true')

/**
 * The elements the terminal leaves out rather than refuses: a tag missing
 * from `tags.js`, or an image lacking its `text` attribute, on an element that
 * is, or sits inside, a static
 * `aria-hidden="true"`. The author has said a reader needs nothing there —
 * the icon in an alert, a sort arrow beside a header — so the terminal paints
 * what assistive technology reads. Lexical: a component called inside one is
 * its own file and answers for itself. One answer for `hostOffenses` and
 * the emitter both, so the report cannot count a node the emitter drops.
 */
export function hostDropped(ir, t) {
  const dropped = new Set()
  const walk = (children, hidden) => eachNode(children, (n) => {
    if (n.kind !== 'element' && n.kind !== 'dynamic-element') return
    const h = hidden || ariaHidden(n)
    if (h && n.kind === 'element' && !paints(t, n)) { dropped.add(n); return false }
    if (h && !hidden) { walk(n.children, true); return false }
  })
  walk(ir.children, false)
  return dropped
}

/**
 * A field's text is its value, never its children: the engine's field is a
 * layout leaf, and adding a child to one aborts the process. Static text is
 * the starting value, which a `value=` beside it writes over as the property
 * does in a browser, less the one newline HTML drops after the open tag. Live
 * text without a `value=` is refused, since a browser moves a field's text
 * into it only until someone types, and a terminal writing it would overwrite
 * what was typed. A string mode writes markup, where a field's text is its
 * content, so none of this applies there.
 */
const isField = (t, n) => t.mode !== 'string' && ['input', 'textarea'].includes(t.tags[n.tag]?.role)
// A `<progress>`'s children are the fallback a browser shows only when it
// cannot draw the bar, and an `<svg>`'s are drawing, which a terminal shows
// as the image's text; nothing in either is built or refused.
const childless = (t, n) => ['progress', 'image'].includes(t.tags[n.tag]?.role)
// The roles a person changes the value of, so the only ones a `bind:value`
// hears back from.
const CONTROLS = ['input', 'textarea', 'select']
// HTML reads everything between these tags as text, so a hydration marker
// written there is text on the page and not a comment.
const TEXT_ONLY = new Set(['title', 'textarea'])
const hasValue = (n) => n.attrs.some((a) => a.name === 'value')
const liveText = (n) => n.children.some((c) => !blank(c) && !(c.kind === 'text' && c.static))
const fieldText = (n) => n.children
  .filter((c) => c.kind === 'text').flatMap((c) => c.parts).map((p) => p.value).join('')
  .replace(/^\r?\n/, '')

/**
 * Where a `<pre>`'s whitespace is the content, a browser still drops two
 * newlines: the one right after the open tag, and one ending the block,
 * which opens no line. The engine paints both, so the text that starts the
 * block loses its first and the text that ends it loses its last.
 */
const preserves = (t, n) => PRESERVE_WHITESPACE.has(n.tag) && !isField(t, n)
function preEdges(n, starts, ends) {
  const first = n.children[0]
  if (first?.kind === 'text' && first.parts[0]?.kind === 'static') starts.add(first)
  let last = n.children.at(-1)
  while (last?.kind === 'element' && last.children.length) last = last.children.at(-1)
  if (last?.kind === 'text' || last?.kind === 'html') ends.add(last)
}
/**
 * The white space between two siblings that may sit in one line, which a
 * browser paints as one space: `</kbd> <kbd>`, `</button> <button>`. Kept as
 * one space unless either neighbor is a block tag, beside which a browser
 * paints none. One beside a component, a block or a slot cannot be judged
 * here, and the runtime drops it where it starts a line (`flow`).
 */
function spacesIn(t, children) {
  const out = new Set()
  const real = children.filter((c) => c.kind !== 'comment' && c.kind !== 'snippet' && c.kind !== 'const')
  const block = (c) => c?.kind === 'element' && !t.isInline(c.tag)
  real.forEach((c, i) => {
    if (i === 0 || i === real.length - 1 || !blank(c)) return
    if (!block(real[i - 1]) && !block(real[i + 1])) out.add(c)
  })
  return out
}
const TEXT_ATTRS = new Set(['alt', 'value', 'placeholder', 'title', 'label', 'aria-label', 'aria-valuetext'])
const LEADING_NEWLINE = /^\r?\n/
const TRAILING_NEWLINE = /\r?\n$/

/**
 * An `<input>` is the control its `type` names (`INPUT_TYPES`). A static type
 * the table lacks is refused here, and a live one when it is written. A bind
 * that does not fit the type is refused too: `checked` and `group` are a
 * check's, `value` a field's, and a file input takes none. A live `type`
 * cannot be judged here, so the runtime refuses that pairing when it binds.
 */
function inputOffenses(t, n, add) {
  const type = n.attrs.find((a) => a.name === 'type')
  if (typeof type?.value === 'object') return
  const kind = t.inputKind(type?.value)
  if (!kind) {
    add(`type="${type.value}" on <input>`, `type="${type.value}" on <input>`, n.loc)
    return
  }
  for (const b of n.binds) {
    if (kind !== 'file' && (b.name === 'value') === (kind === 'field')) continue
    add(`bind:${b.name} on <input type="${type?.value ?? 'text'}">`, `bind:${b.name} on <input type="${type?.value ?? 'text'}">`, b.loc)
  }
}

// What the DOM path binds to a property — `bindInput`, `bindGroup`,
// `bindMask` — and so serializes nothing; the string mode drops these rather
// than refusing them, and refuses the rest by name as the DOM path does.
const PROPERTY_BIND = /^(?:bind:|:)(?:value|checked|files|group)(?:\||$)/

const elementOffenses = (t, n, add) => {
  for (const d of n.directives) {
    if (d.scroll && t.mode === 'string') continue
    if (t.mode === 'string' && PROPERTY_BIND.test(d.name)) continue
    add(d.name, directiveShape(d.name), d.loc)
  }
  for (const h of n.handlers) if (!t.events[h.event]) add(`on${h.event}`, `on${h.event}`, h.loc)
}

// `passive` promises a browser the handler never prevents a scroll; a
// terminal scrolls nothing, so it has no listener option to become.
const listenerOptions = (h) => {
  // Beside `self` or `trusted`, `once` is kept inside the handler.
  const filtered = h.modifiers.some((m) => m.name === 'self' || m.name === 'trusted')
  const opts = h.modifiers.filter((m) => m.name === 'capture' || (m.name === 'once' && !filtered)).map((m) => `${m.name}: true`)
  return opts.length ? `, { ${opts.join(', ')} }` : ''
}

export function hostOffenses(ir, t) {
  const out = []
  const add = (what, shape, loc) => out.push({ what, shape, loc })
  const dropped = hostDropped(ir, t)
  // A cell alone in its row already fills the row, so its colspan moves no
  // value under another header: the empty-state row every table carries.
  const alone = new Set()
  eachNode(ir.children, (n) => {
    if (dropped.has(n)) return false
    switch (n.kind) {
      case 'element':
        if (!t.tags[n.tag]) add(`<${n.tag}>`, `<${n.tag}>`, n.loc)
        for (const a of missing(t, n)) add(`<${n.tag}> without ${a}`, `<${n.tag}> without ${a}`, n.loc)
        if (n.tag === 'tr') {
          const cells = n.children.filter((c) => !blank(c))
          if (cells.length === 1 && cells[0].kind === 'element') alone.add(cells[0])
        }
        for (const a of n.attrs) {
          if (!t.tags[n.tag]?.refuses?.includes(a.name)) continue
          if (a.name === 'colspan' && alone.has(n)) continue
          // A live `multiple` is checked when it is written, since the kit's
          // `<Select>` passes `multiple={multiple}`, false unless asked.
          if (a.name === 'multiple' && typeof a.value === 'object') continue
          add(`${a.name} on <${n.tag}>`, `${a.name} on <${n.tag}>`, n.loc)
        }
        // A bind is dropped whole in the string mode (`emitElementString`),
        // so which control carries it is not graded there.
        if (t.mode === 'string') {} else if (!CONTROLS.includes(t.tags[n.tag]?.role)) {
          for (const b of n.binds) add(`bind:${b.name} on <${n.tag}>`, 'bind: on a non-control', b.loc)
        } else if (n.tag === 'input') inputOffenses(t, n, add)
        if (isField(t, n) && !hasValue(n) && liveText(n)) {
          add(`live text in <${n.tag}> without value=`, `live text in <${n.tag}>`, n.loc)
          return false
        }
        elementOffenses(t, n, add)
        return childless(t, n) ? false : undefined
      // A tag that is a read is checked against the same table when it is
      // built, naming the tag; only a literal one can be refused here.
      case 'dynamic-element': {
        if (!n.tag) add('<mesa:element> without this', '<mesa:element> without this', n.loc)
        else if (/^"[^"]*"$/.test(n.tag.code) && !t.tags[JSON.parse(n.tag.code)]) {
          add(`<${JSON.parse(n.tag.code)}>`, `<${JSON.parse(n.tag.code)}>`, n.loc)
        }
        elementOffenses(t, n, add)
        return
      }
      // The window is the end of every event's path; on a node target a
      // document and a body would be two more stops on it that no component
      // here listens at. The string mode writes no listener for any of them.
      case 'global': {
        const string = t.mode === 'string'
        const tag = `<mesa:${n.target}>`
        if (n.target !== 'window' && !string) add(tag, tag, n.loc)
        elementOffenses(t, n, add)
        if (n.ref) add(`bind:this on ${tag}`, `bind:this on ${tag}`, n.loc)
        for (const b of n.binds) add(`bind:${b.name} on ${tag}`, `bind: on ${tag}`, b.loc)
        for (const a of n.attachments) add(`{@attach} on ${tag}`, `{@attach} on ${tag}`, a.loc)
        return
      }
      case 'text':
        for (const p of n.parts) if (p.kind === 'unlowered') add(spelling(p), spelling(p), p.loc)
        return
      // A head and a boundary are the string mode's; a node target paints
      // one surface and has no document head.
      case 'boundary':
      case 'head':
      case 'await':
        return t.mode === 'string' ? undefined : add(kindSpelling(n), kindSpelling(n), n.loc)
      case 'portal':
      case 'html':
      case 'component':
      case 'comment':
      case 'if':
      case 'each':
      case 'key':
      case 'snippet':
      case 'render':
      case 'const':
        return
      case 'unlowered':
        return add(spelling(n), n.what === 'component' ? 'component' : spelling(n), n.loc)
      default:
        return add(`{${n.kind}}`, `{${n.kind}}`, n.loc)
    }
  })
  for (const r of ir.styles?.rules ?? []) {
    const o = t.cssOffense(r.prelude)
    if (o) add(o.what, o.shape, r.loc)
  }
  return out
}

/** The refusal for `ir`'s first offender in document order, or null when it lowers. */
export function hostRefusal(ir, t) {
  const [first] = hostOffenses(ir, t)
  return first ? refusalText(t, first.what, first.loc) : null
}

// ─── emit ─────────────────────────────────────────────────────────────────────

export function buildHost(ctx, t) {
  const ir = ctx.ir
  for (const d of ir.diagnostics ?? []) ctx.analysis.errors.push(d)
  const refused = hostRefusal(ir, t)
  if (refused) throw new Error(refused)
  const dropped = hostDropped(ir, t)
  const string = t.mode === 'string'
  // The DOM path stamps the component's css id on any element with a class,
  // styled or not; a host target carries a scope only for its stylesheet.
  const scope = !t.paintsCss ? null : string ? ctx.css?.id : ir.styles?.scope
  const styled = !!ctx.css?.active?.()

  const seq = { el: 0, t: 0, m: 0, s: 0, arr: 0, id: 0, prop: 0 }
  // A hydratable render's markers (FJS-D2286) are written by the flagged string
  // mode alone, so an unflagged render keeps its bytes (FJS-D2176). `idVar`
  // names the structural id of whatever instance or row the code being
  // emitted renders under.
  let hyd = string && !!ctx.config?.hydratable
  let idVar = '$$id0'
  const withId = (name, fn) => { const outer = idVar; idVar = name; try { fn() } finally { idVar = outer } }
  const keyOf36 = (n) => q1(bindingKey(n.start))
  const lines = []
  // The string mode gathers a run of static text and holes and writes it as
  // ONE push — a template literal, or a plain string when nothing is live.
  // Any other line ends the run, so a `for` or an `if` never splits one.
  const run = []
  let runInd = 0
  const flush = () => {
    if (!run.length) return
    const live = run.some((c) => typeof c !== 'string')
    // Neighboring text is escaped as one, or a `$` and a `{` from two chunks
    // meet as a live hole.
    const chunks = run.reduce((all, c) => {
      if (typeof c === 'string' && typeof all.at(-1) === 'string') all[all.length - 1] += c
      else all.push(c)
      return all
    }, [])
    const body = live
      ? '`' + chunks.map((c) => (typeof c === 'string' ? tq(c) : '${' + c.code + '}')).join('') + '`'
      : q1(run.join(''))
    lines.push([runInd, `$$out.push(${body});`])
    run.length = 0
  }
  const line = (ind, text) => { flush(); lines.push([ind, text]) }
  const push = (ind, text) => { if (run.length && runInd !== ind) flush(); runInd = ind; if (text) run.push(text) }
  const hole = (ind, code) => { push(ind, ''); run.push({ code }) }
  const dep = (e) => ctx.detectDependency(e.raw)
  const unwritten = (n) => { throw new Error(refusalText(t, kindSpelling(n), n.loc)) }

  const emitFragment = (children, ind) => {
    line(ind, 'const $$b = $$host.fragment();')
    emitChildren(children, '$$b', ind)
    line(ind, 'return $$b;')
  }

  // How many `<pre>`s the node being emitted sits in, and the texts at a
  // `<pre>`'s two edges (`preEdges`). The DOM path writes a `<pre>`'s text
  // whole, so the string mode reads neither set.
  let inPre = 0
  const startsPre = new Set()
  const endsPre = new Set()
  const spaces = new Set()

  // A body's snippets are declared before anything in it, since a
  // `{@render}` may come first in the source.
  const emitChildren = (children, parent, ind) => {
    for (const c of spacesIn(t, children)) spaces.add(c)
    for (const c of children) if (c.kind === 'snippet') emitSnippet(c, c.varName, ind)
    if (!hyd) {
      for (const c of children) if (c.kind !== 'snippet' && !dropped.has(c)) emitNode(c, parent, ind)
      return
    }
    // A live text run is written whole, so its marker follows the one Text
    // node the DOM builder makes of it, and an empty run is said to be empty.
    // A text that follows anything but an element or a block's close would
    // merge into the text before it when the browser parses the page.
    let prev = null
    const transparent = (c) => c.kind === 'snippet' || c.kind === 'const' || (c.kind === 'comment' && !ctx.config?.preserveComments)
    for (let i = 0; i < children.length; i++) {
      const c = children[i]
      if (c.kind === 'snippet' || dropped.has(c)) continue
      if (c.kind === 'text' && c.live) {
        const pieces = [c]
        while (i + 1 < children.length && (transparent(children[i + 1]) || (children[i + 1].kind === 'text' && children[i + 1].start === c.start))) {
          const next = children[++i]
          if (next.kind === 'text') pieces.push(next)
          else if (next.kind !== 'snippet' && !dropped.has(next)) emitNode(next, parent, ind)
        }
        if (prev && !['element', 'dynamic-element', 'if', 'each', 'await'].includes(prev.kind)) push(ind, '<!>')
        emitLiveRun(pieces, ind)
        prev = c
        continue
      }
      emitNode(c, parent, ind)
      if (!transparent(c)) prev = c
    }
  }

  // The DOM path's shape: an anchor, then one getter per argument, and the
  // content placed before the anchor.
  // Content passed to a component is marked, as on the DOM path, so the
  // child can report what it drops.
  const emitSnippet = (n, name, ind, content = false) => {
    const fn = `(${['__anchor', ...n.params].join(', ')}) => {`
    line(ind, `const ${name} = ${content ? `$$runtime.content(${fn}` : fn}`)
    // A parameter the caller passed nothing for reads as undefined.
    for (const p of n.params) line(ind + 1, `${p} ??= () => {};`)
    if (hyd) {
      const id = `$$id${++seq.id}`
      line(ind + 1, `const ${id} = $$host.hid(__anchor, ${idVar});`)
      line(ind + 1, 'const $$out = __anchor;')
      withId(id, () => emitChildren(n.children, '$$out', ind + 1))
      flush()
    } else if (string) {
      line(ind + 1, 'const $$out = __anchor;')
      emitChildren(n.children, '$$out', ind + 1)
      flush()
    } else {
      line(ind + 1, 'const $$b = $$host.fragment();')
      emitChildren(n.children, '$$b', ind + 1)
      line(ind + 1, '$$host.append(__anchor, $$b);')
    }
    line(ind, content ? '});' : '};')
  }

  const emitRender = (n, parent, ind) => {
    hydrationSite(ctx, 'site', n.start)
    const m = string ? '$$out' : marker(parent, ind)
    dep(n.callee)
    const given = n.args.map((a) => { dep(a); return `() => (${a.code})` })
    const args = [m, ...given].join(', ')
    // A string is written once; a drawn target replaces the content with the snippet.
    if (n.swaps && !string) {
      line(ind, `$$host.keyBlock(${m}, () => (${n.callee.code}), ($$sf) => {`)
      line(ind + 1, 'const $$b = $$host.fragment();')
      const at = marker('$$b', ind + 1)
      line(ind + 1, `${n.guard ? 'if ($$sf) ' : ''}$$sf(${[at, ...given].join(', ')});`)
      line(ind + 1, 'return $$b;')
      line(ind, '});')
      return
    }
    if (hyd) {
      // Bounded, so the client finds the content by this site's key without
      // reading the element around it, which the server never keyed.
      const call = (fn) => `$$host.call($$out, ${idVar}, ${keyOf36(n)}, () => ${fn}(${args}))`
      hole(ind, `$$host.blockOpen(${idVar}, ${keyOf36(n)})`)
      if (n.guard) line(ind, `{ const $$sf = ${n.callee.code}; if ($$sf) ${call('$$sf')}; }`)
      else line(ind, `${call(n.callee.code)};`)
      hole(ind, `$$host.blockClose(${idVar}, ${keyOf36(n)})`)
    } else if (n.guard) line(ind, `{ const $$sf = ${n.callee.code}; if ($$sf) $$sf(${args}); }`)
    else line(ind, `${n.callee.code}(${args});`)
  }

  // A changed tag is a different node, so the element is rebuilt under a
  // key, as the DOM path's keyBlock rebuilds it.
  const emitDynamicElement = (n, parent, ind) => {
    const block = { start: dynamicElementBlock(n.start) }
    hydrationSite(ctx, 'block', block.start)
    if (string) {
      dep(n.tag)
      if (hyd) hole(ind, `$$host.blockOpen(${idVar}, ${keyOf36(block)})`)
      line(ind, '{')
      line(ind + 1, `const $$tag = $$host.dynamicTag(${n.tag.code});`)
      emitElementString(n, ind + 1, '$$tag')
      line(ind, '}')
      if (hyd) hole(ind, `$$host.blockClose(${idVar}, ${keyOf36(block)})`)
      return
    }
    const m = marker(parent, ind)
    dep(n.tag)
    line(ind, `$$host.keyBlock(${m}, () => (${n.tag.code}), ($$tag) => {`)
    line(ind + 1, 'const $$b = $$host.fragment();')
    emitElement(n, '$$b', ind + 1, '$$tag')
    line(ind + 1, 'return $$b;')
    line(ind, '});')
  }

  // The open tag is written at compile time when every attribute is static,
  // and by `$$host.attrs` when one is live; both are the one serializer in
  // `runtime-server.js`, handed the entries in source order. Handlers and
  // attachments have no server half and are dropped, and so is every
  // `bind:`: the DOM path writes a bound value to a PROPERTY, which no
  // serializer reads, so `<input bind:value={v}>` is `<input>` on both paths
  // (`FJS-D1643`). `bind:this` is handed null, so a script that guards on the
  // node skips its write as it does before mount. `dyn` names the variable
  // holding a `<mesa:element>`'s tag: every attribute is then live, since
  // the serializer's rules read the tag.
  const emitElementString = (n, ind, dyn = null) => {
    // The DOM path's order, which decides where happy-dom serializes each
    // attribute: the template's static attributes with `class` last, then
    // the live pieces in source order, where a run of consecutive live
    // attributes writes its once-written members first (the rule's `live`). The
    // scope class is on an element with a static class, or on every one of a
    // styled component.
    const statics = [], pieces = []
    let cls = null, inner = null
    for (const a of n.attrs) {
      if (typeof a.value === 'object') {
        dep(a.value.expr)
        pieces.push({ at: a.at, plain: a.value.kind !== 'spread', entry: [a.value.kind === 'spread' ? '...' : a.name, a.value.expr.code], live: a.value.expr.live })
      // A bare `class` is nothing to write: the DOM path's page has none.
      } else if (a.name === 'class') { if (a.value !== true) cls = [a.name, htmlEntitiesToText(a.value)] }
      // A literal style never reaches the DOM path's template (FJS-D1464): it
      // is the first write after the template, so it serializes after every
      // static and the scope class, and before any other live piece. An
      // empty one stays in the template.
      else if (a.name === 'style' && a.value && a.value !== true) pieces.push({ at: -1, plain: true, entry: ['style', q1(htmlEntitiesToText(a.value))] })
      else statics.push([a.name, a.value === true ? true : htmlEntitiesToText(a.value)])
    }
    // The stamp is the DOM template's last attribute before `class`; on a
    // field read its value is decided at render, in the same position.
    if (n.stamp) {
      const { at, read } = n.stamp
      statics.push([LOC_ATTR, read ? { code: `$$host.stampAt(() => [${read.box}, ${read.key}]) ?? ${q1(at)}` } : at])
    }
    if (cls) statics.push(cls)
    // After every other piece, as the DOM path binds them: a `style:` wins.
    for (const st of n.styles) { dep(st.expr); pieces.push({ at: Infinity, entry: [`style:${st.prop}`, st.expr.code], live: st.expr.live }) }
    for (const c of n.classes) { dep(c.expr); pieces.push({ at: c.at, entry: [`class:${c.name}`, `!!(${c.expr.code})`], live: c.expr.live }) }
    pieces.sort((a, b) => (a.at === b.at ? 0 : a.at - b.at))
    const lives = []
    let run = []
    const once = (p) => !p.live
    const endRun = () => { lives.push(...run.filter(once), ...run.filter((p) => !once(p))); run = [] }
    for (const p of pieces) {
      if (p.plain && p.entry[0] !== 'class') run.push(p)
      else { endRun(); lives.push(p) }
    }
    endRun()
    const sc = cls || styled ? scope : null
    if (!lives.length && !dyn && !statics.some(([, v]) => v?.code)) push(ind, `<${n.tag}${attrString(n.tag, statics, sc)}>`)
    else {
      const list = [
        ...statics.map(([k, v]) => `[${q1(k)}, ${v === true ? 'true' : v?.code ? `(${v.code})` : q1(v)}]`),
        ...lives.map(({ entry: [k, code] }) => `[${q1(k)}, (${code}), 1]`),
      ]
      if (dyn) { push(ind, '<'); hole(ind, dyn) } else push(ind, `<${n.tag}`)
      hole(ind, `$$host.attrs(${dyn ?? q1(n.tag)}, [${list.join(', ')}]${sc ? `, ${q1(sc)}` : ''})`)
      push(ind, '>')
    }
    if (dyn) {
      line(ind, `if (!$$host.VOID.has(${dyn})) {`)
      emitChildren(n.children, '$$out', ind + 1)
      push(ind + 1, '</'); hole(ind + 1, dyn); push(ind + 1, '>')
      line(ind, '}')
    } else if (hyd && TEXT_ONLY.has(n.tag)) {
      hyd = false
      try { emitChildren(n.children, '$$out', ind) } finally { hyd = true }
      push(ind, `</${n.tag}>`)
      // The one text the element holds is marked from outside. A block in
      // there has no node a client could adopt, so it is left unmarked.
      const texts = n.children.filter((c) => c.kind !== 'snippet' && c.kind !== 'const' && c.kind !== 'comment')
      if (texts.some((c) => c.live) && texts.every((c) => c.kind === 'text' && c.start === texts[0].start)) inner = texts[0]
    } else if (!VOID.has(n.tag)) { emitChildren(n.children, '$$out', ind); push(ind, `</${n.tag}>`) }
    if (pieces.some((p) => !once(p)) || n.handlers.length || n.binds.length || n.attachments.length || n.ref || n.attrs.some((a) => a.value?.kind === 'spread')) {
      const key = liveBinding(ctx, n.start)
      if (hyd) hole(ind, `$$host.mark(${idVar}, ${q1(key)})`)
    }
    // Last, since the element's own marker is found by standing right after it.
    if (inner) hole(ind, `$$host.innerMark(${idVar}, ${q1(liveBinding(ctx, inner.start))})`)
    if (n.ref) line(ind, `${n.ref}(null);`)
    for (const h of n.handlers) dep(h.expr)
    for (const a of n.attachments) dep(a.expr)
  }

  // A portal's children land in another node, which a detached server
  // render never serializes: the DOM path builds them and writes none. The
  // string mode builds them the same way, into a buffer nothing reads, so a
  // throw or a component's side effect agrees on both paths.
  const emitPortalString = (n, ind) => {
    line(ind, '{')
    line(ind + 1, 'const $$out = [];')
    emitChildren(n.children, '$$out', ind + 1)
    line(ind, '}')
  }

  // A block of its own, or two portals declaring the same `{@const}` or
  // `{#snippet}` name declare it twice in one scope.
  const emitPortal = (n, parent, ind) => {
    line(ind, '{')
    emitChildren(n.children, parent, ind + 1)
    line(ind, '}')
  }

  // The DOM path appends to `document.head`, which no serializer reads; the
  // string mode writes into the buffer `$$host.head` keeps on the render's
  // array, and `wrapPage` splices it. `$$out` is shadowed one block deeper
  // than the buffer is taken, since a `const` cannot read its own name.
  const emitHead = (n, ind) => {
    line(ind, '{')
    line(ind + 1, 'const $$head = $$host.head($$out);')
    line(ind + 1, '{')
    line(ind + 2, 'const $$out = $$head;')
    for (const css of n.styles) push(ind + 2, `<style>${css}</style>`)
    emitChildren(n.children, '$$out', ind + 2)
    line(ind + 1, '}')
    line(ind, '}')
  }

  // The DOM path's `boundaryBlock` on a server: an error wins, a loading
  // state shows `pending`, and content otherwise -- and nothing is caught
  // (`FJS-D377`), so a throw from the content fails the render here as
  // there. `reset` has nothing to rebuild and is a no-op. Under the flag it
  // waits for its states as `{#await}` does and brackets the branch it wrote
  // under the boundary's own key, which the client's `hydBoundary` adopts: a
  // client seeded with those consts never shows `pending`, so a `pending`
  // written here stayed on the page beside the client's fresh content.
  const emitBoundary = (n, ind) => {
    if (hyd) hydrationSite(ctx, 'block', n.start)
    const branch = (state, call) => {
      const parts = hyd ? [`$$out.push($$host.blockOpen(${idVar}, ${keyOf36(n)}, '${state}'));`, call, `$$out.push($$host.blockClose(${idVar}, ${keyOf36(n)}));`] : [call]
      return `{${parts.filter(Boolean).map((p) => ' ' + p).join('')} }`
    }
    line(ind, '{')
    for (const c of n.children) if (c.kind === 'snippet') emitSnippet(c, c.varName, ind + 1)
    const content = n.children.filter((c) => c.kind !== 'snippet')
    let bodyInd = ind + 1
    if (n.states.length) {
      line(ind + 1, `const $$states = [${n.states.join(', ')}];`)
      if (hyd) {
        line(ind + 1, '$$host.boundaryWait($$out, $$runtime.captureScope(), $$states, ($$out) => {')
        ind++
      }
      line(ind + 1, 'const $$err = $$states.find((s) => s.error !== null);')
      line(ind + 1, `if ($$err) ${branch('failed', n.failed && `${n.failed}($$out, () => $$err.error, () => {});`)}`)
      line(ind + 1, `else if ($$states.some((s) => s.loading)) ${branch('pending', n.pending && `${n.pending}($$out);`)}`)
      line(ind + 1, 'else {')
      bodyInd = ind + 2
    }
    if (hyd) hole(bodyInd, `$$host.blockOpen(${idVar}, ${keyOf36(n)}, 'content')`)
    emitChildren(content, '$$out', bodyInd)
    if (hyd) hole(bodyInd, `$$host.blockClose(${idVar}, ${keyOf36(n)})`)
    if (n.states.length) line(ind + 1, '}')
    if (n.states.length && hyd) line(--ind + 1, '});')
    line(ind, '}')
  }

  // `{:pending}` is never written: a server render waits (`FJS-D1647`).
  const emitAwait = (n, ind) => {
    hydrationSite(ctx, 'block', n.start)
    dep(n.value)
    line(ind, `$$host.awaitBlock($$out, $$runtime.captureScope(), (${n.value.code}),`)
    for (const [state, b] of [['then', n.then], ['catch', n.catch]]) {
      const unshown = state === 'catch' ? '$$runtime.unshownRejection($$e); ' : ''
      if (!b && hyd) { line(ind + 1, `($$out, $$e) => { ${unshown}$$out.push($$host.blockOpen(${idVar}, ${keyOf36(n)}, '${state}'), $$host.blockClose(${idVar}, ${keyOf36(n)})); },`); continue }
      if (!b) { line(ind + 1, unshown ? `($$out, $$e) => { ${unshown}},` : 'null,'); continue }
      line(ind + 1, `($$out${b.param ? `, ${b.param}` : ''}) => {`)
      if (hyd) hole(ind + 2, `$$host.blockOpen(${idVar}, ${keyOf36(n)}, '${state}')`)
      emitChildren(b.children, '$$out', ind + 2)
      if (hyd) hole(ind + 2, `$$host.blockClose(${idVar}, ${keyOf36(n)})`)
      line(ind + 1, '},')
    }
    if (hyd) line(ind + 1, `${idVar}, ${keyOf36(n)},`)
    line(ind, ');')
  }

  const emitElement = (n, parent, ind, tag = q1(n.tag)) => {
    if (string) return emitElementString(n, ind)
    const el = `$$el${seq.el++}`
    const attrs = n.attrs.filter((a) => typeof a.value !== 'object').map((a) => {
      const key = IDENT.test(a.name) ? a.name : q1(a.name)
      // A bare text attribute is empty text, and would paint the word `true`.
      const bare = TEXT_ATTRS.has(a.name) ? "''" : 'true'
      return `${key}: ${a.value === true ? bare : q1(htmlEntitiesToText(a.value))}`
    })
    const field = isField(t, n)
    if (field && fieldText(n)) attrs.push(`value: ${q1(htmlEntitiesToText(fieldText(n)))}`)
    // The scoped rules match on the component's class, which every element
    // it writes carries beside its own, as on the DOM path.
    const args = [tag]
    if (attrs.length || scope) args.push(attrs.length ? `{ ${attrs.join(', ')} }` : '{}')
    if (scope) args.push(q1(scope))
    line(ind, `const ${el} = $$host.element(${args.join(', ')});`)
    line(ind, `$$host.append(${parent}, ${el});`)
    // A live attribute is a static one that moves: the same owner, written
    // from a render effect guarded the way a text binding is.
    for (const a of n.attrs) {
      if (typeof a.value !== 'object') continue
      dep(a.value.expr)
      if (a.value.kind === 'spread') {
        line(ind, `$$host.spread(${el}, () => (${a.value.expr.code}));`)
        continue
      }
      line(ind, '$$runtime.render((__prev) => {')
      line(ind + 1, `var __a; try { __a = (${a.value.expr.code}); } catch (e) { __a = $$runtime.contain(e, __prev.a); }`)
      // A live `class` adds to the written one, as the DOM path's merge does.
      const own = a.name === 'class' && n.attrs.find((s) => s.name === 'class' && typeof s.value === 'string')?.value
      const written = own ? `[${q1(htmlEntitiesToText(own))}, __prev.a = __a].filter(Boolean).join(' ')` : '__prev.a = __a'
      line(ind + 1, `if (__prev.a !== __a) $$host.set_attribute(${el}, ${q1(a.name)}, ${written});`)
      line(ind, '}, { a: undefined });')
    }
    // A target that paints no CSS gets a `style:` or a `class:` only for a
    // name its runtime reads, as for the `class` attribute (`opaque`).
    for (const st of n.styles) {
      if (!t.paintsStyle(st.prop)) continue
      dep(st.expr)
      line(ind, '$$runtime.render((__prev) => {')
      line(ind + 1, `var __s; try { __s = (${st.expr.code}); } catch (e) { __s = $$runtime.contain(e, __prev.s); }`)
      line(ind + 1, `if (__prev.s !== __s) $$host.set_style(${el}, ${q1(st.prop)}, __prev.s = __s);`)
      line(ind, '}, { s: undefined });')
    }
    for (const c of n.classes) {
      if (!t.paintsClass(c.name)) continue
      dep(c.expr)
      line(ind, '$$runtime.render((__prev) => {')
      line(ind + 1, `var __c; try { __c = !!(${c.expr.code}); } catch (e) { __c = $$runtime.contain(e, __prev.c); }`)
      line(ind + 1, `if (__prev.c !== __c) $$host.toggle_class(${el}, ${q1(c.name)}, __prev.c = __c);`)
      line(ind, '}, { c: undefined });')
    }
    if (preserves(t, n)) { preEdges(n, startsPre, endsPre); inPre++ }
    if (!field && !childless(t, n)) emitChildren(n.children, el, ind)
    if (preserves(t, n)) inPre--
    for (const h of n.handlers) {
      dep(h.expr)
      line(ind, `$$host.on(${el}, '${h.event}', ${h.expr.code}${listenerOptions(h)});`)
    }
    for (const b of n.binds) {
      if (b.name !== 'group') { line(ind, `$$host.bind(${el}, ${q1(b.name)}, ${b.getter}, ${b.setter});`); continue }
      const v = b.value
      if (typeof v === 'object' && v) dep(v.expr)
      const value = typeof v === 'string' ? q1(htmlEntitiesToText(v)) : v && typeof v === 'object' ? `(${v.expr.code})` : `${el}.value`
      line(ind, `$$host.bind(${el}, 'group', ${b.getter}, ${b.setter}, () => ${value});`)
    }
    if (n.ref) line(ind, `${n.ref}(${el});`)
    // The DOM path's owner, handed the renderable: it waits for mount the
    // way `$.onMount` does, so an attachment written for the DOM throws when
    // it runs here rather than at compile.
    for (const a of n.attachments) {
      dep(a.expr)
      line(ind, `$$runtime.attach(${el}, () => (${a.expr.code}));`)
    }
  }

  const emitLiveRun = (pieces, ind) => {
    const body = pieces.flatMap(trimmedParts).map((p) => {
      if (p.kind === 'static') return tq(esc(htmlEntitiesToText(p.value)))
      dep(p.expr)
      return '${$$host.esc(' + p.expr.code + ')}'
    }).join('')
    hole(ind, `$$host.textMark(\`${body}\`, ${idVar}, ${q1(liveBinding(ctx, pieces[0].start))})`)
  }

  const trimmedParts = (n) => n.parts.map((p, i) => {
    if (p.kind !== 'static') return p
    let value = p.value
    if (i === 0 && startsPre.has(n)) value = value.replace(LEADING_NEWLINE, '')
    if (i === n.parts.length - 1 && endsPre.has(n)) value = value.replace(TRAILING_NEWLINE, '')
    return { ...p, value }
  })

  const emitText = (n, parent, ind) => {
    const parts = n.parts.map((p, i) => {
      if (p.kind !== 'static') return p
      let value = p.value
      if (i === 0 && startsPre.has(n)) value = value.replace(LEADING_NEWLINE, '')
      if (i === n.parts.length - 1 && endsPre.has(n)) value = value.replace(TRAILING_NEWLINE, '')
      return { ...p, value }
    })
    if (string) {
      if (parts.some((p) => p.kind === 'binding' && p.expr.live)) liveBinding(ctx, n.start)
      for (const p of parts) {
        if (p.kind !== 'static') { dep(p.expr); hole(ind, `$$host.esc(${p.expr.code})`); continue }
        push(ind, esc(htmlEntitiesToText(p.value)))
      }
      return
    }
    if (n.static) {
      const value = parts.map((p) => p.value).join('')
      // Inside a `<pre>` white space is the content, and is written whole.
      if (!value.trim() && !(inPre && value)) {
        if (spaces.has(n)) line(ind, `$$host.append(${parent}, $$host.text(' '));`)
        return
      }
      line(ind, `$$host.append(${parent}, $$host.text(${q1(htmlEntitiesToText(value))}));`)
      return
    }
    // One template literal for the whole text, each hole guarded on its own —
    // the same shape the DOM path's render group gives a text binding (FJS-D208).
    let tpl = '`' + parts.map((p) => {
      if (p.kind === 'static') return Q(htmlEntitiesToText(p.value))
      dep(p.expr)
      return '${(' + p.expr.code + ") ?? ''}"
    }).join('') + '`'
    if (endsPre.has(n) && parts.at(-1).kind !== 'static') tpl += `.replace(${TRAILING_NEWLINE}, '')`
    liveText(parent, ind, tpl)
  }

  const liveText = (parent, ind, value, node = "$$host.text('')") => {
    const t = `$$t${seq.t++}`
    line(ind, `const ${t} = ${node};`)
    line(ind, `$$host.append(${parent}, ${t});`)
    line(ind, '$$runtime.render((__prev) => {')
    line(ind + 1, `var __a; try { __a = ${value}; } catch (e) { __a = $$runtime.contain(e, __prev.a); }`)
    line(ind + 1, `if (__prev.a !== __a) $$host.set_text(${t}, __prev.a = __a);`)
    line(ind, "}, { a: '' });")
  }

  // The string mode writes the parse `$$host.parsedHTML` makes of the markup; a
  // node target paints the text a browser's `innerText` reads from it,
  // since a terminal has text and no markup. Under the flag the parse is
  // bracketed, so the client's `setInnerHTML` can find the nodes it replaces.
  const emitHtml = (n, parent, ind) => {
    hydrationSite(ctx, 'block', n.start)
    dep(n.value)
    if (string && hyd) {
      hole(ind, `$$host.blockOpen(${idVar}, ${keyOf36(n)})`)
      hole(ind, `$$host.parsedHTML(${n.value.code})`)
      return hole(ind, `$$host.blockClose(${idVar}, ${keyOf36(n)})`)
    }
    if (string) return hole(ind, `$$host.parsedHTML(${n.value.code})`)
    let value = `$$host.markupText((${n.value.code}), ${inPre > 0})`
    if (endsPre.has(n)) value += `.replace(${TRAILING_NEWLINE}, '')`
    liveText(parent, ind, value, '$$host.markup()')
  }

  const marker = (parent, ind) => {
    const m = `$$m${seq.m++}`
    line(ind, `const ${m} = $$host.marker();`)
    line(ind, `$$host.append(${parent}, ${m});`)
    return m
  }

  const emitIf = (n, parent, ind) => {
    hydrationSite(ctx, 'block', n.start)
    n.branches.forEach((b) => dep(b.test))
    if (hyd) {
      const opened = (i) => hole(ind + 1, `$$host.blockOpen(${idVar}, ${keyOf36(n)}, ${i})`)
      n.branches.forEach((b, i) => {
        line(ind, `${i ? '} else if' : 'if'} (${b.test.code}) {`)
        opened(i)
        emitChildren(b.children, '$$out', ind + 1)
      })
      line(ind, '} else {')
      opened(n.else ? n.branches.length : -1)
      if (n.else) emitChildren(n.else, '$$out', ind + 1)
      line(ind, '}')
      hole(ind, `$$host.blockClose(${idVar}, ${keyOf36(n)})`)
      return
    }
    if (string) {
      n.branches.forEach((b, i) => {
        line(ind, `${i ? '} else if' : 'if'} (${b.test.code}) {`)
        emitChildren(b.children, '$$out', ind + 1)
      })
      if (n.else) { line(ind, '} else {'); emitChildren(n.else, '$$out', ind + 1) }
      line(ind, '}')
      return
    }
    const m = marker(parent, ind)
    let select
    if (n.branches.length === 1) {
      select = `() => (${n.branches[0].test.code}) ? 0 : ${n.else ? 1 : 'null'}`
    } else {
      const tests = n.branches.map((b, i) => `if (${b.test.code}) return ${i};`)
      if (n.else) tests.push(`return ${n.branches.length};`)
      select = `() => { ${tests.join(' ')} }`
    }
    line(ind, `$$host.ifBlock(${m}, ${select}, [`)
    const blocks = n.branches.map((b) => b.children)
    if (n.else) blocks.push(n.else)
    blocks.forEach((children, i) => {
      line(ind + 1, '() => {')
      emitFragment(children, ind + 2)
      line(ind + 1, i < blocks.length - 1 ? '},' : '}')
    })
    line(ind, ']);')
  }

  const emitKey = (n, parent, ind) => {
    hydrationSite(ctx, 'block', n.start)
    dep(n.key)
    if (string) {
      if (hyd) hole(ind, `$$host.blockOpen(${idVar}, ${keyOf36(n)})`)
      line(ind, '{')
      emitChildren(n.children, '$$out', ind + 1)
      line(ind, '}')
      if (hyd) hole(ind, `$$host.blockClose(${idVar}, ${keyOf36(n)})`)
      return
    }
    const m = marker(parent, ind)
    line(ind, `$$host.keyBlock(${m}, () => (${n.key.code}), () => {`)
    emitFragment(n.children, ind + 1)
    line(ind, '});')
  }

  const emitEach = (n, parent, ind) => {
    hydrationSite(ctx, 'block', n.start)
    const m = string ? null : marker(parent, ind)
    dep(n.items)
    const itemParam = n.item.name ?? '$$item'
    const params = [itemParam, n.index].filter(Boolean).join(', ')
    let keyFn = 'null'
    if (n.key) {
      dep(n.key)
      keyFn = n.item.pattern
        ? `(${params}) => { const ${n.item.keyPattern ?? n.item.pattern} = ${itemParam}; return (${n.key.code}); }`
        : `(${params}) => (${n.key.code})`
    }
    for (const [outer, name] of n.lifts) line(ind, `const ${name} = $$runtime.createKeyedEquals(() => ${outer});`)
    // The item and index are getters here too, since the expressions under
    // them were compiled to call them.
    if (string) {
      const arr = `$$arr${seq.arr}`, i = `$$i${seq.arr++}`
      if (hyd) hole(ind, `$$host.blockOpen(${idVar}, ${keyOf36(n)})`)
      const row = `$$id${++seq.id}`
      line(ind, `{ const ${arr} = $$runtime.eachItems(${n.items.code});`)
      if (hyd) line(ind + 1, `const ${row}s = $$host.rowIds(${idVar});`)
      line(ind + 1, `${n.else ? `if (${arr}.length) ` : ''}for (let ${i} = 0; ${i} < ${arr}.length; ${i}++) {`)
      line(ind + 2, `const ${itemParam} = () => ${arr}[${i}]${n.index ? `, ${n.index} = () => ${i}` : ''};`)
      if (n.item.pattern) {
        line(ind + 2, `const ${n.item.fn} = () => { const ${n.item.pattern} = ${itemParam}(); return { ${n.item.names.join(', ')} }; };`)
      }
      // The row's key as the DOM path's keyFn reads it, so a row keeps its id
      // when the list reorders.
      if (hyd) {
        line(ind + 2, `const ${row} = ${row}s(${n.key ? `(${keyFn})(${arr}[${i}], ${i})` : i}, ${i});`)
        hole(ind + 2, `$$host.row(${row})`)
      }
      withId(hyd ? row : idVar, () => emitChildren(n.children, '$$out', ind + 2))
      if (n.else) {
        line(ind + 1, '} else {')
        emitChildren(n.else, '$$out', ind + 2)
      }
      line(ind + 1, '}')
      line(ind, '}')
      if (hyd) hole(ind, `$$host.blockClose(${idVar}, ${keyOf36(n)})`)
      return
    }
    line(ind, `$$host.eachBlock(${m}, () => (${n.items.code}), ${keyFn}, (${params}) => {`)
    if (n.item.pattern) {
      line(ind + 1, `const ${n.item.fn} = () => { const ${n.item.pattern} = ${itemParam}(); return { ${n.item.names.join(', ')} }; };`)
    }
    emitFragment(n.children, ind + 1)
    if (n.else) {
      line(ind, '}, () => {')
      emitFragment(n.else, ind + 1)
      line(ind, '});')
    } else line(ind, '}, null);')
  }

  // The anchor is a marker, and the child's own `append(__anchor, …)` lands
  // its nodes before it — the DOM path's anchor comment, as a cell. The
  // registry is keyed by that marker, so each call gets one of its own. The
  // string mode hands the child `$$out` and the props once: a server render
  // runs the graph once, so nothing is registered and nothing is pushed
  // after the call, and `bind:` is its initial value flowing down. An island
  // under `islands` goes through `$$host.island`, which writes the marker
  // the loader reads around the child's pushes; the DOM path's `island()`
  // takes the same meta.
  const emitComponent = (n, parent, ind) => {
    hydrationSite(ctx, 'site', n.start)
    const m = string ? '$$out' : marker(parent, ind)
    const keyOf = (name) => (IDENT.test(name) ? name : q1(name))
    const values = n.props.map((p) => {
      if (p.value === true) return 'true'
      if (typeof p.value === 'string') return q1(p.value)
      dep(p.value.expr)
      return p.value.expr.code
    })
    const live = !string && (n.spreads.length || n.props.some((p) => typeof p.value === 'object'))
    // Each prop on its own memo, as on the DOM path: inline in the push,
    // `{fmt('k')}` re-ran on a sibling's trigger and a callback prop reached
    // the child as a new function on every push.
    if (live) n.props.forEach((p, i) => {
      if (typeof p.value !== 'object' || CHEAP_PROP.test(values[i])) return
      const memo = `$$prop${seq.prop++}`
      if (!p.value.expr.live) {
        line(ind, `const ${memo} = ${values[i]};`)
        values[i] = memo
        return
      }
      line(ind, `const ${memo} = $$runtime.trackDerived(() => (${values[i]}));`)
      values[i] = `$$runtime.get(${memo})`
    })
    const props = n.props.map((p, i) => ({ text: `${keyOf(p.name)}: ${values[i]}`, after: p.after }))
    for (const e of n.spreads) dep(e)
    // A snippet passed to a component is declared in the calling scope, which
    // it closes over, under a name of its own: two calls may each take a `row`.
    // A prop written under the same name is the override and the content its
    // fallback, as on the DOM path.
    for (const s of n.snippets) {
      const name = `$$snip${seq.s++}_${s.name}`
      emitSnippet(s, name, ind, true)
      const written = n.props.findIndex((p) => p.name === s.name)
      if (written === -1) props.push({ text: `${keyOf(s.name)}: ${name}` })
      else props[written] = { ...props[written], text: `${keyOf(s.name)}: ${contentFallback(values[written], name)}` }
    }
    const obj = componentPropsObject(props, n.spreads.map((e) => `(${e.code})`))
    const called = (code) => (hyd ? `$$host.call($$out, ${idVar}, ${keyOf36(n)}, () => ${code});` : `${code};`)
    // Under the flag a `client:*` site is bounded like a `{@render}` site, so
    // a mismatch when its trigger attaches it re-renders that range alone
    // (`FJS-D2260`): the page's hydrate has returned by then.
    const bounded = hyd && n.island && !ir.islands
    if (bounded) hole(ind, `$$host.blockOpen(${idVar}, ${keyOf36(n)})`)
    if (string && n.island && ir.islands) {
      const meta = { component: n.name, directive: n.island.directive }
      if (n.island.media) meta.media = n.island.media
      line(ind, called(`$$host.island(${m}, ${n.call}, ${obj}, ${JSON.stringify(meta)})`))
    } else line(ind, called(`${n.call}(${m}, ${obj})`))
    if (bounded) hole(ind, `$$host.blockClose(${idVar}, ${keyOf36(n)})`)
    if (string) {
      if (n.ref) line(ind, `${n.ref}(null);`)
      return
    }
    // The child's registry is found by its anchor, so every call below needs
    // it registered first; the order is the DOM path's.
    if (live || n.binds.length || n.ref) line(ind, `$$runtime.registerComponentAnchor(${m});`)
    for (const b of n.binds) line(ind, `$$runtime.bindProp(${m}, ${q1(b.name)}, (v) => ${b.setter}(v));`)
    if (n.ref) line(ind, `${n.ref}($$runtime.componentApi(${m}));`)
    // The whole object, as the DOM path pushes it: an undeclared key is the
    // child's `$attributes`, rebuilt from each push.
    if (live) line(ind, `$$runtime.createEffect(() => { $$runtime.pushProps(${m}, ${obj}); });`)
  }

  // Wired where it is written, so it lives as long as the block around it.
  const emitGlobal = (n, ind) => {
    // A page is written at the top, which is what the DOM path reads there.
    for (const d of n.directives) if (d.scroll) line(ind, `${d.scroll}(0);`)
    for (const h of n.handlers) {
      dep(h.expr)
      if (!string) line(ind, `$$host.onWindow('${h.event}', ${h.expr.code}${listenerOptions(h)});`)
    }
  }

  const emitNode = (n, parent, ind) => {
    switch (n.kind) {
      case 'element':   return emitElement(n, parent, ind)
      case 'text':      return emitText(n, parent, ind)
      case 'comment':   return string && ctx.config.preserveComments ? push(ind, n.value) : undefined
      case 'if':        return emitIf(n, parent, ind)
      case 'each':      return emitEach(n, parent, ind)
      case 'key':       return emitKey(n, parent, ind)
      case 'component': return emitComponent(n, parent, ind)
      case 'render':    return emitRender(n, parent, ind)
      case 'html':      return emitHtml(n, parent, ind)
      case 'dynamic-element': return emitDynamicElement(n, parent, ind)
      case 'const':     dep(n.value); for (const l of n.lines) line(ind, l); return
      case 'global':    return emitGlobal(n, ind)
      // `to` names a DOM node and is never read: a terminal has one surface,
      // so the children paint where the portal is written, beside the
      // element it was opened from in every kit use.
      case 'portal':    return string ? emitPortalString(n, ind) : emitPortal(n, parent, ind)
      case 'boundary':  return string ? emitBoundary(n, ind) : unwritten(n)
      case 'head':      return string ? emitHead(n, ind) : unwritten(n)
      case 'await':     return string ? emitAwait(n, ind) : unwritten(n)
      default:          throw new Error(`${t.name} emitter reached a ${n.kind} node that hostOffenses passed`)
    }
  }

  if (hyd) {
    line(0, "const $$id0 = $$host.hid(__anchor, '0');")
    line(0, 'const $$out = __anchor;')
    hole(0, `$$host.instance($$id0, ${q1(ctx.css?.id ?? '')})`)
    emitChildren(ir.children, '$$out', 0)
    flush()
  } else if (string) {
    line(0, 'const $$out = __anchor;')
    emitChildren(ir.children, '$$out', 0)
    flush()
  } else {
    line(0, 'const $$parentElement = $$host.fragment();')
    emitChildren(ir.children, '$$parentElement', 0)
    line(0, '$$host.append(__anchor, $$parentElement);')
  }

  // The scoped rules are handed back rather than emitted, whatever `css`
  // says: an engine that paints them reads its stylesheet from the bundle,
  // which a build assembles (`scripts/host-tree.js`), and has no call that
  // adds one at runtime.
  if (ctx.css?.active?.()) {
    const style = ctx.css.getContent()
    if (style) ctx.css.result = style
  }

  const runtime = xNode.block({ scope: true })
  ctx.module.body.push(runtime)
  runtime.push(xNode('host', { lines }, (w, n) => {
    for (const [ind, text] of n.lines) {
      w.indent = ind
      w.writeLine(text)
    }
    w.indent = 0
  }))
}
