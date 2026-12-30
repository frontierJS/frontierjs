/**
 * @frontierjs/mesa-compiler  v0.1.0
 *
 * Sections
 *   1.  Utils            — assert, Q, isSimpleName, toCamelCase,
 *                          rewriteExpr, rewriteTextResult, rewriteAssignments
 *   2.  xNode IR         — code-generation node graph
 *   3.  Parser           — HTML/template parser
 *   4.  Analyzer         — let/const/var/export classifier + $: label dispatch
 *   5.  CSS              — scoped style processing
 *   6.  Builder          — DOM tree → xNode IR
 *   7.  Parts            — #if, #each, #await, slot, component, prop binding
 *   8.  Emitter          — analysis results → signal/memo/effect xNode emissions
 *   9.  Compiler         — top-level compile() pipeline
 *   10. Plugin hooks     — vite/rollup integration helpers
 */

import * as acorn from 'acorn'
import { lower } from './ir.js'
import { EAGER_CALLBACK_METHODS, functionNames, scopeNames, triggersOf, helperReads, helperAssigns, constantRead, ruleScope, parseExpression, pathSites, watchedImportPaths, declaredIn, staticPath, patternNames } from './triggers.js'
import { htmlEntitiesToText } from './entities.js'
import { buildHost, hostRefusal } from './host/emit.js'
import { TARGETS } from './host/targets.js'
import { WINDOW_BINDS } from './window-binds.js'
import { unwrapGlobal } from './native/css.js'

/**
 * Names a component function may not take. Reserved words are a parse error;
 * the module-scope collision check lives beside the emit site.
 * `let`/`static`/`yield` are only reserved in strict mode — a module always is.
 */
const RESERVED_WORDS = new Set([
  'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default',
  'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for',
  'function', 'if', 'implements', 'import', 'in', 'instanceof', 'interface',
  'let', 'new', 'null', 'package', 'private', 'protected', 'public', 'return',
  'static', 'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof', 'var',
  'void', 'while', 'with', 'yield', 'await',
])

/**
 * Names the compiler injects as `const` into the component factory scope.
 *
 * An instance script declaring one of these emitted a SECOND declaration in the
 * same scope — a duplicate binding, which is a SyntaxError — while the compile
 * reported no error at all, so the failure surfaced as a parse error in
 * generated code pointing at a line nobody wrote. Measured at 27 combinations
 * across `const`, `var` and `function`.
 *
 * Every form is refused, `let` included, which survived only because a reactive
 * `let` is renamed to `$$sig_<name>` before emit. `$$inspect` is refused even
 * though `config.debug: false` drops its injection, because one source
 * compiling under one config and breaking under the other is the worse failure.
 *
 * WHAT IS NOT IN HERE and cannot be: the `$$` prefix is refused wholesale, by
 * `RESERVED_PREFIX` below. This set was written as the closed answer and was
 * not one — three of the colliding families are derived from the author's own
 * identifiers (`$$sig_<name>`, `$$set_<name>`, `$$snippet_<name>`) and two from
 * a counter (`$$tpl<n>`, `$$el<n>`), so no list of literals can hold them.
 * What stays here is the names that carry ONE `$`, plus the calling
 * convention's `__` parameters — the two shapes a prefix rule does not reach.
 */
const BUILTIN_LOCALS = new Set([
  '$context', '$mounted', '$inspect',
  // The sugar spellings are injected into the same scope and collide the same
  // way, so declaring one is refused rather than silently shadowing it.
  '$props', '$attributes', '$slots', '$async',
  // The calling convention (`FJS-482`). `__anchor` and `__props` are the
  // component function's own parameters and `__prev` is the render callback's,
  // so a top-level declaration of one lands in the same scope and wins. Two of
  // them break and neither says so: `function __anchor(){}` throws at mount
  // with `anchor.before is not a function`, and `const __prev = 9` renders
  // `[object Object]` because the callback's parameter shadows it.
  '__anchor', '__props', '__prev',
])

/**
 * The prefix every identifier the compiler generates carries.
 *
 * `BUILTIN_LOCALS` above is a list and a list cannot close this: `$$sig_<name>`,
 * `$$set_<name>` and `$$snippet_<name>` are built from the author's own
 * identifiers, and `$$tpl<n>` and `$$el<n>` from a counter. All five collide,
 * in two different ways and neither is reported — a name the emitter also
 * declares is a duplicate binding, so the output does not parse; a name it only
 * imports or declares at module scope is shadowed, so the output parses and the
 * component throws at mount inside generated code. `const $$runtime = 1` is the
 * second shape and gives `Cannot access '$$runtime' before initialization`
 * pointing at the line that calls `push_component`.
 *
 * So the prefix is reserved rather than the names. Measured at 0 uses across
 * 372 `.mesa` files, which is what makes reserving it free rather than a
 * trade.
 */
const RESERVED_PREFIX = '$$'

/**
 * The tag `<mesa:element this={…}>` is compiled under before the runtime swaps
 * it for the real one. A hyphenated custom-element name so the HTML parser gives
 * it no special treatment — a made-up plain name like `dyn` is parsed as an
 * unknown element too, but only a custom-element name is guaranteed to stay
 * where it was written rather than being foster-parented or auto-closed.
 */
const MESA_DYNAMIC_TAG = 'mesa-dynamic-element'

/**
 * The attribute a dev build stamps on every template element, holding where the
 * element was written: `path/to/File.mesa:12:3`, relative to the compiler's
 * `locRoot`. It is an ATTRIBUTE rather than a runtime map because a template is
 * cloned rather than built element by element — an element with no binding has
 * no reference at runtime for a map to be keyed by, and those are most of them.
 */
export const LOC_ATTR = 'data-fjs-loc'

/**
 * The file a stamp names, relative to the app's root so the DOM carries
 * `src/pages/Home.mesa:12:3` rather than an absolute path; the client puts the
 * root back on before it asks the dev server to open anything.
 */
export function locFileOf(config) {
  const file = config.filename ?? config.path ?? ''
  const root = (config.locRoot ?? '').replace(/[\\/]+$/, '')
  if (root && file.startsWith(root) && /^[\\/]|^$/.test(file.slice(root.length))) {
    return file.slice(root.length).replace(/^[\\/]+/, '')
  }
  return file
}

/**
 * The property a dev build sets on a component's anchor comment, holding where
 * the component was PLACED, in `LOC_ATTR`'s format. A package component's own
 * markup carries only the package's file, so this is the inspector's way back
 * to the app line that put it on the page (`FJS-3332`).
 */
export const PLACED_PROP = '__fjsPlaced'

/**
 * The `{ box, key }` expressions an element's whole text reads when that text
 * is one field off an object (`{item.name}`, `{hours[day]}`), else null. Text
 * beside the value, a call or a bare name is not one field.
 */
export function fieldRead(n, ctx) {
  const kids = (n.body ?? []).filter((c) => !(c.type === 'text' && !c.value.trim()))
  if (kids.length !== 1 || kids[0].type !== 'text') return null
  const raw = kids[0].value.trim()
  if (raw[0] !== '{' || raw[raw.length - 1] !== '}') return null
  let exp, ast
  try {
    exp = parseText(raw).binding
    if (!exp) return null
    ast = acorn.parseExpressionAt(exp, 0, { ecmaVersion: 'latest' })
  } catch {
    return null
  }
  if (ast.end !== exp.length) return null
  if (ast.type === 'ChainExpression') ast = ast.expression
  if (ast.type !== 'MemberExpression' || ast.object.type === 'Super' || ast.property.type === 'PrivateIdentifier') return null
  const box = exp.slice(ast.object.start, ast.object.end)
  const key = ast.computed ? exp.slice(ast.property.start, ast.property.end) : JSON.stringify(ast.property.name)
  const rw = (e) => (ctx.accessors ? rewriteExpr(e, ctx.accessors) : e)
  return { box: rw(box), key: rw(key) }
}

/**
 * A static attribute value on its way into the template string, which is parsed
 * back by `innerHTML`. The emitter wraps every value in double quotes, so a `"`
 * inside one — which only a single-quoted or unquoted source attribute can carry —
 * closes the attribute early and the rest of the value is re-parsed as further
 * attributes: `title='a" onmouseover="alert(1)'` ships a live handler.
 *
 * Only `"` is escaped. The value here is the attribute's SOURCE text, entities
 * and all, so escaping `&` would turn an author's `&quot;` into `&amp;quot;`.
 */
const attrValue = (v) => String(v).replace(/"/g, '&quot;')

// acorn ends its message with a place counted from the text it was handed, which
// is a script body or a template generated from Markdown, never the file. Beside
// the real place it reads as a second one.
const withoutParserPlace = (message) => message.replace(/ \(\d+:\d+\)$/, '')

/**
 * Offset → 1-based line/column, over a line-start index built once per compile.
 * A per-element scan is O(source) each and there is one call per element.
 */
export function makeLocator(source) {
  const starts = [0]
  for (let i = 0; i < source.length; i++) if (source.charCodeAt(i) === 10) starts.push(i + 1)
  return (index) => {
    let lo = 0, hi = starts.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (starts[mid] <= index) lo = mid
      else hi = mid - 1
    }
    return { line: lo + 1, column: index - starts[lo] + 1 }
  }
}

// ─── 1. UTILS ─────────────────────────────────────────────────────────────────

// Events that do not bubble and therefore cannot be delegated to a root listener.
// All other events (click, input, change, keydown, mousedown, etc.) are delegated.
//
// A miss here is silent in the worst way: the handler is registered on a root
// the event never reaches, so the element renders, the browser does its half,
// and the component's half never runs. `<dialog onclose>` is the case that was
// missing — Escape closed the dialog natively and `bind:open` was never written
// back, so the caller's state said "open" forever and the drawer could not be
// reopened. Every name below is measured, not assumed
// (`ui/test/browser/specs/events.spec.mjs`).
const NON_DELEGATED_EVENTS = new Set([
  'focus', 'blur', 'scroll', 'resize',
  'abort', 'error', 'load', 'unload', 'beforeunload',
  'mouseenter', 'mouseleave', 'pointerenter', 'pointerleave',
  // Platform-dismissal and disclosure: <dialog>, [popover], <details>.
  'close', 'cancel', 'toggle', 'beforetoggle',
  // Constraint validation reports per field, so a form-level listener is
  // delegation by another name and would never fire.
  'invalid',
  // Media elements and <track>.
  'play', 'playing', 'pause', 'ended', 'timeupdate', 'durationchange', 'ratechange', 'volumechange',
  'loadstart', 'progress', 'suspend', 'emptied', 'stalled', 'waiting', 'seeking', 'seeked',
  'loadedmetadata', 'loadeddata', 'canplay', 'canplaythrough', 'encrypted', 'waitingforkey', 'cuechange',
  // An element's own scrollend, an invoker's command, a canvas losing its context.
  'scrollend', 'command', 'contextlost', 'contextrestored', 'webglcontextlost', 'webglcontextrestored',
])

// A custom event (`onmy-event=`, `onfjs:pick=`) does not bubble unless its sender
// asked for it, and its name is not a property name either.
const delegates = (event) => /^[a-z\d]+$/i.test(event) && !NON_DELEGATED_EVENTS.has(event)

export function assert(condition, msg) {
  if (condition) return
  throw new Error(msg || 'AssertionError')
}

/**
 * A parse failure carrying the SOURCE OFFSET it happened at. The offset is the
 * half the parser has and the half a message cannot be given later: `compile()`
 * turns it into `File.mesa:line:column` on the way out, because the parser
 * knows neither the filename nor whether one exists.
 *
 * A diagnostic naming no line is one the author cannot act on, and until this
 * existed every parse error in this file named none.
 */
export function parseError(msg, pos) {
  const e = new Error(msg)
  if (pos != null) e.pos = pos
  return e
}

/**
 * A throw out of one template node's build, placed. `parseText` positions are
 * relative to the text it was handed, so a text node adds its own start; any
 * other node (an attribute's expression) is named by the element it sits on.
 */
export function locateThrown(ctx, e, n) {
  if (!(e instanceof Error) || e._located || n.start == null) return e
  const index = n.type === 'text' && e.pos != null ? n.start + e.pos : n.start
  const at = ctx.posOf(index)
  if (at) {
    e.message = `${e.message} — ${at}`
    e._located = true
  }
  return e
}

/**
 * The refusals one template node's build pushed onto `analysis.errors` with no
 * place in them, placed at that node. A node nested inside this one placed its
 * own first, so what is left is this node's.
 */
export function locateReported(ctx, from, n) {
  if (n.start == null) return
  const errors = ctx.analysis.errors
  for (let i = from; i < errors.length; i++) {
    if (typeof errors[i] !== 'string' || /:\d+:\d+$/.test(errors[i])) continue
    const at = ctx.posOf(n.start)
    if (at) errors[i] = `${errors[i]} — ${at}`
  }
}

/** ` — File:line:column` for a parse node, or nothing when it carries no offset. */
function placeOf(ctx, node) {
  const at = node?.start != null ? ctx.posOf(node.start) : null
  return at ? ` — ${at}` : ''
}

/** The same, thrown rather than returned, for use as an `assert` with a place. */
function assertAt(condition, msg, pos) {
  if (condition) return
  throw parseError(msg, pos)
}

/**
 * How a parse node is spelled back to the author. An error that names the
 * construct the author WROTE sends them to the right line; one that names the
 * close tag it wanted sends them to the wrong one, and `</undefined>` — which
 * is what an unclosed `{#if}` used to report — sends them nowhere.
 */
/**
 * The elements HTML lets an author leave unclosed. Mesa does not, and the list
 * is here so the refusal can say so where it applies rather than everywhere:
 * `<ul><li>a<li>b</ul>` is valid HTML and the error for it should say which
 * rule it broke, not just that something is still open.
 */
const OPTIONAL_END_TAG = new Set([
  'li', 'dt', 'dd', 'p', 'rt', 'rp', 'optgroup', 'option',
  'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'caption', 'colgroup',
  'html', 'head', 'body',
])

function describeNode(node) {
  if (!node) return 'the component'
  switch (node.type) {
    case 'root':          return 'the component'
    // `<mesa:window>` is a name and an argument, and naming the half before
    // the colon reports `<mesa>` — an element that does not exist and that the
    // author cannot find by searching for it.
    case 'node':          return `<${node.name}${node.elArg ? ':' + node.elArg : ''}>`
    case 'if':            return `{${node.parts?.[0]?.value ?? '#if'}}`
    case 'each':
    case 'virtual-each':
    case 'key':
    case 'await':
    case 'fragment':
    case 'block':         return `{${node.value}}`
    case 'snippet':       return `{#snippet ${node.name}(…)}`
    default:              return node.name ? `<${node.name}>` : `{${node.value ?? node.type}}`
  }
}

export function Q(s, inlineTemplate) {
  const quoted = s.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${')
  return inlineTemplate ? quoted.replace(/\n/g, '\\n') : quoted
}

export function last(a) {
  return a[a.length - 1]
}

export function isSimpleName(name) {
  if (!name) return false
  if (!name.match(/^([a-zA-Z$_][\w\d$_.]*)$/)) return false
  if (name[name.length - 1] === '.') return false
  return true
}

export function toCamelCase(name) {
  assert(last(name) !== '-', 'Wrong name: ' + name)
  return name.replace(/(.)-([\w])/g, (_, pre, ch) => pre + ch.toUpperCase())
}

/**
 * Parse modifier chain from an attribute name.
 * `onclick|preventDefault|debounce(300)` →
 *   { directive: 'onclick', modifiers: [{ name: 'preventDefault' }, { name: 'debounce', arg: '300' }] }
 *
 * Modifier args can be reactive expressions: `debounce({delay})` → arg: '{delay}'.
 * The `|` split respects nested parentheses so `debounce(fn(x))` parses correctly.
 */
export function parseModifiers(fullName) {
  // Split on | outside of parens
  const parts = []
  let cur = '', depth = 0
  for (const ch of fullName) {
    if (ch === '(') depth++
    if (ch === ')') depth--
    if (ch === '|' && depth === 0) { parts.push(cur); cur = '' }
    else cur += ch
  }
  parts.push(cur)

  const directive = parts[0]
  const modifiers = parts.slice(1).map((m) => {
    const pi = m.indexOf('(')
    if (pi === -1) return { name: m }
    return { name: m.slice(0, pi), arg: m.slice(pi + 1, -1).trim() }
  })
  return { directive, modifiers }
}

/**
 * The one reading of an event attribute: the DOM's own name, with modifiers
 * piped onto it — `onclick={fn}`, `onsubmit|preventDefault={save}` (`FJS-D1078`).
 * Null for any other attribute. Every target and every reader of the parse
 * tree asks here, so a second spelling cannot compile on one path and not another.
 */
export function eventAttribute(name) {
  if (name.startsWith('on:') || (name[0] === '@' && name !== '@attach')) {
    const written = name.slice(name[0] === '@' ? 1 : 3)
    throw new Error(
      `'${name}' is not an event spelling Mesa compiles. Write 'on${written}={handler}' — ` +
      `the DOM's own name, with any modifier piped on (FJS-D1078).`
    )
  }
  if (!/^on[a-z]/.test(name)) return null
  const { directive, modifiers } = parseModifiers(name)
  return { event: directive.slice(2), modifiers }
}

/** The modifiers that are `addEventListener` options rather than a wrap of the
 *  handler. A component has no listener of its own, so these are refused on
 *  one while the rest compile into the value it is handed. */
export const LISTENER_OPTIONS = new Set(['once', 'passive', 'capture'])

// Expressions whose value can be a different function after a state change.
const PICKS_HANDLER = new Set([
  'Identifier', 'MemberExpression', 'ChainExpression',
  'ConditionalExpression', 'LogicalExpression', 'CallExpression',
])

/**
 * `code` is `rawHand` with its state reads rewritten. A listener is attached
 * once, so a handler picked by state is looked up when the event fires; a
 * function literal or a name that reads no state is attached as it is.
 */
export function liveEventHandler(rawHand, code) {
  if (code === rawHand) return code
  const { type } = acorn.parseExpressionAt(rawHand, 0, { ecmaVersion: 'latest' })
  return PICKS_HANDLER.has(type) ? `$$runtime.liveHandler(() => (${code}))` : code
}

/**
 * Turn an event's modifier chain into what the emitted listener needs: the
 * handler wrapped in its guards and timers, and the addEventListener options.
 * The one owner for an element and for <mesa:window|document|body> — a second
 * copy dropped capture, once, passive, debounce and throttle in silence on the
 * global targets.
 *
 * `ctx` is the compile context: the reactive arg of debounce/throttle is
 * rewritten against its accessors and registered as a dependency.
 */
export function applyEventModifiers(ctx, modifiers, event, handler, { component = false } = {}) {
  const listenerOpts = {}   // once, passive, capture → addEventListener options
  const wrapMods = []       // debounce, throttle → wrap handler at runtime
  const guardMods = []      // preventDefault, stopPropagation, self, trusted → inline guards

  for (const mod of modifiers) {
    switch (mod.name) {
      case 'once':    listenerOpts.once    = true; break
      case 'passive': listenerOpts.passive = true; break
      case 'capture': listenerOpts.capture = true; break
      case 'preventDefault':
      case 'stopPropagation':
      case 'self':
      case 'trusted':
        guardMods.push(mod.name); break
      case 'debounce':
      case 'throttle':
        wrapMods.push(mod); break
      default:
        ctx.analysis.errors.push(
          `Unknown event modifier '${mod.name}' on '${event}'. ` +
          `Valid: once, passive, capture, preventDefault, stopPropagation, self, trusted, debounce, throttle`
        )
    }
  }

  // Behind a guard the timer is built once, so it reads the handler at each call.
  // A component's callback may be called with more than one argument.
  const args = component ? '$$e, ...$$a' : '$$e'
  if (guardMods.length && wrapMods.length) handler = `(${args}) => (${handler})(${args})`

  // The native option spends the listener on an event the filter then drops.
  const filtered = guardMods.includes('self') || guardMods.includes('trusted')
  const guardedOnce = listenerOpts.once && filtered
  if (guardedOnce) delete listenerOpts.once

  for (const mod of wrapMods) {
    let msArg
    if (!mod.arg) {
      ctx.analysis.errors.push(`'${mod.name}' modifier requires a duration: |${mod.name}(300)`)
      continue
    }
    // Reactive arg: {expr} → pass as getter () => expr
    if (mod.arg.startsWith('{') && mod.arg.endsWith('}')) {
      const inner = mod.arg.slice(1, -1).trim()
      const rewritten = ctx.accessors ? rewriteExpr(inner, ctx.accessors) : inner
      ctx.detectDependency(inner)
      msArg = `() => (${rewritten})`
    } else if (/^\d[\d_]*(\.\d+)?$/.test(mod.arg)) {
      msArg = mod.arg
    } else if (isExpression(mod.arg)) {
      // A bare name is read as `{name}`: emitted as it is, a `let` is its signal.
      msArg = `() => (${ctx.accessors ? rewriteExpr(mod.arg, ctx.accessors) : mod.arg})`
      ctx.detectDependency(mod.arg)
    } else {
      ctx.analysis.errors.push(
        `'|${mod.name}(${mod.arg})' on '${event}' is not a duration. Write milliseconds as a ` +
        `number, |${mod.name}(300), or an expression, |${mod.name}({delay}).`
      )
      continue
    }
    handler = `$$runtime.${mod.name}(${handler}, ${msArg})`
  }

  // The guards wrap the timers, never the reverse: preventDefault after a
  // debounce runs once the form has submitted, and currentTarget is null by
  // then, so self would drop every event and a filtered one would restart
  // the wait.
  if (guardMods.length) {
    const guards = guardMods.map((g) => {
      if (g === 'preventDefault')  return '$$e.preventDefault();'
      if (g === 'stopPropagation') return '$$e.stopPropagation();'
      if (g === 'self')    return 'if ($$e.target !== $$e.currentTarget) return;'
      if (g === 'trusted') return 'if (!$$e.isTrusted) return;'
      return ''
    }).join(' ')
    // A timer keeps its state between events, so it is made once, outside the
    // listener: one made per event has no earlier call to cancel or count from.
    const spent = guardedOnce ? 'if ($$done) return; ' : ''
    const mark = guardedOnce ? ' $$done = true;' : ''
    handler = wrapMods.length
      ? `(($$h, $$done) => (${args}) => { ${spent}${guards}${mark} $$h(${args}); })(${handler})`
      : `(${args}) => { ${spent}${guards}${mark} (${handler})(${args}); }`
    if (guardedOnce && !wrapMods.length) handler = `(($$done) => ${handler})()`
  }

  const hasListenerOpts = Object.keys(listenerOpts).length > 0
  const optsStr = hasListenerOpts
    ? `, { ${Object.entries(listenerOpts).map(([k, v]) => `${k}: ${v}`).join(', ')} }`
    : ''
  return { handler, optsStr, hasListenerOpts, hasWrappers: wrapMods.length > 0 }
}

export function unwrapExp(e) {
  assert(e, 'Empty expression')
  const rx = e.match(/^\{(.*)\}$/s)
  assert(rx, 'Wrong expression: ' + e)
  return rx[1]
}

export function trimEmptyNodes(nodes) {
  nodes = nodes.slice()
  while (nodes.length && nodes[0].type === 'text' && !nodes[0].value.trim()) nodes.shift()
  while (nodes.length && last(nodes).type === 'text' && !last(nodes).value.trim()) nodes.pop()
  return nodes
}

export const isNumber = (v) =>
  typeof v === 'number' || (v && typeof v === 'string' && !Number.isNaN(Number(v)))
export const isObject = (d) => d !== null && typeof d === 'object'

/**
 * Content-addressed component id — the CSS scope hash.
 *
 * Deterministic by construction: the same style content always produces the
 * same id, in this process or any other. That matters in three ways, and the
 * clock-plus-counter id this replaced failed all three.
 *
 * 1. **Reproducible builds.** The same source compiled twice produced different
 *    scope classes, so build output could never be diffed or content-hashed.
 *    It cost a false alarm of 13 "differences" when checking that a compiler
 *    change was byte-identical.
 * 2. **One component, two compilers, one id.** A prerendered island is compiled
 *    by Mesa's renderer AND by Vite for its client chunk. Under two ids, the
 *    page carried two copies of the same rules under two hashes, and the markup
 *    swapped class on mount. Under one id, `addStyles` finds the prerendered
 *    `<style id=…>`, or a link naming the id in `data-mesa-styles`, already in
 *    the head and injects nothing.
 * 3. **Debuggability.** A scope class that changes on every build is not
 *    something you can search for.
 *
 * Hashing the STYLE CONTENT and nothing else is deliberate. Adding the filename
 * would break (2) the moment the two compilers disagree about a path — an
 * absolute path, a Vite id with a query string, a symlinked workspace — and
 * that failure would be silent. The cost is that two components with
 * byte-identical CSS share an id, which is harmless: their rules are the same
 * rules, so applying either to both changes nothing.
 *
 * FNV-1a in two lanes, base36. No dependency and no `node:crypto`, because the
 * compiler also runs in the browser (the REPL imports it).
 */
export function cssHash(content) {
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let i = 0; i < content.length; i++) {
    const c = content.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 0x01000193)
    h2 = Math.imul(h2 ^ c, 0x85ebca6b)
  }
  // Leading 'm' keeps it a valid CSS identifier whatever the digits do.
  return 'm' + ((h1 >>> 0).toString(36) + (h2 >>> 0).toString(36)).slice(0, 10)
}

const svgElementList =
  'animate,animateMotion,animateTransform,circle,clipPath,defs,desc,ellipse,feBlend,feColorMatrix,feComponentTransfer,feComposite,feConvolveMatrix,feDiffuseLighting,feDisplacementMap,feDistantLight,feDropShadow,feFlood,feFuncA,feFuncB,feFuncG,feFuncR,feGaussianBlur,feImage,feMerge,feMergeNode,feMorphology,feOffset,fePointLight,feSpecularLighting,feSpotLight,feTile,feTurbulence,filter,foreignObject,g,hatch,hatchpath,image,line,linearGradient,marker,mask,mpath,path,pattern,polygon,polyline,radialGradient,rect,set,stop,switch,symbol,text,textPath,tspan,use,view'
export const svgElements = Object.fromEntries(svgElementList.split(',').map((k) => [k, true]))

/**
 * Rename identifiers in `exp` by splicing each new name over the old one at
 * acorn's offsets, so the author's spacing and comments survive. Re-printing
 * the tree reflowed them and needed a printer dependency for two call sites.
 */
export function replaceKeyword(exp, fn, fullParse) {
  const edits = []
  const r = parseJS(exp, fullParse)
  r.transform((n, pk) => {
    if (n.type !== 'Identifier' || pk === 'params') return
    const parent = r.getParent(n)
    // `x.tags.map(x => x.id)`: the inner `x` is the callback's.
    for (let up = parent; up; up = r.getParent(up)) if (scopeInside(up, NO_NAMES).has(n.name)) return
    // `a.b` names nothing to rename after the dot; `a[b]` does.
    if (pk === 'property' && parent?.type === 'MemberExpression' && !parent.computed) return
    if (pk === 'key' && parent?.type === 'Property' && !parent.computed) return
    const name = fn(n.name)
    if (!name || name === n.name) return
    // `{a}` is `{a: a}`, and only the value is the author's variable.
    if (pk === 'value' && parent?.type === 'Property' && parent.shorthand) {
      edits.push({ start: parent.start, end: parent.end, text: `${n.name}: ${name}` })
    } else edits.push({ start: n.start, end: n.end, text: name })
  })
  return spliceEdits(exp, edits)
}

/**
 * Apply `{start, end, text}` edits to `src`. Offsets are into the ORIGINAL
 * text and edits must not overlap; applied last-first so earlier offsets stay
 * valid. Returns `src` itself when there is nothing to do.
 */
export function spliceEdits(src, edits) {
  if (!edits.length) return src
  const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end)
  let out = src
  for (const e of sorted) out = out.slice(0, e.start) + e.text + out.slice(e.end)
  return out
}

/**
 * Map an offset into the spliced text back onto the original: a diagnostic
 * raised against the rewritten script has to name the line the author wrote.
 * An offset inside replaced text maps to where that text began.
 */
export function unspliceOffset(pos, edits) {
  let shift = 0
  for (const e of [...edits].sort((a, b) => a.start - b.start)) {
    const at = e.start + shift
    if (pos < at) break
    if (pos < at + e.text.length) return e.start
    shift += e.text.length - (e.end - e.start)
  }
  return pos - shift
}

export function detectExpressionType(name) {
  if (isSimpleName(name)) return 'identifier'
  const ast = acorn.parse(name, { allowReturnOutsideFunction: true, ecmaVersion: 'latest' })
  const body = ast.body
  if (body.length !== 1 || body[0].type !== 'ExpressionStatement') return undefined
  const obj = body[0].expression
  if (obj.type === 'Identifier' || obj.type === 'MemberExpression') return 'identifier'
  if (obj.type === 'ArrowFunctionExpression') return 'function'
  if (obj.type === 'CallExpression') return { type: 'function-call', name: obj.callee?.name }
  return undefined
}

// Whether `exp` is exactly one JavaScript expression, and nothing after it.
function isExpression(exp) {
  try {
    const node = acorn.parseExpressionAt(exp, 0, { ecmaVersion: 'latest', sourceType: 'module', preserveParens: true })
    return exp.slice(node.end).trim() === ''
  } catch {
    return false
  }
}

// An expression is emitted verbatim, so one that is not JavaScript compiled
// clean and failed at import, naming no file — a CSS block pasted into an
// attribute (`data-styles="main { --x: 1 }"`) did exactly that (Invariant 15).
function assertExpression(exp, pos) {
  if (!isExpression(exp)) throw parseError(
    `{${exp.length > 40 ? exp.slice(0, 40) + '…' : exp}} is not a JavaScript expression. ` +
    "A brace meant as text is '&lbrace;', or '\\{' in Markdown.", pos)
}

// A block head is emitted into the module the way an attribute expression is,
// so `{#if a ==}`, `{#each a as n n.id}` and `{@render x.?()}` compiled clean
// and failed at import. `value` is the head without its braces.
function assertBlockHead(value, pos) {
  const refuse = (what, src) => {
    throw parseError(`{${value.length > 40 ? value.slice(0, 40) + '…' : value}} — ${what} ` +
      `'${src}' is not JavaScript.`, pos)
  }
  const expr = (src, what = 'the expression') => { if (!isExpression(src)) refuse(what, src) }
  const pattern = (src, what) => {
    try { acorn.parseExpressionAt(`(${src}) => 0`, 0, { ecmaVersion: 'latest' }) }
    catch { refuse(what, src) }
  }
  let m
  if ((m = value.match(/^(?:#if|#key|#await|:elif|:else\s+if|@render|@html)\s+([\s\S]*)$/))) return expr(m[1].trim())
  if ((m = value.match(/^:(?:then|catch)\s+([\s\S]+)$/))) return pattern(m[1].trim(), 'the binding')
  if (value.startsWith('#each ') || value.startsWith('#virtual each ')) {
    let h
    try {
      // `height=48 viewport="500px"` trail the binding of a virtual list.
      const v = value.match(/^#virtual each\s+(.+)\s+as\s+(.+)$/s)
      h = parseEachHeader(v ? `#each ${v[1]} as ${parseVirtualOptions(v[2].trim(), value).rest}` : value)
    } catch (e) { throw parseError(e.message, pos) }
    expr(h.arrayName.trim(), 'the list')
    if (h.keyName != null) expr(h.keyName, 'the key')
    if (!h.isDestructure) pattern(h.itemName, 'the item')
    if (h.indexName != null) pattern(h.indexName, 'the index')
  }
}

export function parseJS(exp, fullParse) {
  const self = {}
  if (fullParse === true) self.ast = acorn.parse(exp, { ecmaVersion: 'latest' })
  else self.ast = acorn.parseExpressionAt(exp, 0, { ecmaVersion: 'latest' })

  const parents = new WeakMap()
  self.transform = function (fn) {
    const rec = (n, pk, parent) => {
      if (!n || typeof n !== 'object') return
      if (n.type) {
        parents.set(n, parent)
        fn?.(n, pk)
      }
      for (const k in n) {
        if (k === 'start' || k === 'end' || k === 'type') continue
        const v = n[k]
        if (!v || typeof v !== 'object') continue
        if (Array.isArray(v)) v.forEach((i) => rec(i, k, n))
        else rec(v, k, n)
      }
    }
    rec(self.ast, null, null)
    return self
  }
  self.getParent = (n) => parents.get(n)
  return self
}

export function extractKeywords(exp) {
  const ast = acorn.parse(exp, { sourceType: 'module', ecmaVersion: 'latest' })
  const keys = new Set()
  const parents = new WeakMap()
  const rec = (n, parent) => {
    if (!n || typeof n !== 'object') return
    if (n.type) {
      parents.set(n, parent)
      if (n.type === 'Identifier') {
        const p = parents.get(n)
        if (!(p?.type === 'MemberExpression' && p.property === n)) {
          let name = [n.name]
          let i = p
          while (i?.type === 'MemberExpression') {
            if (i.property.type === 'Identifier') name.push('.' + i.property.name)
            else if (i.property.type === 'Literal') name.push(`[${i.property.raw}]`)
            i = parents.get(i)
          }
          keys.add(name.join(''))
        }
      }
    }
    for (const k in n) {
      const v = n[k]
      if (!v || typeof v !== 'object') continue
      if (Array.isArray(v)) v.forEach((i) => rec(i, n))
      else rec(v, n)
    }
  }
  rec(ast, null)
  return [...keys]
}

export function checkRootName(name, script, warning) {
  const rx = name.match(/^([\w$_][\w\d$_]*)/)
  if (!rx) return warning({ message: 'Error name: ' + name })
  const root = rx[1]
  if (script.rootVariables[root] || script.rootFunctions[root]) return true
  warning({ message: 'No name: ' + name })
}

// ─── EXPRESSION / ASSIGNMENT REWRITERS ───────────────────────────────────────
//
// These are the core mechanism that makes compiled template expressions and
// script-body assignments correctly route through signal getters / setters.

/**
 * `x++` / `++x` / `x--` / `--x` on a reactive `let`, as an EXPRESSION.
 *
 * Both rewriters used to emit `$$set_x($$runtime.get($$sig_x) + 1)` for either
 * form, which is right as a statement and wrong twice as an expression:
 * `$$runtime.set` answered nothing, so `const a = ++n` bound `undefined`; and
 * prefix and postfix compiled to the same thing, so `const b = n++` would have
 * answered the NEW value even once it answered one at all.
 *
 * Prefix is the setter call — `set` answers what it wrote. Postfix has to hold
 * the old value across the write, and it goes through a runtime call rather
 * than an inlined arrow because this house writes no semicolons: a statement
 * beginning `(` continues the line above it, so `throw new Error('x')` followed
 * by `(($$v) => …)(…)` parses as a call on the Error and the increment never
 * runs. An identifier cannot start that.
 */
function updateExpr(node, setter, name) {
  const sig = `$$sig_${name}`
  const op  = node.operator === '++' ? '+' : '-'
  return node.prefix
    ? `${setter}($$runtime.get(${sig}) ${op} 1)`
    : `$$runtime.postUpdate(${sig}, ${setter}, ${op}1)`
}

/**
 * The `;` a rewritten write needs when the author left it to the newline.
 *
 * `n++` ends at a newline before `(`, `[` or a backtick, because a postfix
 * update can be neither called nor indexed; so does an assignment ending in one.
 * The setter call written in its place can be both, and took the next statement
 * as its arguments. A write directly followed by one of the three, comments
 * aside, only ever got there by that rule.
 */
const ENDS_AT_NEWLINE = /(?:\s|\/\/.*[\n\r]|\/\*(?:[^*]|\*(?!\/))*\*\/)*[([`]/y
const writeEnd = (src, end) => {
  ENDS_AT_NEWLINE.lastIndex = end
  return ENDS_AT_NEWLINE.test(src) ? ';' : ''
}

// ─── self-assignment ─────────────────────────────────────────────────────────
//
// `x = x` means "I mutated this in place, notify anyway". A signal write is
// skipped when the reference is unchanged, so the idiom compiles to a forced
// write — or, for a root with a proxy fire function, to that function, since an
// imported binding is read-only and the assignment would throw. Both rewriters
// emit it from here: a copy in only one of them made the idiom work in a
// `<script>` function and no-op in a template handler (FJS-1111).

const isSelfAssignment = (n) =>
  n.operator === '=' &&
  n.left.type === 'Identifier' &&
  n.right.type === 'Identifier' &&
  n.right.name === n.left.name

/** The forced write for `name = name`, or null when `name` is nothing reactive. */
function selfAssignmentWrite(name, setters, fireFns) {
  if (fireFns?.[name]) return `${fireFns[name]}()`
  if (setters?.[name]) return `$$runtime.set($$sig_${name}, $$runtime.get($$sig_${name}), true)`
  return null
}

/**
 * Rewrite identifier references in a JS expression string.
 *
 * accessorMap: { varName: accessorExpr }
 *   e.g. { count: '$$sig_count()', user: '$$proxy_user', double: 'double()' }
 *
 * Works at source level using position patches so call-suffix rewrites like
 * 'count' → '$$sig_count()' are emitted correctly without AST mutation.
 *
 * @param {string} expr        JS expression or statement source string.
 * @param {object} accessorMap
 * @returns {string}
 */
// ─── read-only props ─────────────────────────────────────────────────────────
//
// `export const x` is a prop the child may not write (FJS-D209). It compiles to
// the same tracked signal `export let` does, so its accessor is
// `$$runtime.get($$sig_x)` — and an assignment target rewritten as a read is
// `$$runtime.get($$sig_x) = v`, which does not parse. The refusal therefore has
// to happen in the two functions that rewrite an assignment target, and both
// reach the same accessor map, so the register rides on it under a symbol
// rather than on module state a concurrent compile would share.

const READONLY_PROPS = Symbol.for('mesa.readonlyProps')

function declareReadonlyProps(accessorMap, names) {
  if (!accessorMap) return
  accessorMap[READONLY_PROPS] = { names: new Set(names), written: new Set(), unwritable: new Set() }
}

function readonlyPropWrites(accessorMap) {
  return [...(accessorMap?.[READONLY_PROPS]?.written ?? [])]
}

/**
 * Names a template expression assigned that the compiler rewrites to a call and
 * has no setter for — a derived `const`, an `{#each}` item, a `{@const}`.
 * `d = 3` there emits `$$runtime.get(d) = 3`, which acorn refuses (FJS-3662).
 */
function unwritableWrites(accessorMap) {
  return [...(accessorMap?.[READONLY_PROPS]?.unwritable ?? [])]
}

/** The bare names a write target assigns: `d`, `[d, e]`, `{ k: d, ...e }`, `d = 1` inside a pattern. */
function assignedNames(t, names = []) {
  if (!t) return names
  if (t.type === 'Identifier') names.push(t.name)
  else if (t.type === 'AssignmentPattern') assignedNames(t.left, names)
  else if (t.type === 'RestElement') assignedNames(t.argument, names)
  else if (t.type === 'ArrayPattern') t.elements.forEach((e) => assignedNames(e, names))
  else if (t.type === 'ObjectPattern') t.properties.forEach((p) => assignedNames(p.value ?? p.argument, names))
  return names
}

/** True when `name` is read through a call and has no setter, so a write cannot be emitted. */
function noteUnwritableWrite(accessorMap, setterMap, name, shadowed) {
  const reg = accessorMap?.[READONLY_PROPS]
  if (!reg || shadowed) return false
  // An `{#each}` item named like a top-level `let` is not that `let`.
  if (setterMap?.[name]) {
    if (!reg.bound?.(name)) return false
    reg.unwritable.add(name)
    return true
  }
  const acc = accessorMap[name]
  if (typeof acc !== 'string' || !acc.endsWith(')')) return false
  reg.unwritable.add(name)
  return true
}

/** True when `name` is an `export const` prop and the write must be refused. */
function noteReadonlyWrite(accessorMap, name, shadowed) {
  const reg = accessorMap?.[READONLY_PROPS]
  if (!reg || shadowed || !reg.names.has(name)) return false
  reg.written.add(name)
  return true
}

const STATEMENT_HEADS = new Set(['if', 'while', 'switch', 'with'])
const isStatementHeadMethod = (p) =>
  p.type === 'Property' && p.method && !p.computed && STATEMENT_HEADS.has(p.key.name)

// ─── local scope ──────────────────────────────────────────────────────────────
// A local that shares a name with a reactive `let` is a different variable.
// Both rewriters read scope through these, so a read and a write of the same
// name agree on which binding it is — when only the read side knew,
// `let left = 2; left = left + 1` read the local and wrote the signal (FJS-4348).

/** Parameter names of a function node. */
const collectParams = (node) => {
  const names = new Set()
  ;(node.params || []).forEach((p) => addBound(p, names))
  return names
}

/** Names a pattern binds. */
const addBound = (p, names) => {
  if (!p) return
  if (p.type === 'Identifier') names.add(p.name)
  else if (p.type === 'AssignmentPattern') addBound(p.left, names)
  else if (p.type === 'RestElement') addBound(p.argument, names)
  else if (p.type === 'ArrayPattern') p.elements.forEach((e) => addBound(e, names))
  else if (p.type === 'ObjectPattern')
    p.properties.forEach((prop) => addBound(prop.value || prop.argument, names))
}

// What a scope DECLARES, as against what it receives as parameters.
//
// Without this a local declaration that happens to share a name with a
// reactive top-level `let` was rewritten as a read of that signal — in its
// own declaration, giving `const $$runtime.get($$sig_d) = new Date(ts)`. That
// is not valid JavaScript, and the compiler reported no error, so it landed
// as a module the browser refused to parse (Invariant 15).
//
// `var` is function-scoped and hoists, so it is collected across the whole
// function body; `let`/`const` are collected per block, which is what keeps
// a read BEFORE a later block's shadow correctly rewritten.
const collectVars = (node, names = new Set()) => {
  if (!node || typeof node !== 'object') return names
  if (
    node.type === 'ArrowFunctionExpression' ||
    node.type === 'FunctionExpression' ||
    node.type === 'FunctionDeclaration'
  ) return names                                  // its own scope, its own vars
  if (node.type === 'VariableDeclaration' && node.kind === 'var')
    node.declarations.forEach((d) => addBound(d.id, names))
  for (const k of Object.keys(node)) {
    if (k === 'start' || k === 'end' || k === 'type' || k === 'raw') continue
    const v = node[k]
    if (Array.isArray(v)) v.forEach((item) => item?.type && collectVars(item, names))
    else if (v?.type) collectVars(v, names)
  }
  return names
}

// let/const/function/class declared DIRECTLY in this block, plus a `for`
// head's own binding — `for (const row of rows)` shadows for the length of
// the loop, and a `switch`'s own declarations live one level down under
// `cases`, which is why a bare `case 1: let n = 2` was never collected.
//
// One enumeration, read by every scope branch. A second hand-written list is
// how `CatchClause` came to be known to `refuseDollarMisuse` and unknown here.
const collectBlockDeclared = (node) => {
  const names = new Set()
  const fromDecl = (d) => {
    if (d?.type === 'VariableDeclaration') d.declarations.forEach((x) => addBound(x.id, names))
    else if ((d?.type === 'FunctionDeclaration' || d?.type === 'ClassDeclaration') && d.id)
      names.add(d.id.name)
  }
  if (Array.isArray(node.body)) node.body.forEach(fromDecl)
  if (Array.isArray(node.cases)) node.cases.forEach((c) => c.consequent?.forEach(fromDecl))
  fromDecl(node.init)                              // for (let i = 0; …)
  fromDecl(node.left)                              // for (const x of …)
  addBound(node.param, names)                      // catch (e) / catch ({ message })
  return names
}

const SCOPE_BLOCKS = new Set(['BlockStatement', 'SwitchStatement', 'ForStatement', 'ForOfStatement', 'ForInStatement', 'CatchClause'])

/** The local names visible inside `n`, given those visible around it. */
function scopeInside(n, scope) {
  if (n.type === 'ArrowFunctionExpression' || n.type === 'FunctionExpression' || n.type === 'FunctionDeclaration') {
    const inner = new Set([...scope, ...collectParams(n), ...collectVars(n.body)])
    if (n.id) inner.add(n.id.name)
    return inner
  }
  if ((n.type === 'ClassDeclaration' || n.type === 'ClassExpression') && n.id) return new Set([...scope, n.id.name])
  if (SCOPE_BLOCKS.has(n.type)) {
    const declared = collectBlockDeclared(n)
    if (declared.size) return new Set([...scope, ...declared])
  }
  return scope
}

// `scope` is the local names visible around `expr`; the recursion below passes
// it so a right-hand side sliced out on its own still knows its handler's locals.
export function rewriteExpr(expr, accessorMap, setterMap, fireFns, scope = new Set()) {
  // A lifted comparison is a memo, which answers from before a write made
  // earlier in the same call, so a handler that can write lifts nothing.
  const frame = accessorMap?.[EACH_LIFT]
  if (frame && !frame.off && WRITING_FUNCTION.test(expr)) {
    frame.off = true
    try { return rewriteExpr(expr, accessorMap, setterMap, fireFns, scope) } finally { frame.off = false }
  }
  if (!accessorMap || !expr) return expr

  // A binding named `valueOf` or `constructor` with no accessor must not find
  // Object.prototype's, or its call is emitted as the function's source text.
  const rewrites = Object.create(null)
  for (const [name, acc] of Object.entries(accessorMap)) {
    if (acc !== name) rewrites[name] = acc
  }
  if (!Object.keys(rewrites).length && !setterMap && !fireFns) return expr

  let ast
  try {
    // The right-hand side of `day = await load(id)` arrives here on its own,
    // outside its async function. Without the flag acorn reads `await` as an
    // identifier and stops after it, without throwing, so `load(id)` stayed
    // bare and threw "id is not defined" when the handler ran (FJS-2129).
    // `import.meta` is refused outside a module, and an object literal holding
    // one was then read as a block, whose `count` shorthand is a statement.
    ast = acorn.parseExpressionAt(expr, 0,
      { ecmaVersion: 'latest', allowAwaitOutsideFunction: true, allowImportExportEverywhere: true })
    // `{ if (cond) { … } }` is also an object literal holding a method named
    // `if`, whose parameter `cond` then shadows every read of it (FJS-3917).
    if (ast.type === 'ObjectExpression' && ast.properties.some(isStatementHeadMethod))
      throw new Error('a block, not an object')
    // `outer: for (…) { … }` reads as the bare identifier `outer`, and the
    // statement after it went unrewritten.
    if (ast.type === 'Identifier' && /^\s*:/.test(expr.slice(ast.end)))
      throw new Error('a labeled statement, not an identifier')
  } catch (_) {
    try {
      ast = acorn.parse(expr, { ecmaVersion: 'latest', sourceType: 'module' })
    } catch (_2) {
      return expr
    }
  }

  const patches = []
  // Function literals handed to a method call run inside the expression; the
  // depths say whether the walk is inside one that runs later, or inside a call
  // that already reads the watches.

  // `for (cur of xs)` writes `cur` on each pass. A setter call is no loop target,
  // so the pass goes into a temp and the body opens with the write.
  const walkLoopWrite = (n, localScope) => {
    const targets = assignedNames(n.left).filter((name) => setterMap?.[name] && !localScope.has(name))
    if (!targets.length) return false
    const item = `$$pass_${n.start}`
    const write = n.left.type === 'Identifier'
      ? `${setterMap[n.left.name]}(${item})`
      : rewritePatternAssignment({ left: n.left, right: { type: 'Identifier', pass: item } }, {
          source:    expr,
          setterFor: (name) => (localScope.has(name) ? null : setterMap[name] || null),
          rewriteSub: (sub) => sub.pass ??
            rewriteExpr(expr.slice(sub.start, sub.end), accessorMap, setterMap, fireFns, localScope)
        })
    if (!write) return false
    patches.push({ start: n.left.start, end: n.left.end, replacement: `const ${item}` })
    walk(n.right, 'right', localScope)
    // After the body's own patches: one at the same offset belongs behind this.
    walk(n.body, 'body', localScope)
    if (n.body.type === 'BlockStatement') {
      patches.push({ start: n.body.start + 1, end: n.body.start + 1, replacement: ` ${write};` })
    } else {
      patches.push({ start: n.body.end, end: n.body.end, replacement: ' }' })
      patches.push({ start: n.body.start, end: n.body.start, replacement: `{ ${write}; ` })
    }
    return true
  }

  const walk = (n, parentKey, localScope) => {
    if (!n || typeof n !== 'object') return
    // A label (`outer:`, `break outer`) names no binding.
    if (parentKey === 'label') return

    // When entering a new function scope, extend the local scope with params.
    if (
      n.type === 'ArrowFunctionExpression' ||
      n.type === 'FunctionExpression' ||
      n.type === 'FunctionDeclaration'
    ) {
      const params = collectParams(n)
      const inner = new Set([...localScope, ...params, ...collectVars(n.body)])
      // A function's own name is bound inside it, and `id` is a binding SITE
      // in either case — walking it rewrote the declaration itself, so
      // `const g = function f(){}` beside a `let f` emitted
      // `function $$runtime.get($$sig_f)(){}`.
      if (n.id) inner.add(n.id.name)
      for (const k of Object.keys(n)) {
        if (k === 'start' || k === 'end' || k === 'type' || k === 'raw' || k === 'id') continue
        const v = n[k]
        if (Array.isArray(v))
          v.forEach((item) => {
            if (item?.type) walk(item, k, inner)
          })
        else if (v?.type) walk(v, k, inner)
      }
      return // already handled all children
    }

    // A class is a scope holding its own name, and `id` is a binding site — the
    // same shape as a named function expression, and the same failure:
    // `class Item {}` inside a component that also has a `let Item` emitted
    // `class $$runtime.get($$sig_Item) {}`.
    if (n.type === 'ClassDeclaration' || n.type === 'ClassExpression') {
      const inner = n.id ? new Set([...localScope, n.id.name]) : localScope
      if (n.superClass) walk(n.superClass, 'superClass', inner)
      walk(n.body, 'body', inner)
      return
    }

    // A catch binding shadows for the whole handler and is a binding site, so
    // `catch (e)` beside a `let e` emitted `catch ($$runtime.get($$sig_e))`.
    if (n.type === 'CatchClause') {
      const inner = new Set([...localScope, ...collectBlockDeclared(n)])
      if (n.param) walk(n.param, 'param', inner)     // `catch ({ message = fallback })` reads
      walk(n.body, 'body', inner)
      return
    }

    // A block is a scope too — its own let/const/function shadow the outer
    // binding for the whole block, and a `for` head's binding shadows for the
    // loop.
    if (
      n.type === 'BlockStatement' ||
      n.type === 'SwitchStatement' ||
      n.type === 'ForStatement' ||
      n.type === 'ForOfStatement' ||
      n.type === 'ForInStatement'
    ) {
      const declared = collectBlockDeclared(n)
      if (declared.size) {
        const inner = new Set([...localScope, ...declared])
        for (const k of Object.keys(n)) {
          if (k === 'start' || k === 'end' || k === 'type' || k === 'raw') continue
          const v = n[k]
          if (Array.isArray(v)) v.forEach((item) => item?.type && walk(item, k, inner))
          else if (v?.type) walk(v, k, inner)
        }
        return
      }
    }

    // A `for (d of …)` head with no declaration assigns each pass, the same write.
    const writeTarget =
      n.type === 'AssignmentExpression' ? n.left
      : (n.type === 'ForOfStatement' || n.type === 'ForInStatement') && n.left.type !== 'VariableDeclaration' ? n.left
      : null
    if (writeTarget) {
      let refused = false
      for (const name of assignedNames(writeTarget)) {
        const shadowed = localScope.has(name)
        if (noteReadonlyWrite(accessorMap, name, shadowed) ||
            noteUnwritableWrite(accessorMap, setterMap, name, shadowed)) refused = true
      }
      if (refused) return
    }
    if (writeTarget && n.type !== 'AssignmentExpression' && walkLoopWrite(n, localScope)) return
    if (
      n.type === 'UpdateExpression' &&
      n.argument.type === 'Identifier' &&
      (noteReadonlyWrite(accessorMap, n.argument.name, localScope.has(n.argument.name)) ||
        noteUnwritableWrite(accessorMap, setterMap, n.argument.name, localScope.has(n.argument.name)))
    ) return

    if (
      n.type === 'AssignmentExpression' &&
      isSelfAssignment(n) &&
      !localScope.has(n.left.name)
    ) {
      const replacement = selfAssignmentWrite(n.left.name, setterMap, fireFns)
      if (replacement) {
        patches.push({ start: n.start, end: n.end, write: true, replacement })
        return
      }
    }

    // Rewrite assignments to reactive lets: x = val → $$set_x(val)
    if (setterMap && n.type === 'AssignmentExpression') {
      const left = n.left
      if (left.type === 'Identifier' && setterMap[left.name] && !localScope.has(left.name)) {
        const setter = setterMap[left.name]
        const op = n.operator
        const rightRaw = expr.slice(n.right.start, n.right.end)
        const rightRw = rewriteExpr(rightRaw, accessorMap, setterMap, fireFns, localScope)
        let replacement
        if (op === '=') {
          replacement = `${setter}(${asArgument(n.right, rightRw)})`
        } else {
          const base = op.slice(0, -1)
          const sigName = `$$sig_${left.name}`
          replacement = `${setter}($$runtime.get(${sigName}) ${base} (${rightRw}))`
        }
        patches.push({ start: n.start, end: n.end, write: true, replacement })
        return
      }
      // A pattern on the left — same handling as the script path, and the same
      // failure without it: the targets rewrite as reads and the handler is
      // unparseable JS inside an otherwise clean compile.
      if (
        n.operator === '=' &&
        (left.type === 'ArrayPattern' || left.type === 'ObjectPattern')
      ) {
        const replacement = rewritePatternAssignment(n, {
          source:    expr,
          setterFor: (name) => (localScope.has(name) ? null : setterMap[name] || null),
          rewriteSub: (sub) =>
            rewriteExpr(expr.slice(sub.start, sub.end), accessorMap, setterMap, fireFns, localScope)
        })
        if (replacement) {
          patches.push({ start: n.start, end: n.end, write: true, replacement })
          return
        }
      }
    }

    // Rewrite update expressions: ++x → $$set_x($$runtime.get($$sig_x) + 1)
    if (setterMap && n.type === 'UpdateExpression') {
      const arg = n.argument
      if (arg.type === 'Identifier' && setterMap[arg.name] && !localScope.has(arg.name)) {
        patches.push({ start: n.start, end: n.end, write: true, replacement: updateExpr(n, setterMap[arg.name], arg.name) })
        return
      }
    }

    // Shorthand property: { username } — key and value are the same node.
    // Replacing just the value identifier loses the key name.
    // Detect and expand to `key: newValue` form before the identifier walk.
    if (n.type === 'Property' && n.shorthand && n.value?.type === 'Identifier') {
      const name = n.value.name
      if (!localScope.has(name) && rewrites[name] !== undefined) {
        // Expand shorthand: { username } → { username: $$runtime.get($$sig_username) }
        patches.push({ start: n.start, end: n.end, replacement: `${name}: ${rewrites[name]}` })
        return  // don't walk children — we've handled this Property
      }
      // Not a reactive var — leave as shorthand, walk normally
    }

    // Already rewritten — `$$runtime.get(<name>)` is this function's own output.
    //
    // `rewriteExpr` is applied at more than a dozen sites, and in several of
    // them it runs over text `rewriteAssignments` has already put it through
    // (`rewriteAssignments` rewrites an assignment's right-hand side itself, and
    // its callers then rewrite the whole statement). For a reactive `let` that
    // was harmless — the accessor is `$$runtime.get($$sig_x)` and `$$sig_x` is
    // not a name in the map, so a second pass finds nothing. For a DERIVED
    // `const` the accessor is `$$runtime.get(x)`, which still contains `x`, so
    // the second pass wrapped it again: `$$runtime.get($$runtime.get(cellFor))`.
    //
    // The runtime CALLS a plain function it is handed, so a derived holding a
    // function was invoked with no arguments and the result called — throwing
    // `$$runtime.get(...) is not a function` at mount with nothing naming the
    // line, and a derived holding a value silently produced the wrong one
    // (`FJS-424`). Being idempotent is the fix rather than making every caller
    // apply it exactly once, which is a rule nothing can check.
    if (
      n.type === 'CallExpression' &&
      n.callee?.type === 'MemberExpression' &&
      n.callee.object?.name === '$$runtime' &&
      n.callee.property?.name === 'get' &&
      n.arguments?.length === 1 &&
      n.arguments[0]?.type === 'Identifier'
    ) return

    if (n.type === 'Identifier') {
      // Skip non-computed property names (obj.name, { name: v }) but NOT computed
      // keys (obj[name], { [name]: v }) — a skipped computed key keys the object
      // by the signal itself, '[object Object]', with no error (FJS-1917).
      const skip = (parentKey === 'key' && !n._isComputedProp)
               || parentKey === 'params'
               || (parentKey === 'property' && !n._isComputedProp)
      if (!skip) {
        if (!localScope.has(n.name)) {
          const acc = rewrites[n.name]
          if (acc !== undefined) {
            patches.push({ start: n.start, end: n.end, replacement: n._isNewRoot ? `(${acc})` : acc })
            return
          }
        }
      }
    }

    // `new get(sig)(1)` constructs `get`; the read has to be parenthesized.
    if (n.type === 'NewExpression') {
      let root = n.callee
      while (root.type === 'MemberExpression') root = root.object
      if (root.type === 'Identifier') root._isNewRoot = true
    }

    // Mark computed MemberExpression property identifiers before walking them
    if (n.type === 'MemberExpression' && n.computed && n.property?.type === 'Identifier') {
      n.property._isComputedProp = true
    }
    if (
      (n.type === 'Property' || n.type === 'MethodDefinition' || n.type === 'PropertyDefinition') &&
      n.computed && n.key?.type === 'Identifier'
    ) {
      n.key._isComputedProp = true
    }

    for (const k of Object.keys(n)) {
      if (k === 'start' || k === 'end' || k === 'type' || k === 'raw') continue
      const v = n[k]
      if (Array.isArray(v))
        v.forEach((item) => {
          if (item?.type) walk(item, k, localScope)
        })
      else if (v?.type) walk(v, k, localScope)
    }
  }

  walk(ast, null, scope)
  const lift = frame?.off ? null : frame
  if (!patches.length) return lift ? liftKeyedEquals(expr, lift) : expr

  patches.sort((a, b) => b.start - a.start)
  let result = expr
  for (const p of patches) {
    result = result.slice(0, p.start) + p.replacement + (p.write ? writeEnd(expr, p.end) : '') + result.slice(p.end)
  }
  return lift ? liftKeyedEquals(result, lift) : result
}

// ─── Names bound by a destructuring pattern ─────────────────────────────────

/** Every identifier an acorn binding pattern declares, in source order. */
function patternBindingNames(patterns) {
  const names = new Set()
  const add = (p) => {
    if (!p) return
    if (p.type === 'Identifier') names.add(p.name)
    else if (p.type === 'AssignmentPattern') add(p.left)
    else if (p.type === 'RestElement') add(p.argument)
    else if (p.type === 'ArrayPattern') p.elements.forEach(add)
    else if (p.type === 'ObjectPattern') p.properties.forEach((prop) => add(prop.value || prop.argument || prop.key))
  }
  patterns.forEach(add)
  return [...names]
}

// ─── {#each} keyed-equality lift ────────────────────────────────────────────
//
// `selected === row.id` in a row reads `selected`, so one write re-runs that
// comparison in every row to move one class (`FJS-1332`). Inside an `{#each}`
// the comparison is rewritten to `$$selN(row().id)` over one
// `createKeyedEquals(() => selected)` emitted beside the block, which wakes the
// old row and the new one.
//
// The frame rides on the accessor map, because that map is the one thing every
// expression in a row passes through, and it is non-enumerable so the copies
// taken of that map elsewhere do not carry it into a scope that is not a row.
//
// The lifted side is emitted OUTSIDE the row, so it may read only what no row
// can shadow: a `let` or a prop (`$$sig_*`, a reserved prefix), or a derived
// `const` that no header inside the row declares again, and member reads off
// those. Anything else stays as written and costs what it did before.
export const EACH_LIFT = Symbol('mesa.eachLift')

export function eachLiftFrame(ctx, { getters, rowSource }) {
  const derived = new Set()
  for (const [name, acc] of Object.entries(ctx.accessors)) {
    if (acc === `$$runtime.get(${name})`) derived.add(name)
  }
  // Every word in a header that can bind a name. Over-collects on purpose: a
  // derived name that also appears there is simply not lifted.
  const shadowed = new Set()
  for (const s of rowSource) {
    if (/^\s*(#each|#snippet|#await|:then|:catch|@const)\b/.test(s)) {
      for (const w of s.match(/[A-Za-z_$][\w$]*/g) ?? []) shadowed.add(w)
    }
  }
  for (const name of shadowed) derived.delete(name)
  return {
    getters: new Set(getters.filter(Boolean)),
    derived,
    names: new Map(),                       // lifted source → `$$selN`
    // Per compile, not per process: a module-level counter numbers the same
    // component differently by what compiled before it (Invariant 12).
    next: () => `$$sel${(ctx._eachLiftSeq = (ctx._eachLiftSeq ?? 0) + 1)}`,
  }
}

// A function literal with a block body, or one that assigns.
const WRITING_FUNCTION = /^\s*(async\s+)?(function\b|(\([^)]*\)|[\w$]+)\s*=>(\s*\{|[\s\S]*(?<![=!<>])=(?![=>])))/

function liftKeyedEquals(code, frame) {
  if (!code.includes('===') && !code.includes('!==')) return code
  let ast
  try { ast = acorn.parseExpressionAt(code, 0, { ecmaVersion: 'latest' }) }
  catch { try { ast = acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module' }) } catch { return code } }

  const isRuntimeGet = (n) =>
    n.type === 'CallExpression' &&
    n.callee?.type === 'MemberExpression' && !n.callee.computed &&
    n.callee.object?.name === '$$runtime' && n.callee.property?.name === 'get' &&
    n.arguments.length === 1 && n.arguments[0].type === 'Identifier'

  const hoistable = (n) => {
    if (n.type === 'ChainExpression') return hoistable(n.expression)
    if (n.type === 'MemberExpression') {
      if (n.computed && n.property.type !== 'Literal') return false
      return hoistable(n.object)
    }
    if (!isRuntimeGet(n)) return false
    const name = n.arguments[0].name
    return name.startsWith('$$sig_') || frame.derived.has(name)
  }

  const readsRow = (n) => {
    let found = false
    const visit = (x) => {
      if (found || !x || typeof x.type !== 'string') return
      if (x.type === 'CallExpression' && x.callee.type === 'Identifier' &&
          x.arguments.length === 0 && frame.getters.has(x.callee.name)) { found = true; return }
      for (const k of Object.keys(x)) {
        if (k === 'start' || k === 'end' || k === 'type') continue
        const v = x[k]
        if (Array.isArray(v)) v.forEach(visit)
        else if (v && typeof v === 'object') visit(v)
      }
    }
    visit(n)
    return found
  }

  // The lifted side is evaluated eagerly, outside whatever short-circuit the
  // author wrote: `selected && selected.id === row.id` would read `.id` off
  // null. Behind a guard, only a side that cannot throw is lifted.
  const cannotThrow = (n) => n.type === 'ChainExpression' || isRuntimeGet(n)
  const liftable = (n, guarded) => hoistable(n) && (!guarded || cannotThrow(n))

  const patches = []
  const walk = (n, guarded = false) => {
    if (!n || typeof n.type !== 'string') return
    if (n.type === 'BinaryExpression' && (n.operator === '===' || n.operator === '!==')) {
      const [outer, row] =
        liftable(n.left, guarded) && !readsRow(n.left) && readsRow(n.right) ? [n.left, n.right]
        : liftable(n.right, guarded) && !readsRow(n.right) && readsRow(n.left) ? [n.right, n.left]
        : [null, null]
      if (outer) {
        const src = code.slice(outer.start, outer.end)
        let name = frame.names.get(src)
        if (!name) { name = frame.next(); frame.names.set(src, name) }
        let arg = code.slice(row.start, row.end)
        if (row.type === 'SequenceExpression') arg = `(${arg})`
        const call = `${name}(${arg})`
        patches.push({ start: n.start, end: n.end, replacement: n.operator === '===' ? call : `(!${call})` })
        return
      }
    }
    for (const k of Object.keys(n)) {
      if (k === 'start' || k === 'end' || k === 'type') continue
      const v = n[k]
      const g = guarded ||
        (n.type === 'LogicalExpression' && k === 'right') ||
        (n.type === 'ConditionalExpression' && k !== 'test') ||
        /Function/.test(n.type)
      if (Array.isArray(v)) v.forEach(x => walk(x, g))
      else if (v && typeof v === 'object') walk(v, g)
    }
  }
  walk(ast)
  if (!patches.length) return code
  patches.sort((a, b) => b.start - a.start)
  let out = code
  for (const p of patches) out = out.slice(0, p.start) + p.replacement + out.slice(p.end)
  return out
}

/**
 * Rewrite reactive variable references inside all expression parts of a
 * parseText result, returning a new template literal string.
 *
 * @param {object} pe         parseText() result
 * @param {object} accessorMap
 * @param {object} [opts]     `coerceNullish` — see below
 * @returns {string}  New template literal, e.g. `` `${$$sig_count()} items` ``
 */
export function rewriteTextResult(pe, accessorMap, opts) {
  const coerceNullish = opts?.coerceNullish === true
  const part = opts?.rewritePart
  if (!accessorMap && !coerceNullish && !part) return pe.result
  const result = []
  pe.parts.forEach((p) => {
    if (p.type === 'js') return
    if (p.type === 'exp') {
      result.push({ ...p, value: part ? part(p.value) : accessorMap ? rewriteExpr(p.value, accessorMap) : p.value })
    } else {
      const l = last(result)
      if (l?.type === 'text') l.value += p.value
      else result.push({ ...p })
    }
  })
  // `?? ''` per interpolation, not once around the whole literal: the template
  // stringifies each hole on its own, so `hi {x} there` prints `hi undefined
  // there` however the outside is guarded. The parentheses are load-bearing —
  // `${a || b ?? ''}` is a SyntaxError, so an un-parenthesized operand takes the
  // whole module down (FJS-D208).
  const hole = (v) => (coerceNullish ? `(${v}) ?? ''` : v)
  return (
    '`' +
    result.map((p) => (p.type === 'text' ? Q(htmlEntitiesToText(p.value)) : '${' + hole(p.value) + '}')).join('') +
    '`'
  )
}

/**
 * Walk an AST node (a single script statement) and rewrite assignments to
 * reactive `let` variables so they call the corresponding signal setter.
 *
 *   count = 5     →  $$set_count(5)
 *   count += 2    →  $$set_count($$runtime.get($$sig_count) + (2))
 *   count++       →  $$set_count($$runtime.get($$sig_count) + 1)
 *   count--       →  $$set_count($$runtime.get($$sig_count) - 1)
 *
 * Patches are relative to `srcOffset` (the node's start position in the full
 * script source), so the returned string is a self-contained rewritten snippet.
 *
 * @param {string} src       Raw source of the node (raw.slice(node.start, node.end))
 * @param {object} node      Acorn AST node (used for position info)
 * @param {object} ctx       Compile context (ctx.setters, ctx.accessors, ctx.script)
 * @returns {string}
 */
/**
 * Rewrite one destructuring assignment whose pattern names at least one
 * reactive binding: `[a, b] = [b, a]`, `({x: a} = o)`.
 *
 * Both rewriters need this and neither can borrow the other's — they index
 * into different strings and disagree about what is reactive (rewriteExpr
 * knows the local scope, rewriteAssignments does not) — so the shape they
 * share is passed in: `source` is the string the node's positions index into,
 * `setterFor(name)` answers the setter or null, and `rewriteSub(node)` renders
 * a sub-expression the way that caller renders every other one.
 *
 * Returns the replacement source, or **null** when the pattern names nothing
 * reactive (leave it alone) or holds a target that cannot be mirrored into a
 * temp (leave it alone rather than emit a guess).
 *
 * The pattern is reproduced verbatim with every TARGET replaced by a temp, so
 * holes, rest elements and nesting keep working without this function having
 * to understand them — only the leaves move. A shorthand property has to be
 * expanded (`{a}` → `{a: $$d0}`), because the identifier there is both the key
 * and the target and only the target moves.
 */
function rewritePatternAssignment(n, { source, setterFor, rewriteSub }) {
  const subs = []      // { start, end, text } — spans inside the pattern
  const assigns = []   // one write per target, in source order
  let temps = 0
  let reactive = false
  let bail = false

  const srcOf = (node) => source.slice(node.start, node.end)

  /** Record one leaf target: sub its span for a temp, and write it back after. */
  const leaf = (target, span = target, wrap = (t) => t) => {
    const t = `$$d${temps++}`
    const setter = target.type === 'Identifier' ? setterFor(target.name) : null
    if (setter) {
      reactive = true
      assigns.push(`${setter}(${t})`)
    } else if (target.type === 'Identifier') {
      assigns.push(`${target.name} = ${t}`)
    } else if (target.type === 'MemberExpression') {
      // `[o.x, a] = pair` — the member half is not reactive, but it has to keep
      // working when it shares a pattern with something that is.
      assigns.push(`${rewriteSub(target)} = ${t}`)
    } else {
      bail = true
      return
    }
    subs.push({ start: span.start, end: span.end, text: wrap(t) })
  }

  const walkPattern = (p) => {
    if (!p || bail) return          // a hole in an array pattern is null
    switch (p.type) {
      case 'ArrayPattern':
        p.elements.forEach(walkPattern)
        return
      case 'ObjectPattern':
        for (const prop of p.properties) {
          if (bail) return
          if (prop.type === 'RestElement') { walkPattern(prop.argument); continue }
          // A computed key is an ordinary expression and may read a signal.
          if (prop.computed) subs.push({ ...spanOf(prop.key), text: rewriteSub(prop.key) })
          if (prop.shorthand) {
            const defaulted = prop.value.type === 'AssignmentPattern'
            const target = defaulted ? prop.value.left : prop.value
            if (target.type !== 'Identifier') { bail = true; return }
            const def = defaulted ? ` = ${rewriteSub(prop.value.right)}` : ''
            leaf(target, prop, (t) => `${target.name}: ${t}${def}`)
            continue
          }
          walkPattern(prop.value)
        }
        return
      case 'AssignmentPattern':       // `[a = fallback]` — the default is a read
        subs.push({ ...spanOf(p.right), text: rewriteSub(p.right) })
        walkPattern(p.left)
        return
      case 'RestElement':
        walkPattern(p.argument)
        return
      default:
        leaf(p)
    }
  }

  walkPattern(n.left)
  if (bail || !reactive) return null

  // Substitute back-to-front so earlier spans keep their positions.
  const base = n.left.start
  let pattern = srcOf(n.left)
  for (const s of [...subs].sort((a, b) => b.start - a.start)) {
    pattern = pattern.slice(0, s.start - base) + s.text + pattern.slice(s.end - base)
  }

  // The IIFE answers the right-hand value, which is what an assignment
  // expression evaluates to — `x = ([a, b] = pair)` keeps its meaning.
  const body = `{ let ${pattern} = $$dv; ${assigns.join('; ')}; return $$dv }`
  const right = asArgument(n.right, rewriteSub(n.right))
  // A default or a computed key may suspend, and the wrapper has to suspend with it.
  if (suspends(n.left, 'YieldExpression')) {
    const kind = suspends(n.left, 'AwaitExpression') ? 'async function*' : 'function*'
    return `(yield* (${kind} ($$dv) ${body}).call(this, ${right}))`
  }
  if (suspends(n.left, 'AwaitExpression')) return `(await (async ($$dv) => ${body})(${right}))`
  return `(($$dv) => ${body})(${right})`
}

/** Whether `node` holds a `type` (await, yield) that belongs to the function around it. */
function suspends(node, type) {
  if (!node || typeof node !== 'object') return false
  if (node.type === type) return true
  if (FUNCTION_NODE.test(node.type)) return false
  return Object.keys(node).some((k) =>
    Array.isArray(node[k]) ? node[k].some((c) => suspends(c, type)) : !!node[k]?.type && suspends(node[k], type))
}

const FUNCTION_NODE = /^(FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/

/** `text` as ONE call argument: `a = (b, 5)` loses its parentheses in the AST, and is two without them. */
const asArgument = (node, text) => (node.type === 'SequenceExpression' ? `(${text})` : text)

const spanOf = (node) => ({ start: node.start, end: node.end })

// `scope` is the local names visible around `node`; a caller handing it a
// component-level node passes none.
export function rewriteAssignments(src, node, ctx, scope = new Set()) {
  const { setters, script } = ctx
  // Early return only if there are NEITHER local setters NOR proxy fire functions.
  // Without proxy fire fns, self-assignments like `themeNew = themeNew` also need rewriting.
  const hasSetters = setters && Object.keys(setters).length > 0
  const hasProxyFire = ctx.proxyFireFns && Object.keys(ctx.proxyFireFns).length > 0
  if (!hasSetters && !hasProxyFire) return src

  const patches = [] // positions relative to full script source
  const srcOffset = node.start

  const walk = (n, sc) => {
    if (!n || typeof n !== 'object') return
    sc = scopeInside(n, sc)
    const setterOf = (name) => (sc.has(name) ? null : setters?.[name] || null)

    if (n.type === 'AssignmentExpression') {
      const left = n.left
      if (isSelfAssignment(n) && !sc.has(left.name)) {
        const replacement = selfAssignmentWrite(left.name, setters, ctx.proxyFireFns)
        if (replacement) {
          patches.push({ start: n.start, end: n.end, replacement })
          return
        }
      }
      if (left.type === 'Identifier' && setterOf(left.name)) {
        const setter = setterOf(left.name)
        const op = n.operator
        // Recursively rewrite ASSIGNMENTS on the right-hand side before building
        // our replacement. This handles nested ones inside callbacks:
        //   _interval = setInterval(() => { time = ... })
        // Without it, the outer replacement would capture the un-rewritten
        // inner `time = ...`.
        //
        // Identifiers are deliberately NOT rewritten here. Doing so meant
        // handing `rewriteExpr` the right-hand side sliced out ON ITS OWN, so
        // the enclosing function body — and every `let`/`const` declared in it
        // — was absent from the text being walked, and a local shadowing a
        // derived was rewritten as a read of the derived: valid JavaScript, no
        // warning, wrong value (`FJS-465`). Every caller of this function
        // applies `rewriteExpr` to the whole statement afterwards, where the
        // scope is visible and `collectBlockDeclared` already gets it right.
        const rightRawOriginal = script.source.slice(n.right.start, n.right.end)
        // Build a fake node spanning just the right side for recursive rewriting
        const rightRw = rewriteAssignments(rightRawOriginal, n.right, ctx, sc)
        let replacement
        if (op === '=') {
          replacement = `${setter}(${asArgument(n.right, rightRw)})`
        } else {
          const base = op.slice(0, -1) // strip trailing =
          const sigName = `$$sig_${left.name}`
          replacement = `${setter}($$runtime.get(${sigName}) ${base} (${rightRw}))`
        }
        patches.push({ start: n.start, end: n.end, replacement })
        return // don't descend — right side already handled above
      }

      // Destructuring assignment: `[a, b] = [b, a]`, `({x: a} = o)`.
      //
      // The branches above only recognize a bare Identifier on the left, so a
      // pattern fell through to the generic descent and its targets were
      // rewritten as READS — `[$$runtime.get($$sig_a), …] = …`, which does not
      // parse. Clean compile, module dead on load; the kit's DatePicker used
      // the swap idiom and threw before it rendered anything.
      if (
        n.operator === '=' &&
        (n.left.type === 'ArrayPattern' || n.left.type === 'ObjectPattern')
      ) {
        const replacement = rewritePatternAssignment(n, {
          source:    script.source,
          setterFor: setterOf,
          // Reads are left alone here for the reason the right-hand side above is.
          rewriteSub: (sub) => rewriteAssignments(script.source.slice(sub.start, sub.end), sub, ctx, sc)
        })
        if (replacement) {
          patches.push({ start: n.start, end: n.end, replacement })
          return
        }
      }
    }

    // `for (cur of xs)` writes `cur` on each pass, and a setter call is no loop
    // target: the pass goes into a temp and the body opens with the write.
    if ((n.type === 'ForOfStatement' || n.type === 'ForInStatement') &&
        n.left.type !== 'VariableDeclaration' && assignedNames(n.left).some(setterOf)) {
      const item = `$$pass_${n.start}`
      const write = n.left.type === 'Identifier'
        ? `${setterOf(n.left.name)}(${item})`
        : rewritePatternAssignment({ left: n.left, right: { type: 'Identifier', pass: item } }, {
            source:     script.source,
            setterFor:  setterOf,
            rewriteSub: (sub) => sub.pass ??
              rewriteAssignments(script.source.slice(sub.start, sub.end), sub, ctx, sc)
          })
      if (write) {
        patches.push({ start: n.left.start, end: n.left.end, replacement: `const ${item}` })
        walk(n.right, sc)
        // After the body's own patches: one at the same offset belongs behind this.
        walk(n.body, sc)
        const { start, end } = n.body
        if (n.body.type === 'BlockStatement') {
          patches.push({ start: start + 1, end: start + 1, replacement: ` ${write};` })
        } else {
          patches.push({ start: end, end, replacement: ' }' })
          patches.push({ start, end: start, replacement: `{ ${write}; ` })
        }
        return
      }
    }

    if (n.type === 'UpdateExpression') {
      const arg = n.argument
      if (arg.type === 'Identifier' && setterOf(arg.name)) {
        patches.push({ start: n.start, end: n.end, replacement: updateExpr(n, setterOf(arg.name), arg.name) })
        return
      }
    }

    for (const k of Object.keys(n)) {
      if (k === 'start' || k === 'end' || k === 'type' || k === 'raw') continue
      const v = n[k]
      if (Array.isArray(v))
        v.forEach((item) => {
          if (item?.type) walk(item, sc)
        })
      else if (v?.type) walk(v, sc)
    }
  }

  walk(node, scope)
  if (!patches.length) return src

  // Convert absolute script positions → src-relative positions, then patch.
  patches.sort((a, b) => b.start - a.start)
  let result = src
  for (const p of patches) {
    const s = p.start - srcOffset
    const e = p.end - srcOffset
    result = result.slice(0, s) + p.replacement + writeEnd(src, e) + result.slice(e)
  }
  return result
}

// ─── 2. xNODE IR ──────────────────────────────────────────────────────────────

let _current_context = null
export const get_context = (check) => {
  if (check !== false) assert(_current_context, 'Out of context')
  return _current_context
}
export const use_context = (ctx, fn) => {
  const prev = _current_context
  try {
    _current_context = ctx
    return fn.call(ctx)
  } finally {
    _current_context = prev
  }
}

class Indent {
  constructor(v = 0) {
    this.$indent = v
  }
}

class xWriter {
  constructor(node) {
    this.indent = 0
    this.write = (...args) => {
      for (const a of args) {
        if (a === true) node.$result.push(new Indent(this.indent))
        else node.$result.push(a)
      }
    }
    this.writeLine = (s) => this.write(true, s)
    this.add = (n) => {
      if (n === null) return
      assert(n instanceof xNode, 'xWriter.add: not an xNode')
      assert(!n.$inserted, 'xWriter.add: already inserted')
      node.$result.push({ node: n, indent: this.indent })
      n.$inserted = true
    }
    this.isEmpty = (n) => {
      if (n == null) return true
      assert(n.$done, 'isEmpty: node not built')
      return !n.$result.some((r) => {
        if (typeof r === 'string') return true
        if (r?.node instanceof xNode) return !this.isEmpty(r.node)
        if (r instanceof Indent) return true
        return false
      })
    }
  }
}

export function xBuild(node, option = {}) {
  let pending, trace, active
  const resolve = (n) => {
    if (n.__resolving) return
    n.__resolving = true
    active = n
    resolveDependencies(n, { check: true })
    if (!n.$done) {
      let ready = true
      n.$wait?.forEach((i) => {
        if (!i || i.$done) return
        resolve(i)
        if (i.$done) return
        ready = false
        trace.push(`${n.$type} -> ${i.$type}`)
      })
      if (ready) {
        const w = new xWriter(n)
        n.$handler(w, n)
        n.$done = true
      }
    }
    if (n.$done)
      n.$result.forEach((r) => {
        if (r?.node instanceof xNode) resolve(r.node)
      })
    else pending++
    n.__resolving = false
  }
  let depth
  for (depth = 10; depth > 0; depth--) {
    pending = 0
    trace = []
    try {
      resolve(node)
    } catch (e) {
      if (active) console.log('# Error node', active)
      throw e
    }
    if (!pending) break
  }
  if (!depth) {
    option.warning?.('(i) Circular dependency:\n' + trace.map((s) => ` * ${s}`).join('\n'))
    throw new Error('xNode: Circular dependency')
  }
  const result = []
  const asm = (n, baseIndent) => {
    if (!n.$done) throw new Error('node not resolved: ' + n.$type)
    n.$result.forEach((r) => {
      if (typeof r === 'string') result.push(r)
      else if (r?.node instanceof xNode) asm(r.node, r.indent + baseIndent)
      else if (r instanceof Indent) {
        r.$indent += baseIndent
        result.push(r)
      }
    })
  }
  asm(node, 0)
  for (let i = 0; i < result.length; i++) {
    if (!(result[i] instanceof Indent)) continue
    const next = result[i + 1]
    if (next instanceof Indent) {
      result[i] = ''
      continue
    }
    result[i] = '\n' + '  '.repeat(result[i].$indent)
  }
  return result.join('')
}

const _noop_handler = () => {}

export function xNode(type, ...args) {
  if (!(this instanceof xNode)) return new xNode(type, ...args)
  let data, handler
  if (args.length === 2) {
    ;[data, handler] = args
  } else if (typeof args[0] === 'function') {
    handler = args[0]
    data = {}
  } else {
    data = args[0] || {}
  }
  Object.assign(this, data)
  this.$type = type
  this.$handler = handler || _noop_handler
  this.$done = false
  this.$inserted = false
  this.$result = []
  // Typed, or tsc reads this function as a class (it assigns this.value) and
  // the declaration emit fails on the private name.
  /** @type {(value?: any) => void} */
  this.$setValue = function (value = true) {
    assert(!this.$done, 'setValue on resolved node')
    if (typeof value === 'object') Object.assign(this, value)
    else this.value = value
  }
  get_context(false) && resolveDependencies(this)
  return this
}

export const resolveDependencies = (node, option) => {
  if (node.$wait) {
    node.$wait = node.$wait.map((n) => {
      if (typeof n === 'string') {
        const ctx = get_context()
        if (ctx.glob[n]) n = ctx.glob[n]
        else if (option?.check) throw new Error(`Wrong dependency '${n}'`)
      }
      return n
    })
  }
  if (node.$hold) {
    node.$hold = node.$hold.map((n) => {
      if (typeof n === 'string') {
        const ctx = get_context()
        if (ctx.glob[n]) n = ctx.glob[n]
        else if (option?.check) throw new Error(`Wrong dependency '${n}'`)
        else return n
      }
      if (!n.$wait) n.$wait = []
      if (!n.$wait.includes(node)) {
        assert(!n.$done, 'Attempt to add dependency, but node is already resolved')
        n.$wait.push(node)
      }
      return n
    })
  }
}

xNode.raw = (value) =>
  xNode('raw', { value }, (ctx, n) => {
    ctx.write(true, n.value)
  })

xNode.block = (data = {}) =>
  xNode(
    'block',
    {
      body: [],
      push(child) {
        assert(arguments.length === 1)
        if (typeof child === 'string') child = xNode.raw(child)
        this.body.push(child)
      },
      unshift(child) {
        assert(arguments.length === 1)
        if (typeof child === 'string') child = xNode.raw(child)
        this.body.unshift(child)
      },
      ...data
    },
    (ctx, node) => {
      if (node.scope) {
        ctx.writeLine('{')
        ctx.indent++
      }
      node.body.forEach((n) => {
        if (n == null) return
        if (typeof n === 'string') {
          if (n) ctx.writeLine(n)
        } else ctx.add(n)
      })
      if (node.scope) {
        ctx.indent--
        ctx.writeLine('}')
      }
    }
  )

xNode.baseNode = (type, data, handler) =>
  xNode(
    type,
    {
      bindName() {
        // `$$el`, not `el`: every identifier the compiler generates carries the
        // `$$` sigil, which is what lets the refusal be a prefix rule rather
        // than a list. `el0` was the one that did not, and a script declaring
        // it emitted a duplicate binding the compile said nothing about.
        if (!this._boundName) this._boundName = `$$el${get_context().uniqIndex++}`
        return this._boundName
      },
      ...data
    },
    handler
  )

xNode.node = (data) =>
  xNode.baseNode(
    'node',
    {
      children: [],
      attributes: [],
      class: new Set(),
      voidTag: false,
      getLast() {
        return last(this.children)
      },
      push(n) {
        if (typeof n === 'string') {
          const p = last(this.children)
          if (p && p.$type === 'node:text') {
            p.value += n
            return p
          }
          n = xNode.baseNode('node:text', { value: n }, (ctx, node) => {
            ctx.write(node.value)
          })
        }
        assert(n instanceof xNode)
        this.children.push(n)
        return n
      },
      ...data
    },
    (ctx, node) => {
      if (node.inline) {
        node.children.forEach((n) => ctx.add(n))
        return
      }
      assert(node.name, 'No node name')
      ctx.write(`<${node.name}`)
      node.attributes.forEach((p) => {
        if (p.name === 'class') {
          if (p.value) p.value.split(/\s+/).filter(Boolean).forEach((c) => node.class.add(c))
          return
        }
        if (p.value) ctx.write(` ${p.name}="${attrValue(p.value)}"`)
        else ctx.write(` ${p.name}`)
      })
      // Every element in a component that has styles carries the scope class,
      // not just the ones that already had a `class` attribute.
      //
      // Scoping now appends `.hash` to the rightmost compound selector, so the
      // class has to be present on whatever the selector's subject is — and
      // that is routinely an element the author never gave a class to
      // (`button { … }` over `<button>`). Gating on `node.class.size` meant
      // those rules matched nothing at all.
      const _css = get_context().css
      if (node.class.size || _css?.active?.())
        ctx.add(_css.resolveAsNode(node.class, [' class="', '"']))
      if (node.children.length) {
        ctx.write('>')
        node.children.forEach((n) => ctx.add(n))
        ctx.write(`</${node.name}>`)
      } else {
        ctx.write(node.voidTag ? '/>' : `></${node.name}>`)
      }
    }
  )

xNode.nodeComment = (data) =>
  xNode.baseNode('node:comment', data, (ctx, node) => {
    const { debug, debugLabel } = get_context().config
    // `$` marks it as Mesa's. The static renderer strips the anchors it finds
    // and cannot otherwise tell one from a comment an author wrote into
    // `{@html}` — both are Comment nodes with space-padded data, and the
    // author's was the one being deleted (`FJS-906`).
    // `value` is what the anchor anchors; an anchor made for a pending label
    // has no block of its own to name.
    if (debug && debugLabel) ctx.write(`<!--$ ${node.value ?? 'anchor'} -->`)
    else ctx.write('<!---->')
  })

xNode.template = (data) =>
  xNode('template', data, (ctx, node) => {
    const { config } = get_context()
    let template = xBuild(node.body, { warning: config.warning })
    let convert,
      cloneNode = node.cloneNode
    if (node.svg) {
      convert = '$$runtime.svgToFragment'
      cloneNode = false
    } else if (!template.match(/[<>]/) && !node.requireFragment) {
      convert = '$$runtime.createTextNode'
      cloneNode = false
      if (!node.raw) template = htmlEntitiesToText(template)
    } else {
      convert = config.hideLabel ? '$$runtime.htmlToFragmentClean' : '$$runtime.htmlToFragment'
      // An author's own `<>` is only ever in an attribute value.
      template = template.replace(/<>/g, '&lt;>').replace(/<!---->/g, '<>')
    }
    if (node.raw) {
      ctx.write(Q(template))
      return
    }
    const opt = (cloneNode ? 1 : 0) + (node.requireFragment ? 2 : 0)
    const optStr = opt ? `, ${opt}` : ''
    if (node.inline) {
      ctx.write(`${convert}(\`${Q(template)}\`${optStr})`)
    } else {
      assert(node.name)
      ctx.write(true, `const ${node.name} = ${convert}(\`${Q(template)}\`${optStr});`)
    }
  })

// ─── 3. PARSER ────────────────────────────────────────────────────────────────

class Reader {
  constructor(src) {
    // biome-ignore lint/correctness/noConstructorReturn: the constructor deliberately answers a different object
    if (src instanceof Reader) return src
    this.index = 0
    this.source = src
  }
  read(pattern) {
    assert(!this.end(), 'EOF')
    if (pattern == null) return this.source[this.index++]
    if (pattern instanceof RegExp) {
      assert(pattern.source[0] === '^')
      const rx = this.source.substring(this.index).match(pattern)
      // The offset is the one fact this failure always has and never used to
      // carry: `Wrong syntax at:` quoted thirty raw bytes, newlines included,
      // and named no line, so the author was handed a fragment to search for.
      // `parseHTML` reads one Reader over the whole source — `new Reader(r)`
      // returns `r` — so the index here is absolute and `posOf` can place it.
      if (!rx || rx.index !== 0) {
        const line = this.source.slice(this.index).split('\n')[0].slice(0, 40)
        throw parseError(`Wrong syntax at: ${line}`, this.index)
      }
      this.index += rx[0].length
      return rx[rx.length - 1]
    }
    throw new Error('Not implemented')
  }
  probe(pattern) {
    if (pattern instanceof RegExp) {
      assert(pattern.source[0] === '^')
      const r = this.source.substring(this.index).match(pattern)
      return r ? r[0] : null
    }
    return this.source.startsWith(pattern, this.index) ? pattern : null
  }
  probeQuote() {
    const a = this.source[this.index]
    return a === '"' || a === "'" || a === '`'
  }
  readIf(pattern) {
    const r = this.probe(pattern)
    if (r != null) this.index += r.length
    return r
  }
  end() {
    return this.index >= this.source.length
  }
  skip() {
    while (!this.end() && /\s/.test(this.source[this.index])) this.index++
  }
  readString() {
    const start = this.index
    const q = this.read()
    assert(q === '"' || q === '`' || q === "'", 'Expected a quoted value')
    let a = null,
      result = q,
      depth = 0
    while (true) {
      // Running off the end here means the closing quote is missing. `read()`
      // says `EOF`, which names neither the string nor where it opened.
      if (this.end()) throw parseError(
        `Unterminated ${q} string, starting at: ` + this.source.substr(start, 30), start)
      a = this.read()
      result += a
      // HTML has no escape: `title="C:\dir\"` ends at that quote. An expression has.
      if (a === '{') depth++
      else if (a === '}' && depth) depth--
      else if (a === '\\' && depth && !this.end()) result += this.read()
      else if (a === q) break
    }
    return result
  }
  readAttribute() {
    let name = ''
    let depth = 0  // paren depth — chars inside (...) are part of the name regardless
    let braces = 0
    const start = this.index
    while (!this.end()) {
      const a = this.source[this.index]
      if (a === '(') depth++
      else if (a === ')') {
        if (depth > 0) { depth--; name += a; this.index++; continue }
      }
      if (depth === 0 && '=/>\t\n\v\f\r '.includes(a)) break
      if (a === '{') braces++
      else if (a === '}' && braces > 0) braces--
      // `style:padding"6rem"` is `style:padding="6rem"` with its `=` deleted; as
      // a name it reaches the output as `'padding"6rem'` and acorn refuses the module.
      if (depth === 0 && braces === 0 && (a === '"' || a === "'" || a === '`')) {
        throw parseError(`Syntax error: attribute name ${JSON.stringify(name + a)} holds a quote -- is an \`=\` missing?`, start)
      }
      name += a
      this.index++
    }
    if (!name) throw parseError(
      `Syntax error: empty attribute name at '${this.source.substr(start, 20)}'`, start)
    return name
  }
  sub(start, end) {
    return this.source.substring(start, end ?? this.index)
  }
}

export function parseHTML(source) {
  const reader = new Reader(source)
  const _parseErrors = []   // parse-time errors collected without throwing
  let svgDepth = 0

  const readScriptJS = () => {
    // `let a = 1 // count</script>` ends the script inside a comment, and a
    // comment may also only MENTION the tag. The second is the ordinary one, so
    // the tag closes the script only when the script has no other end.
    let cut = false
    let mentioned = false
    class ScriptParser extends acorn.Parser {
      readToken_lt_gt(code) {
        if (this.input.slice(this.pos, this.pos + 9) === '</script>')
          return this.finishToken(acorn.tokTypes.eof)
        return super.readToken_lt_gt(code)
      }
      skipLineComment(startSkip) {
        const from = this.pos
        super.skipLineComment(startSkip)
        const at = this.input.indexOf('</script>', from)
        if (at === -1 || at >= this.pos) return
        if (cut) this.pos = at
        else mentioned = true
      }
      scan() {
        this.nextToken()
        while (this.type !== acorn.tokTypes.eof) this.parseStatement(null, true, null)
        return this.end
      }
    }
    const start = reader.index
    const scan = () => {
      const end = new ScriptParser({ ecmaVersion: 'latest', sourceType: 'module' }, reader.source, start).scan()
      if (mentioned && !cut && !reader.source.startsWith('</script>', end)) throw new Error('no close tag')
      return end
    }
    let end
    try {
      try { end = scan() } catch (e) {
        if (!mentioned) throw e
        cut = true
        try { end = scan() } catch { throw e }
      }
    } catch (e) {
      // acorn names a position and nothing else, and the position is inside a
      // file whose author has no reason to think the compiler was reading
      // JavaScript at that offset at all. The offsets are already absolute
      // into the source — the parser is constructed at `start` — so what is
      // missing is only which block failed.
      const err = new Error(`<script> does not parse — ${e.message}`)
      err.loc = e.loc
      err.pos = e.pos
      throw err
    }
    reader.index = end + 9
    return reader.sub(start, end)
  }

  const go = (parent, push) => {
    let textNode = null
    if (!push) push = (n) => parent.body.push(n)
    const addText = (v) => {
      // `start` is where the run of text began. A text node is the only node
      // kind that carried no offset, and an interpolation inside one is what a
      // source map has to point at.
      if (!textNode) textNode = { type: 'text', value: '', start: reader.index - String(v ?? '').length }
      textNode.value += v
    }
    const flushText = () => {
      if (!textNode) return
      push(textNode)
      textNode = null
    }

    while (!reader.end()) {
      if (reader.probe('<') && reader.probe(/^<[a-zA-Z/!?]/)) {
        flushText()
        if (reader.probe('<!--')) {
          push({ type: 'comment', content: reader.read(/^<!--.*?-->/s) })
          continue
        }
        if (reader.probe('<![CDATA[')) {
          // Recognized only so the refusal can name it. Left to the generic
          // reader failure it read `Wrong syntax at: ![CDATA[ x < y ]]>` —
          // thirty raw bytes and no line — a fragment to search for rather than
          // a diagnostic (`FJS-882`). It arrives by copy-paste, out of an SVG
          // an exporter wrote, so the message has to say what to do with the
          // paste rather than only that it is wrong.
          throw parseError(
            `<![CDATA[ … ]]> is not supported. It is legal in XML, and in HTML inside ` +
            `an <svg> or <math> subtree, and a Mesa template is neither — it is markup ` +
            `in which '{' is an operator. Keep the content and drop the wrapper: write ` +
            `'<' as '&lt;', '&' as '&amp;', and a literal brace as '&lbrace;'.`,
            reader.index
          )
        }
        if (reader.readIf('</')) {
          const closeStart = reader.index - 2
          const written = reader.read(/^([^>]*)>/).trim()
          // The comparison is on the half before the colon — `<mesa:window>`
          // opens a node named `mesa` — but the message quotes what the author
          // wrote, or it names a tag that is in no file.
          const name = written.split(':')[0]
          // The close tag is almost never the problem — an unclosed {#if} or a
          // forgotten </span> higher up is, and this is where it surfaces. So
          // the message names the construct still OPEN, which is the line to go
          // to. It used to name the tag it wanted, and interpolated `undefined`
          // whenever the open construct was a block or the root.
          //
          // An empty name (`</>`, `</:x>`) is a mismatch too. No tag opens without a
          // name, and at the root letting it through ended the parse there and
          // dropped the rest of the file with nothing said.
          if (name !== parent.name) {
            // Two lines are involved and the author needs the OTHER one. The
            // close tag is where the parse failed, so that is the position the
            // error carries; the line to GO to is where the still-open
            // construct was opened, and that one is only reachable if the
            // message says it. Reported as a mismatch on a line they wrote
            // correctly was the whole complaint (`FJS-882`).
            const openedAt = get_context()?.posOf?.(parent.start)
            // The extra sentence is for one case only: the author wrote valid
            // HTML. Saying it on every mismatch would put a paragraph about end
            // tags under an unclosed `{#if}`, which is noise at the moment
            // somebody is reading carefully.
            const optional = parent.type === 'node' && OPTIONAL_END_TAG.has(parent.name)
            throw parseError(
              `</${written}> closes nothing here — ${describeNode(parent)} is still open` +
              `${openedAt ? `, opened at ${openedAt}` : ''}. Close it first.` +
              (optional
                ? ` HTML lets you omit </${parent.name}>; Mesa does not — it closes no element for you.`
                : ''),
              closeStart
            )
          }
          return
        }
        const tag = readTag(reader)
        // A dotted tag is only meaningful as a namespaced component, and the
        // capital is what makes it one. Lowercase, it emits an element the
        // browser has never heard of and the author is sent to the close tag.
        if (tag.name.includes('.') && !/^[A-Z]/.test(tag.name)) {
          _parseErrors.push({
            message: `<${tag.name}> is not a component — a namespaced component name ` +
              `must be capitalized (<${tag.name[0].toUpperCase()}${tag.name.slice(1)} />).`,
            pos: tag.start
          })
        }
        push(tag)
        if (tag.name === 'script') {
          let isJS = true
          let isModule = false
          for (const a of tag.attributes) {
            if (['lang', 'language', 'type'].includes(a.name)) {
              isJS = !a.value || a.value.includes('javascript') || a.value.includes('ecmascript')
            }
            if (a.name === 'module' || (a.name === 'context' && a.value === 'module')) {
              isModule = true
            }
          }
          tag.type = isModule ? 'script-module' : 'script'
          tag.content = isJS ? readScriptJS() : reader.read(/^(.*?)<\/script>/s)
          continue
        }
        if (tag.name === 'style') {
          tag.type = 'style'
          tag.content = reader.read(/^(.*?)<\/style>/s)
          continue
        }
        if (tag.name === 'template') {
          throw parseError(
            '<template> is not supported — nothing would be rendered for it or its content. ' +
            'Write the content without the wrapper, inside {#if} or {#each} as needed, or ' +
            'use {#snippet name()} and {@render name()} for a reusable piece.', tag.start)
        }
        tag.classes = new Set()
        if (tag.closedTag) continue
        tag.body = []
        try {
          if (tag.name === 'svg') svgDepth++
          go(tag)
          if (tag.name === 'svg') svgDepth--
        } catch (caught) {
          const e = typeof caught === 'string' ? new Error(caught) : caught
          if (!e.details) e.details = tag.openTag
          throw e
        }
        // A browser reads these as text, so a block's comment anchor would show
        // as `<!---->` and the block would never mount. An SVG <title> is not one.
        if (tag.name === 'textarea' || (tag.name === 'title' && !svgDepth)) {
          const bad = tag.body.find((n) => n.type !== 'text' && n.type !== 'comment')
          if (bad) throw parseError(
            `<${tag.name}> holds text only, so ${describeNode(bad)} cannot go inside it. ` +
            `Write one expression, {cond ? 'a' : 'b'}, or put the block around the <${tag.name}>.`,
            bad.start ?? tag.start)
        }
        continue
      }

      if (reader.probe('{')) {
        if (reader.probe(/^\{(?:[#:@*]|\/(?![/*]))/)) {
          const bindStart = reader.index
          const bind = parseBinding(reader)
          if (bind.value[0] !== '*') flushText()
          if (bind.value[0] === '*') {
            addText(bind.raw)
            continue
          }
          // `{#if` may be followed by any white space; one length, so offsets hold.
          const v = bind.value.replace(/^([#:@]\w+)\s/, '$1 ').replace(/^#virtual\s+each\s/, '#virtual each ')
          // An {#await} head is checked below, after its one-line form is named.
          if (!v.startsWith('#await ')) assertBlockHead(v, bindStart)
          if (v.match(/^@\w+/)) {
            if (v.startsWith('@attach')) {
              const expr = v.slice(7).trim()
              _parseErrors.push({
                message: `{@attach} is an element directive — it cannot appear in text content. ` +
                  `Place it on an element instead: <div {@attach ${expr}}>…</div>`,
                pos: bindStart
              })
            }
            push({ type: 'systag', value: v, start: bindStart })
            continue
          }
          if (v.startsWith('#virtual each ')) {
            // {#virtual each arr as item (key)} — windowed virtual list
            const tag = { type: 'virtual-each', value: v.replace('#virtual ', '#'), mainBlock: [], start: bindStart }
            push(tag)
            go(tag, (n) => tag.mainBlock.push(n))
            continue
          }
          if (v === '/virtual') {
            assertAt(parent.type === 'virtual-each',
              `{/virtual} closes nothing — the open construct is ${describeNode(parent)}.`, bindStart)
            return
          }
          if (v.startsWith('#each ')) {
            const tag = { type: 'each', value: v, mainBlock: [], start: bindStart }
            push(tag)
            go(tag, (n) => tag.mainBlock.push(n))
            continue
          }
          if (v === ':else' && parent.type === 'each') {
            assertAt(!parent.elseBlock,
              `A second {:else} in ${describeNode(parent)}. A block has one else branch — ` +
              `the earlier one would be silently discarded.`, bindStart)
            parent.elseBlock = []
            return go(parent, (n) => parent.elseBlock.push(n))
          }
          if (v === '/each') {
            assertAt(parent.type === 'each',
              `{/each} closes nothing — the open construct is ${describeNode(parent)}.`, bindStart)
            return
          }
          if (v.startsWith('#if ')) {
            const tag = { type: 'if', parts: [{ value: v, body: [] }], start: bindStart }
            push(tag)
            go(tag, (n) => tag.parts[0].body.push(n))
            continue
          }
          if (v.startsWith('#key ')) {
            const tag = { type: 'key', value: v, body: [], start: bindStart }
            push(tag)
            go(tag, (n) => tag.body.push(n))
            continue
          }
          if (v === '/key') {
            assertAt(parent.type === 'key',
              `{/key} closes nothing — the open construct is ${describeNode(parent)}.`, bindStart)
            return
          }
          if (v.startsWith('#snippet ')) {
            const rx = v.match(/^#snippet\s+(\w+)\s*\(([^)]*)\)/)
            assert(rx, `Invalid #snippet syntax: ${v}`)
            const tag = { type: 'snippet', name: rx[1], rawArgs: rx[2].trim(), body: [], start: bindStart }
            push(tag)
            go(tag, (n) => tag.body.push(n))
            continue
          }
          if (v === '/snippet') {
            assertAt(parent.type === 'snippet',
              `{/snippet} closes nothing — the open construct is ${describeNode(parent)}.`, bindStart)
            return
          }
          if (v.match(/^:elif\s|^:else\s+if\s/)) {
            assertAt(parent.type === 'if',
              `{${v}} outside {#if} — it is inside ${describeNode(parent)}.`, bindStart)
            // Accepted and REORDERED before this: the branch was appended after
            // the else, and the selector the runtime calls came out with an
            // empty body, so the block could never choose a branch at all.
            assertAt(!parent.elsePart,
              `{${v}} after {:else}. The else branch is the last one — a condition ` +
              `cannot be tested after it.`, bindStart)
            const part = { value: v, body: [] }
            parent.parts.push(part)
            return go(parent, (n) => part.body.push(n))
          }
          if (v === ':else') {
            assertAt(parent.type === 'if',
              `{:else} outside {#if} — it is inside ${describeNode(parent)}.`, bindStart)
            assertAt(!parent.elsePart,
              'A second {:else} in {#if}. A block has one else branch — the earlier ' +
              'one would be silently discarded.', bindStart)
            parent.elsePart = []
            return go(parent, (n) => parent.elsePart.push(n))
          }
          if (v === '/if') {
            assertAt(parent.type === 'if',
              `{/if} closes nothing — the open construct is ${describeNode(parent)}.`, bindStart)
            return
          }
          if (v.startsWith('#await ')) {
            // `then`/`catch` is never a JS operator, so an expression holding one as a word
            // is the Svelte one-line form, which would be emitted verbatim and not parse.
            const short = v.slice(7).match(/(?:^|[\s)\]}])(then|catch)\b(?![\s]*[:(=.])/)
            assertAt(!short,
              `{${v}} — the one-line \`${short?.[1]}\` form is not supported. Write ` +
              `{#await p}…{:${short?.[1]} v}…{/await}.`, bindStart)
            assertBlockHead(v, bindStart)
            const tag = { type: 'await', value: v, parts: { main: [] }, start: bindStart }
            push(tag)
            go(tag, (n) => tag.parts.main.push(n))
            continue
          }
          if (v.match(/^:then( |$)/)) {
            assertAt(parent.type === 'await',
              `{${v}} outside {#await} — it is inside ${describeNode(parent)}.`, bindStart)
            assertAt(!parent.parts.then,
              'A second {:then} in {#await}. A block has one then branch — the earlier ' +
              'one would be silently discarded.', bindStart)
            // biome-ignore lint/suspicious/noThenProperty: a `then` here is a field of the data, not a thenable
            parent.parts.then = []
            parent.parts.thenValue = v
            return go(parent, (n) => parent.parts.then.push(n))
          }
          if (v.match(/^:catch( |$)/)) {
            assertAt(parent.type === 'await',
              `{${v}} outside {#await} — it is inside ${describeNode(parent)}.`, bindStart)
            assertAt(!parent.parts.catch,
              'A second {:catch} in {#await}. A block has one catch branch — the earlier ' +
              'one would be silently discarded.', bindStart)
            parent.parts.catch = []
            parent.parts.catchValue = v
            return go(parent, (n) => parent.parts.catch.push(n))
          }
          if (v === '/await') {
            assertAt(parent.type === 'await',
              `{/await} closes nothing — the open construct is ${describeNode(parent)}.`, bindStart)
            return
          }
          if (v.startsWith('#fragment:')) {
            const tag = { type: 'fragment', value: v, body: [], start: bindStart }
            push(tag)
            go(tag)
            continue
          }
          if (v === '/fragment') {
            assertAt(parent.type === 'fragment',
              `{/fragment} closes nothing — the open construct is ${describeNode(parent)}.`, bindStart)
            return
          }
          if (v.match(/^#[\w\-]+/)) throw parseError(
            `Unknown block {${v}}. The blocks are {#if}, {#each}, {#virtual each}, {#key}, ` +
            `{#await} and {#snippet}.`, bindStart)
          assertAt(!v.match(/^\/[\w\-]+/),
            `{${v}} closes nothing — the open construct is ${describeNode(parent)}.`, bindStart)
          throw parseError('Unknown binding: ' + v, bindStart)
        }
        addText(parseBinding(reader).raw)
        continue
      }
      // A `<3` or `<=` is text. Written as an entity, so no HTML parser
      // downstream reads it as a tag.
      addText(reader.probe(/^<[^\s]/) ? (reader.read(), '&lt;') : reader.read())
    }
    flushText()
    // `Unexpected EOF` alone named nothing. What the author needs is which
    // construct is still open and where they opened it.
    if (parent.type !== 'root') {
      const optional = parent.type === 'node' && OPTIONAL_END_TAG.has(parent.name)
      throw parseError(
        `Unexpected EOF: ${describeNode(parent)} is never closed.` +
        (optional
          ? ` HTML lets you omit </${parent.name}>; Mesa does not — it closes no element for you.`
          : ''),
        parent.start
      )
    }
  }

  const root = { type: 'root', body: [] }
  go(root)
  root._parseErrors = _parseErrors
  return root
}

// A model writing Mesa reaches for Svelte, and these compiled clean: a
// `<svelte:window>` rendered as a literal element and `transition:fade` as an
// inert attribute, with nothing said. Each is refused by name with the Mesa
// spelling, so the next attempt is the right one.
function svelteElementRefusal(arg) {
  const instead = {
    self: `import this component from its own file and render it by name — inside Tree.mesa, import Tree from './Tree.mesa' and write <Tree />.`,
    component: `import each component and choose between them with {#if}.`,
    fragment: `put the content straight inside the component tag, or in an element with slot="name".`,
    options: `Mesa has no component options; remove it.`,
  }[arg]
  const mesa = MESA_ELEMENTS.includes(arg) ? `Write <mesa:${arg}>.` : null
  return `<svelte:${arg ?? ''}> is Svelte, not Mesa. ` +
    (mesa ?? (instead ? instead[0].toUpperCase() + instead.slice(1) : `Mesa's elements are ${MESA_ELEMENTS.map((m) => `<mesa:${m}>`).join(', ')}.`))
}

const MESA_TRANSITIONS = ['fade', 'slide', 'fly']
const mesaTransition = (x) => MESA_TRANSITIONS.includes(x)
  ? `{@attach $.${x}(…)}`
  : `{@attach $.fade(…)}, {@attach $.slide(…)} or {@attach $.fly(…)}`
const SVELTE_DIRECTIVES = {
  transition: mesaTransition,
  in:         mesaTransition,
  out:        mesaTransition,
  animate:    () => `{@attach fn}, and fn(el) animates the element`,
  use:        (x) => `{@attach ${x}}, and ${x}(el) receives the element`,
}

const VUE_DIRECTIVES = {
  'if':      (v) => `{#if ${v || 'expr'}}…{/if} around the element`,
  'else-if': (v) => `{:else if ${v || 'expr'}} inside the {#if} block`,
  'else':    () => `{:else} inside the {#if} block`,
  'for':     () => `{#each items as item (item.id)}…{/each} around the element`,
  'show':    (v) => `hidden={!(${v || 'expr'})}`,
  'model':   (v) => `bind:value={${v || 'name'}}`,
  'html':    (v) => `{@html ${v || 'expr'}} inside the element`,
  'text':    (v) => `{${v || 'expr'}} inside the element`,
  'bind':    (v, arg) => `${arg || 'name'}={${v || 'expr'}}`,
  'on':      (v, arg) => `on${arg || 'click'}={${v || 'handler'}}`,
  'slot':    (v, arg) => `slot="${arg || 'name'}" on the content`,
}

// React's spelling of a DOM attribute; on an element it renders as an
// attribute the browser ignores.
const REACT_ATTRIBUTES = { className: 'class', htmlFor: 'for' }

/**
 * An attribute another framework spells, refused by name with Mesa's spelling.
 * Each compiled clean and did nothing — `transition:fade` and `v-if` rendered
 * as inert attributes — or failed with a message naming neither framework.
 * `tag` is the element's name; a component's props are its own business, so
 * React's spellings are refused on an HTML element only.
 */
function foreignAttributeRefusal(tag, a, elArg) {
  const name = a?.name ?? ''
  const value = typeof a?.value === 'string' ? a.value.replace(/^\{|\}$/g, '').trim() : ''
  const svelte = /^(transition|in|out|animate|use):([\w$.-]+)/.exec(name)
  if (svelte) {
    return `'${name}' is a Svelte directive, and Mesa would render it as an attribute ` +
      `that does nothing. Inside the tag, write ${SVELTE_DIRECTIVES[svelte[1]](svelte[2])}.`
  }
  // `:attr={x}` is Mesa's short `bind:attr`, and a valueless `:class` wires the
  // parent's class on; only Vue's quoted form is foreign.
  if (name[0] === ':' && a.type === 'text') {
    const prop = name.slice(1)
    return `'${name}="${value}"' is Vue's binding. Write ${prop}={${value || 'expr'}}.`
  }
  const vue = /^v-([a-z-]+)(?::([\w-]+))?/.exec(name)
  if (vue && Object.hasOwn(VUE_DIRECTIVES, vue[1])) {
    return `'${name}' is a Vue directive, and Mesa would render it as an attribute that ` +
      `does nothing. Write ${VUE_DIRECTIVES[vue[1]](value, vue[2])}.`
  }
  const isElement = tag === 'mesa'
    ? ['window', 'document', 'body', 'element'].includes(elArg)
    : /^[a-z]/.test(tag ?? '')
  if (isElement) {
    if (tag === 'mesa') tag = `mesa:${elArg}`
    if (Object.hasOwn(REACT_ATTRIBUTES, name)) {
      return `'${name}' is React's spelling, and on <${tag}> it is an attribute the browser ` +
        `ignores. Write ${REACT_ATTRIBUTES[name]}=.`
    }
    if (/^on[A-Z]/.test(name)) {
      return `'${name}' is React's spelling, and on <${tag}> no listener is attached. ` +
        `Write ${name.toLowerCase()}={…} — the DOM's own lowercase event name.`
    }
  }
  return null
}

function readTag(reader) {
  const start = reader.index
  assertAt(reader.read() === '<', 'Expected a tag starting with <', start)
  // `_`, `$` and `.` are legal in a JavaScript identifier and `.` is how a
  // namespaced component is spelled. The class used to stop at all three and
  // hand the remainder to parseAttributes, so `<Icons.Star />` called `Icons`
  // with a prop named `.Star` and died at render naming a symbol nobody wrote.
  let name = reader.read(/^[\da-zA-Z^\-_$]+(?:\.[\da-zA-Z^\-_$]+)*/)
  let elArg = null
  if (reader.readIf(':')) elArg = reader.read(/^[^\s>/]+/)
  if (name === 'svelte') throw parseError(svelteElementRefusal(elArg), start)
  const attributes = parseAttributes(reader, { closedByTag: true })
  for (const a of attributes) {
    const refusal = foreignAttributeRefusal(name, a, elArg)
    if (refusal) throw parseError(refusal, a.start ?? start)
  }
  let closedTag = false
  if (reader.readIf('/>')) closedTag = true
  else assertAt(reader.readIf('>'),
    `Unterminated <${name}${elArg ? ':' + elArg : ''}> tag — no > was found`, start)
  const voidTags = [
    'area',
    'base',
    'br',
    'col',
    'embed',
    'hr',
    'img',
    'input',
    'link',
    'meta',
    'param',
    'source',
    'track',
    'wbr'
  ]
  if (voidTags.includes(name)) closedTag = true
  return {
    type: 'node',
    name,
    elArg,
    openTag: reader.sub(start),
    start,
    end: reader.index,
    closedTag,
    voidTag: voidTags.includes(name),
    attributes
  }
}

/**
 * Where the `{…}` starting at `start` ends — the offset just past its closing
 * brace. THE ONE OWNER of what delimits a mustache.
 *
 * There were two, and they disagreed about `\`. `parseBinding` grabbed the raw
 * span with one rule and `parseText` re-split the same text with a weaker one,
 * so `{"\""}` was a compile error from a valid expression. Both were also wrong
 * the same way about the rule they did share: testing *the previous character
 * was not a backslash* makes an escaped backslash hide the quote that follows
 * it, and `{"\\"}` ran to EOF.
 */
function scanExpression(source, start) {
  assertAt(source[start] === '{', 'Expected an expression starting with {', start)
  const end = closingBrace(source, start + 1)
  if (end !== -1) return end + 1
  throw parseError(
    'Unterminated {…} expression, starting at: ' + source.substr(start, 30), start)
}

// What a `/` opens a regex after: an operator, an opening bracket, or one of these
// words. After a value it divides.
const REGEX_AFTER = /(?:^|[(,=:[!&|?{};+\-*%^~<>]|(?:^|[^\w$.])(?:return|typeof|case|in|of|delete|void|throw|new|instanceof|else|do|yield|await|as|if|key|html|render))\s*$/

/**
 * The offset of the `}` that closes the JavaScript starting at `from`, or -1.
 * A quote or a brace inside a string, a template, a regex or a comment is text.
 */
export function closingBrace(source, from) {
  let depth = 1
  let i = from
  while (i < source.length) {
    const a = source[i]
    if (a === '"' || a === "'") i = afterString(source, i)
    else if (a === '`') i = afterTemplate(source, i)
    else if (a === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2)
      if (end === -1) return -1
      i = end + 2
    } else if (a === '/' && source[i + 1] === '/') {
      const end = afterLineComment(source, i, depth === 1)
      if (source[end] === '}') return end
      i = end
    } else if (a === '/') i = afterRegex(source, i, from)
    else {
      if (a === '{') depth++
      else if (a === '}' && !--depth) return i
      i++
    }
  }
  return -1
}

function afterString(source, i) {
  const q = source[i++]
  while (i < source.length && source[i] !== q) i += source[i] === '\\' ? 2 : 1
  return i + 1
}

function afterTemplate(source, i) {
  i++
  while (i < source.length && source[i] !== '`') {
    if (source[i] === '\\') i += 2
    else if (source[i] === '$' && source[i + 1] === '{') {
      const end = closingBrace(source, i + 2)
      if (end === -1) return source.length
      i = end + 1
    } else i++
  }
  return i + 1
}

// `{x // note}` on one line still closes at its brace, which JavaScript would not do.
function afterLineComment(source, i, outermost) {
  let open = 0
  while (i < source.length && source[i] !== '\n') {
    if (source[i] === '{') open++
    else if (source[i] === '}') {
      if (open) open--
      else if (outermost) return i
    }
    i++
  }
  return i
}

function afterRegex(source, i, from) {
  // `{/if}` closes a block.
  if (i === from && /^\/\w+\s*\}/.test(source.slice(i, i + 20))) return i + 1
  if (!REGEX_AFTER.test(source.slice(Math.max(from, i - 40), i))) return i + 1
  let inClass = false
  for (let j = i + 1; j < source.length && source[j] !== '\n'; j++) {
    if (source[j] === '\\') j++
    else if (source[j] === '[') inClass = true
    else if (source[j] === ']') inClass = false
    else if (source[j] === '/' && !inClass) return j + 1
  }
  return i + 1      // nothing closes it on this line, so it was no regex
}

// A bare path: an identifier or a member chain, and nothing else. What `{…}`
// means in Markdown prose (FJS-D213) — `.mesa` still takes any expression.
const BARE_PATH = /^[A-Za-z_$][A-Za-z0-9_$]*(?:\??\.[A-Za-z_$][A-Za-z0-9_$]*)*$/

export function parseText(source, options = {}) {
  const pathOnly = options.pathOnly === true
  const parts = []
  let text = ''
  let i = 0
  while (i < source.length) {
    if (source[i] !== '{') {
      text += source[i++]
      continue
    }
    let end
    if (pathOnly) {
      // An unclosed brace in prose is a brace, not a parse failure.
      try { end = scanExpression(source, i) }
      catch (_) { text += source[i++]; continue }
      if (!BARE_PATH.test(source.substring(i + 1, end - 1))) {
        text += source.substring(i, end)
        i = end
        continue
      }
    } else {
      end = scanExpression(source, i)
    }
    if (text) {
      parts.push({ value: text, type: 'text' })
      text = ''
    }
    let exp = source.substring(i + 1, end - 1)
    const js = exp[0] === '*'
    if (js) exp = exp.substring(1)
    exp = trimTrailingComments(exp.trim())
    if (!exp) throw parseError('Empty {} expression in: ' + source, i)
    // A tag where an operand belongs is JSX, which would be emitted verbatim and
    // fail as a syntax error inside compiled output that names neither construct.
    const jsx = exp.replace(/(["'`])(?:\\.|(?!\1)[^\\])*\1/g, '""')
      .match(/(?:^|[(,=?:&|![]|=>|\breturn)\s*<\/?[A-Za-z]/)
    if (jsx) throw parseError(
      `{${exp}} — JSX inside an expression is not supported; markup is not a value. ` +
      'Write {#if cond}<b>…</b>{/if}, or a {#snippet} rendered with {@render}.', i)
    if (!js) assertExpression(exp, i)
    parts.push({ value: exp, type: js ? 'js' : 'exp' })
    i = end
  }
  if (text) parts.push({ value: text, type: 'text' })

  const staticText = !parts.some((p) => p.type === 'exp')
    ? parts.map((p) => (p.type === 'text' ? p.value : '')).join('')
    : null

  const pe = {
    parts,
    staticText,
    binding: parts.length === 1 && parts[0].type === 'exp' ? parts[0].value : null,
    getResult() {
      const result = []
      this.parts.forEach((p) => {
        if (p.type === 'js') return
        if (p.type === 'exp') result.push(p)
        else {
          const l = last(result)
          if (l?.type === 'text') l.value += p.value
          else result.push({ ...p })
        }
      })
      return (
        '`' +
        result.map((p) => (p.type === 'text' ? Q(htmlEntitiesToText(p.value)) : '${' + p.value + '}')).join('') +
        '`'
      )
    }
  }
  pe.result = pe.getResult()
  return pe
}

// A comment after the last token is dropped: an expression is emitted inside a
// call, where `// note` would swallow the closing paren. A head that is only a
// comment is kept, so it is still refused by name.
function trimTrailingComments(js) {
  let i = 0
  let end = 0
  while (i < js.length) {
    const a = js[i]
    if (a === '/' && js[i + 1] === '*') {
      const close = js.indexOf('*/', i + 2)
      i = close === -1 ? js.length : close + 2
      continue
    }
    if (a === '/' && js[i + 1] === '/') {
      const eol = js.indexOf('\n', i)
      i = eol === -1 ? js.length : eol
      continue
    }
    if (a === '"' || a === "'") i = afterString(js, i)
    else if (a === '`') i = afterTemplate(js, i)
    else if (a === '/') i = afterRegex(js, i, 0)
    else i++
    if (!/\s/.test(a)) end = i
  }
  return end ? js.slice(0, end) : js
}

export const parseBinding = (source) => {
  const reader = new Reader(source)
  const start = reader.index
  reader.index = scanExpression(reader.source, start)
  const raw = reader.sub(start)
  return { raw, value: trimTrailingComments(raw.substring(1, raw.length - 1).trim()) }
}

export const parseAttributes = (source, option = {}) => {
  const r = new Reader(source)
  const result = []
  while (!r.end()) {
    r.skip()
    if (option.closedByTag && (r.probe('/>') || r.probe('>'))) break
    if (r.end()) break
    // A comment between two attributes. There is no markup here to preserve —
    // HTML has no comment inside a tag either — so it is dropped rather than
    // refused, and the only thing that matters is that it is CONSUMED: the
    // `>` that ends `-->` reads as the end of the tag, which closed the
    // element early and turned every attribute after it into a text node,
    // silently and with the emitted JS still parsing.
    if (r.probe('<!--')) {
      const rest = r.source.indexOf('-->', r.index)
      assert(rest !== -1,
        'Unterminated comment inside a tag, at: ' + r.source.substring(r.index, r.index + 40))
      r.index = rest + 3
      continue
    }
    const start = r.index
    const before = result.length
    if (r.probe('{@attach')) {
      // {@attach expr} — element/component attachment
      const { raw, value } = parseBinding(r)
      const expr = value.replace(/^@attach\s*/, '')
      assertExpression(expr, start)
      result.push({ name: '@attach', value: expr, raw, content: raw, type: 'attach' })
    } else if (r.probe('{*')) {
      const { raw } = parseBinding(r)
      result.push({ name: raw, content: raw })
    } else if (r.probe('*{')) {
      r.read()
      const { raw } = parseBinding(r)
      result.push({ name: '*' + raw, content: '*' + raw })
    } else if (r.probe(/^\{\s*\.\.\./)) {
      const { value } = parseBinding(r)
      const raw = `{${value}}`
      assertExpression(value.slice(3), start)
      result.push({ name: raw, content: raw })
    } else {
      let name = r.probe(/^\{\s/) ? `{${parseBinding(r).value}}` : r.readAttribute()
      const afterName = r.index
      r.skip()
      const hasValue = r.readIf('=')
      if (hasValue) r.skip()
      else r.index = afterName
      if (hasValue) {
        if (r.probe('{')) {
          const { value } = parseBinding(r)
          // `bind:value={ name }` names the same target as `{name}`.
          const raw = `{${value}}`
          assertExpression(value, start)
          result.push({ name, value: raw, raw, content: r.sub(start), type: 'exp' })
        } else if (r.probeQuote()) {
          const raw = r.readString()
          result.push({
            name,
            value: raw.slice(1, -1),
            raw,
            content: r.sub(start),
            type: 'text'
          })
        } else {
          const value = r.readIf(/^[^\s<>]+/)
          // A brace interpolates as it does between quotes, on every target.
          const type = value?.includes('{') ? 'text' : 'word'
          result.push({ name, value, raw: value, content: r.sub(start), type })
        }
      } else {
        if (name[0] === '{' && last(name) === '}' && !name.startsWith('{...')) {
          const value = name
          const attrName = unwrapExp(name)
          // {class} shorthand → class={$class} (class is reserved, auto-wire $class prop)
          if (attrName === 'class') {
            result.push({
              name: 'class',
              value: '{$class}',
              raw: '{$class}',
              content: r.sub(start),
              type: 'exp',
              $classAuto: true
            })
          } else {
            assertExpression(attrName, start)
            result.push({ name: attrName, value, raw: value, content: r.sub(start), type: 'exp' })
          }
        } else {
          // bind:class (no value)  → bind:class={$class}
          // {class}    (shorthand) → class={$class}  (the {class} form already unwraps to class with value {class})
          // These are the child-side magic: auto-wire the $class prop.
          const autoClass = name === 'bind:class' || name === ':class'
          if (autoClass) {
            result.push({
              name,
              value: '{$class}',
              raw: '{$class}',
              content: r.sub(start),
              type: 'exp',
              $classAuto: true
            })
          } else {
            result.push({
              name,
              value: undefined,
              raw: undefined,
              content: r.sub(start),
              type: 'attribute'
            })
          }
        }
      }
    }
    // Absolute when the reader is parseHTML's own, which is the one caller:
    // a diagnostic on an attribute names the attribute's line, not the tag's.
    for (let k = before; k < result.length; k++) result[k].start = start
  }
  return result
}

// ─── 4. ANALYZER ──────────────────────────────────────────────────────────────

// The names a function's parameter list binds. They are not reads of anything
// outside it: `(bar, e) => bar + e` beside a top-level `const bar` depends on
// nothing, and counting `bar` made the pair a circular dependency.
function paramBindings(fn, into) {
  const bind = (p) => {
    if (!p) return
    if (p.type === 'Identifier') into.add(p.name)
    else if (p.type === 'ObjectPattern') p.properties.forEach((pr) => bind(pr.value ?? pr.argument))
    else if (p.type === 'ArrayPattern') p.elements.forEach(bind)
    else if (p.type === 'AssignmentPattern') bind(p.left)
    else if (p.type === 'RestElement') bind(p.argument)
  }
  fn.params.forEach(bind)
  return into
}

/** Every name `node` calls or constructs, wherever in it the call is. */
function calledNames(node, out = new Set()) {
  if (!node || typeof node !== 'object') return out
  if ((node.type === 'CallExpression' || node.type === 'NewExpression') && node.callee.type === 'Identifier') out.add(node.callee.name)
  for (const k of Object.keys(node)) {
    const c = node[k]
    if (Array.isArray(c)) c.forEach((i) => calledNames(i, out))
    else if (c?.type) calledNames(c, out)
  }
  return out
}

function collectRefs(node) {
  const refs = new Set()
  const walk = (n, parentKey, parent, shadowed) => {
    if (!n || typeof n !== 'object') return
    shadowed = scopeInside(n, shadowed)
    if (n.type === 'Identifier' && !shadowed.has(n.name)) {
      // Skip identifiers that are non-computed property keys — they're names,
      // not references to variables. Covers:
      //   { name: 'Alice' }       → 'name' is a Property key, not a ref
      //   obj.name                → 'name' is a MemberExpression property, not a ref
      //   class { method() {} }   → 'method' is a MethodDefinition key, not a ref
      // A COMPUTED one is a read: `users[userId]` and `{ [k]: v }` name a
      // variable, and skipping them left a derived that never recomputed.
      const isName = (parentKey === 'key' || parentKey === 'property') && !parent?.computed
      if (!isName) refs.add(n.name)
    }
    for (const k of Object.keys(n)) {
      if (k === 'start' || k === 'end' || k === 'type') continue
      const c = n[k]
      if (Array.isArray(c)) c.forEach((i) => { if (i?.type) walk(i, k, n, shadowed) })
      else if (c?.type) walk(c, k, n, shadowed)
    }
  }
  walk(node, null, null, new Set())
  return refs
}

// Whether `node` reads `name`. `enter(fn, call)` decides whether a function is
// walked — `call` is the call it is handed to, if any — since a read inside a
// function happens when it is called rather than where it is written. The
// binding a declarator introduces is a name, not a read.
const NO_NAMES = new Set()
function readsName(node, name, enter) {
  let found = false
  const walk = (n, key, parent) => {
    if (found || !n || typeof n !== 'object') return
    if (parent && scopeInside(n, NO_NAMES).has(name)) return      // a local of that name
    if (/^(FunctionDeclaration|FunctionExpression|ArrowFunctionExpression|ClassBody)$/.test(n.type)) {
      if (!enter(n, key === 'arguments' && parent?.type === 'CallExpression' ? parent : null)) return
    }
    if (n.type === 'Identifier' && n.name === name) {
      const isName = ((key === 'key' || key === 'property') && !parent?.computed) ||
        (key === 'id' && parent?.type === 'VariableDeclarator')
      if (!isName) { found = true; return }
    }
    for (const k of Object.keys(n)) {
      if (k === 'start' || k === 'end' || k === 'type') continue
      const c = n[k]
      if (Array.isArray(c)) c.forEach((i) => { if (i?.type) walk(i, k, n) })
      else if (c?.type) walk(c, k, n)
    }
  }
  walk(node, null, null)
  return found
}

// `onDestroy(fn)`, `$.onDestroy(fn)`, and the same for `onCleanup`.
const _callsHook = (call, names) => {
  const c = call?.callee
  return !!c && ((c.type === 'Identifier' && names.includes(c.name)) ||
    (c.type === 'MemberExpression' && !c.computed && names.includes(c.property.name)))
}

// Every source string in a template subtree that can carry an expression:
// `{expr}` interpolations (which live inside `value` on text nodes too), block
// headers (`#each cities as c`), `@const`, snippet args, and attribute values.
//
// Deliberately over-collects, and deliberately skips `content` / `openTag` —
// those carry raw source from the node's start to the end of the file, which
// would make every subtree look like it reads everything.
/*
 * `$:` is a top-level annotation (RULE 1). Nested in a function body, a block
 * or a callback it is never visited by Pass 1 and survives into the output as
 * a plain JavaScript label wrapping a one-shot assignment: the author asked
 * for a derivation and got a write that happens when the function is called
 * and then goes stale, with the page still rendering a plausible number.
 *
 * Collected rather than reported here so the caller can decide what counts as
 * nested — the top-level `$: { … }` block form is the label's own body and is
 * legitimate.
 */
function collectReactiveLabels(node, out = []) {
  if (Array.isArray(node)) { for (const n of node) collectReactiveLabels(n, out); return out }
  if (!node || typeof node !== 'object' || typeof node.type !== 'string') return out
  if (node.type === 'LabeledStatement' && node.label?.name?.startsWith('$')) out.push(node)
  for (const k of Object.keys(node)) {
    if (k === 'type' || k === 'start' || k === 'end' || k === 'loc' || k === 'range') continue
    const v = node[k]
    if (v && typeof v === 'object') collectReactiveLabels(v, out)
  }
  return out
}

/**
 * The expressions an attribute's NAME holds: a spread, `class:user` and
 * `style:color` with no value, a modifier's `{…}` argument. A reader of values
 * alone took `<Card {...user} />` for a tag that reads nothing.
 */
function attributeNameReads(a) {
  const name = String(a?.name ?? '')
  if (/^\{\s*\.\.\./.test(name)) return [name.slice(1, -1).trim().slice(3)]
  if (a.value === undefined && /^(?:class|style):/.test(name)) return [toCamelCase(name.slice(6))]
  if (a.value === undefined && name.startsWith('bind:')) return [name.slice(5)]
  return name.includes('|') ? mustaches(name) : []
}

/** The code inside each `{…}` of a piece of template text. */
function mustaches(text) {
  const out = []
  for (let i = text.indexOf('{'); i !== -1; i = text.indexOf('{', i)) {
    const end = closingBrace(text, i + 1)
    if (end === -1) { i++; continue }
    out.push(text.slice(i + 1, end))
    i = end + 1
  }
  return out
}

/** Code with its strings, comments and template prose blanked; a template's `${…}` stays. */
function codeOnly(src) {
  let out = ''
  for (let i = 0; i < src.length;) {
    const a = src[i]
    let end = i + 1
    if (a === '"' || a === "'") end = afterString(src, i)
    else if (a === '`') {
      end = afterTemplate(src, i)
      for (let j = i + 1; j < end - 1; j++) {
        if (src[j] === '\\') { j++; continue }
        if (src[j] !== '$' || src[j + 1] !== '{') continue
        const close = closingBrace(src, j + 2)
        if (close === -1) break
        out += ` ${codeOnly(src.slice(j + 2, close))} `
        j = close
      }
    } else if (a === '/' && src[i + 1] === '*') end = (src.indexOf('*/', i + 2) + 1 || src.length) + 1
    else if (a === '/' && src[i + 1] === '/') end = afterLineComment(src, i, false)
    else if (a === '/') end = afterRegex(src, i, 0)
    out += end === i + 1 ? a : ' '
    i = end
  }
  return out
}

export function templateSource(node, out = []) {
  if (Array.isArray(node)) { for (const n of node) templateSource(n, out); return out }
  if (!node || typeof node !== 'object') return out
  for (const k of Object.keys(node)) {
    if (k === 'content' || k === 'openTag' || k === 'type' || k === 'name') continue
    const v = node[k]
    if (k === 'attributes' && Array.isArray(v)) v.forEach((a) => out.push(...attributeNameReads(a)))
    if (typeof v === 'string') out.push(v)
    else if (v && typeof v === 'object') templateSource(v, out)
  }
  return out
}

// Which async-derived values a <mesa:boundary> body actually depends on.
//
// A boundary used to watch EVERY async value in the component, so one slow or
// hanging `await` held content that never referenced it, and two boundaries in
// one component always showed and hid together. The watch set is now the async
// values the body reads.
//
// A body that reads none waits on nothing (`FJS-D378`): a boundary written to
// catch a throw is not also a loading gate, and whether a region waits is read
// off the region. Holding a whole template until everything has loaded is
// `<mesa:mounted>`.
//
// One fallback to the whole-component union, because under-watching shows
// content before its data arrived: a body that renders a snippet defined
// elsewhere (`@render`), whose reads are not in this subtree.
//
// A derived `const` or a function the body calls is read through: `{label}`
// over `user.name` needs `user` as much as `{user.name}` does.
export function boundaryWatchSet(asyncVars, body, ctx) {
  if (!asyncVars.length) return asyncVars
  const scanned = (body || []).filter(
    nd => !(nd.type === 'snippet' && (nd.name === 'pending' || nd.name === 'failed'))
  )
  const pieces = templateSource(scanned)
  const src = pieces.join('\n')
  if (src.includes('@render')) return asyncVars
  const names = new Set(src.match(/[A-Za-z_$][\w$]*/g) || [])
  const vars = ctx.analysis.vars
  const fnOf = (name) => (isFunctionNode(vars[name]?.initNode) ? vars[name].initNode
    : ctx.script?.ast?.body.map((n) => n.declaration ?? n).find((n) => n?.type === 'FunctionDeclaration' && n.id.name === name))
  const called = new Set(pieces.flatMap((p) => [...(p.includes('{') ? mustaches(p) : []), p]).flatMap(callsNow))
  for (const name of called) {
    const fn = fnOf(name)
    if (!fn) continue
    for (const n of collectRefs(fn)) names.add(n)
    for (const n of calledNames(fn)) called.add(n)
  }
  for (const name of names) {
    const v = vars[name]
    if (v?.kind === 'const' && !v.isAsync && !isFunctionNode(v.initNode)) for (const d of v.deps) names.add(d)
  }
  return asyncVars.filter(v => names.has(v.name) || v.bound?.some(n => names.has(n)))
}

// Whether a function handed to `call` runs before the call returns.
const runsCallbackNow = (call) =>
  call?.callee.type === 'MemberExpression' && !call.callee.computed && EAGER_CALLBACK_METHODS.has(call.callee.property.name)

/** The names a piece of template code calls as it renders, not from a handler it only hands over. */
function callsNow(src) {
  const code = codeOnly(src.replace(BLOCK_WORD, ''))
  if (!/=>|\bfunction\b/.test(code)) return [...code.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*\(/g)].map((m) => m[1])
  const node = wholeExpression(src) && parseExpression(src)
  const out = []
  const walk = (n, call) => {
    if (!n || typeof n !== 'object') return
    if (isFunctionNode(n) && !runsCallbackNow(call)) return
    if (n.type === 'CallExpression' && n.callee.type === 'Identifier') out.push(n.callee.name)
    for (const k of Object.keys(n)) for (const c of [n[k]].flat()) if (c?.type) walk(c, k === 'arguments' ? n : null)
  }
  walk(node, null)
  return out
}

// A block's own word: `#if`, `:else if`, `@html`.
const BLOCK_WORD = /^\s*[#:@](?:else\s+if\b|\w+)/

function memberPath(node) {
  if (!node) return null
  // `a?.b` parses as a ChainExpression wrapping the member, so a soft path
  // reached here as an unrecognized node and was dropped — `$: store?.a`
  // registered no watch at all, while `soft: p.includes('?.')` below and every
  // `?.`-aware split in the emitter waited for a path that never arrived.
  if (node.type === 'ChainExpression') return memberPath(node.expression)
  if (node.type === 'Identifier') return node.name
  if (node.type === 'MemberExpression' && !node.computed) {
    const base = memberPath(node.object)
    return base === null ? null : base + (node.optional ? '?.' : '.') + node.property.name
  }
  return null
}

// A `$:` dep list is a comma expression, and a PARENTHESIZED group inside one
// is another SequenceExpression rather than a leaf. `$: (a.x, a.y), () => f()`
// therefore arrived as a single node whose memberPath is null and whose
// collectRefs is the root alone, so the two paths were silently replaced by a
// watch on the whole object — and where the component also held a bare
// `$: a.x`, the emitter went on to reference `$$watch_a`, which nothing
// declares (`FJS-599`). Flattening is what makes the parenthesized form compile
// to exactly what its unparenthesized twin compiles to.
function flattenSeq(exprs) {
  return exprs.flatMap((e) =>
    e.type === 'SequenceExpression' ? flattenSeq(e.expressions) : [e]
  )
}

// What hangs off the component's own `$` is read through getters, not an object
// a watch proxies: a proxy over one is set up before `$` exists.
const BAG = /^\$(?:\.|(?:props|attributes|slots|async)\b)/

// `$props` and `$slots` are what the parent passed at mount, so nothing off one
// is ever heard changing. Any other member moves on its own: bare, it is
// already followed where it is read, and only a handler has something to do.
const FIXED_BAG = /^\$\.?(?:props|slots)\b(?:\??\.([\w$]+))?/

function refuseBagWatch(path, errors, pos, handled = false) {
  if (!path || !BAG.test(path)) return false
  const shown = path.replace(/^\$(?!\.)/, '$.')
  const fixed = path.match(FIXED_BAG)
  if (!fixed && handled) return false
  const name = fixed?.[1] ?? 'x'
  errors.push({
    message: `'$: ${shown}' watches nothing: ` + (fixed
      ? `'${shown}' is what the parent passed at mount. Declare the prop and watch it: 'export let ${name}' and '$: ${name}, () => { … }'.`
      : `a read of '${shown}' already follows it. Delete the line, or give it a handler: '$: ${shown}, () => { … }'.`),
    pos
  })
  return true
}

// One dep expression → the path it names, or every identifier it reads.
function watchDeps(exprs) {
  return flattenSeq(exprs).flatMap((e) => {
    const p = memberPath(e)
    if (p && BAG.test(p)) return []
    if (p) return [p]
    const called = calledNames(e)
    return [...collectRefs(e)].filter((name) => !called.has(name))
  })
}

// What each dep hands the handler: a path, or the expression to compute.
const watchReads = (exprs, raw) =>
  flattenSeq(exprs).map((e) => {
    const p = memberPath(e)
    return p && !BAG.test(p) ? p : { node: e, src: raw.slice(e.start, e.end) }
  })

const NO_VALUE = new Set(['AssignmentExpression', 'UpdateExpression', 'AwaitExpression', 'ArrowFunctionExpression', 'FunctionExpression'])

// Refuses a dep that is a statement rather than a value; true when one was.
function refuseValuelessDeps(exprs, raw, errors) {
  if (flattenSeq(exprs).filter((e) => refuseBagWatch(memberPath(e), errors, e.start, true)).length) return true
  const bad = flattenSeq(exprs).filter((e) => NO_VALUE.has(e.type))
  for (const e of bad) errors.push({ message: namesNoValue(raw.slice(e.start, e.end)), pos: e.start })
  return bad.length > 0
}

const namesNoValue = (src) => `'$: …' watches values, and '${src}' names none. Every element before the ` +
  `handler must be a variable, a dotted path or an expression with a value.`

/**
 * The twelve builtins are reachable only through `$` (FJS-D132 phase 4).
 *
 * Returns a message, or null. Two places have to be looked at and they are not
 * the same problem: the instance script parses, so its bare uses are found on
 * the AST and a name the author declared for themselves can be told apart from
 * the builtin; a template does not, so its expressions are scanned as text with
 * the script and style blocks cut out first.
 */
const DOOR_MEMBERS = [
  'onMount', 'onDestroy', 'onCleanup', 'mounted', 'tick', 'emit', 'inspect',
  'props', 'attributes', 'slots', 'context', 'async',
]

/**
 * The five members an author reaches for as DATA, which carry a bare spelling
 * as well as the door one (`FJS-D135`).
 *
 * `{...$attributes}` is the shape the sugar exists for — 81 of this repo's 82
 * uses of that member are that one spread, sitting in markup where `$.` is
 * JavaScript punctuation in the middle of HTML. The other four are here because
 * they are read the same way: a name, then a key. `$context.form`,
 * `$async.rows.pending`, `$slots.default`, `$props.x`.
 *
 * What is NOT here is what is CALLED — `$.onMount(fn)`, `$.emit('go')`,
 * `$.mounted(fn)`, `$.tick()`, `$.inspect(x)` and the five animation helpers.
 * A call already reads as one, and the door in front of it says which component
 * is doing the calling.
 *
 * Both spellings are legal and the bare one is canonical. They converge before
 * anything downstream sees them: the four plain bags get a bare local aliasing
 * the `$$` one, and `$context` is what the pre-parse rewrite already produces.
 */
const SUGAR_MEMBERS = ['props', 'attributes', 'slots', 'context', 'async']

/**
 * The attributes an ELEMENT writes back on, which is what `bind:` means there
 * (`FJS-D136`). `bind:group` and `bind:this` are their own paths and never
 * reach the generic one.
 *
 * Nothing else in the DOM changes by itself, so a two-way binding to it has no
 * second direction — and for the eight attributes whose DOM property is spelled
 * differently (`for`/`htmlFor`, `readonly`/`readOnly`, `class`/`className` and
 * the rest) it had no FIRST direction either: `el[name] = v` wrote an expando.
 */
const DOM_TWO_WAY = new Set(['value', 'checked', 'files'])
/**
 * The source with everything that is not template cut out, so a rule scanning
 * for a spelling cannot count one inside the script (judged elsewhere, in a
 * place that can tell a local apart) or inside a CSS comment.
 */
function templateOnly(source) {
  // One pass, so whichever opens first wins: a comment naming a <style> tag is not
  // one, and neither is <StyledBox>.
  return String(source ?? '')
    .replace(/<!--[\s\S]*?-->|<script(?=[\s>])[\s\S]*?<\/script>|<style(?=[\s>])[\s\S]*?<\/style>/g, '')
}

/**
 * Only the parts of a template that are CODE — every `{ … }` region, joined.
 *
 * A rule that scans template text scans the prose too, and prose about the
 * framework is exactly what a REPL example or a documentation page is made of:
 * `<p>It provides $.context.count</p>` is a sentence, not a use. Brace depth is
 * counted by the scanner the parser uses, so the two agree on where one ends.
 */
function templateExpressions(source) {
  return mustaches(templateOnly(source)).join('\n')
}

/**
 * Every `$async.<name>` the component reads, in either spelling, with whether
 * the TEMPLATE reads its `.error`. The script half is asked of the AST so a
 * `'$async.x'` in a string is not a read; the template half is the code
 * regions only, so prose about `$async` is not one either. A computed
 * `$async[key]` names nothing and is not judged.
 */
function asyncStateReads(scriptAST, source) {
  const reads = new Map()
  const note = (name, errorInTemplate, field) => {
    const r = reads.get(name) || { errorInTemplate: false, fields: new Set() }
    if (errorInTemplate) r.errorInTemplate = true
    if (field) r.fields.add(field)
    reads.set(name, r)
  }
  const isBag = (n) =>
    (n?.type === 'Identifier' && n.name === '$async') ||
    (n?.type === 'MemberExpression' && !n.computed && n.object?.type === 'Identifier' &&
      n.object.name === '$' && n.property?.name === 'async')
  const walk = (node) => {
    if (!node || typeof node !== 'object') return
    if (node.type === 'MemberExpression' && !node.computed && isBag(node.object) &&
        node.property?.type === 'Identifier') {
      note(node.property.name, false)
    }
    if (node.type === 'MemberExpression' && !node.computed && node.property?.type === 'Identifier' &&
        node.object?.type === 'MemberExpression' && !node.object.computed && isBag(node.object.object) &&
        node.object.property?.type === 'Identifier') {
      note(node.object.property.name, false, node.property.name)
    }
    for (const key of Object.keys(node)) {
      const child = node[key]
      if (Array.isArray(child)) child.forEach(walk)
      else if (child && typeof child === 'object' && child.type) walk(child)
    }
  }
  walk(scriptAST)
  const rx = /(?<![\w$])(?:\$async|\$\.async)\.([A-Za-z_$][\w$]*)(?:\??\.([A-Za-z_$][\w$]*))?/g
  const code = templateExpressions(source)
  for (const m of code.matchAll(rx)) {
    // `$async.f.for(row.id).error` handles the rejection as `.error` does, and
    // the key between the parens may hold parens of its own.
    const member = m[2]
    let field = member
    if (field === 'for' && code[m.index + m[0].length] === '(') {
      let i = m.index + m[0].length, depth = 0
      for (; i < code.length; i++) {
        if (code[i] === '(') depth++
        else if (code[i] === ')' && --depth === 0) break
      }
      field = /^\??\.([A-Za-z_$][\w$]*)/.exec(code.slice(i + 1))?.[1]
    }
    note(m[1], field === 'error', member)
  }
  return reads
}

/** The names a parameter list binds, as source: `user, { id = 1 }`. */
function paramNames(src) {
  const fn = src.trim() ? parseExpression(`(${src}) => 0`) : null
  return fn ? patternBindingNames(fn.params) : []
}

/** The names `const …` source binds. */
function constNames(src) {
  try { return patternBindingNames(acorn.parse(src, { ecmaVersion: 'latest' }).body[0].declarations.map((d) => d.id)) }
  catch { return [] }
}

/** The names one piece of template code reads: not a callback's parameter, an object's key or a property. */
function namesRead(piece) {
  const src = piece.replace(BLOCK_WORD, '').trim()
  if (src && wholeExpression(src)) return collectRefs(parseExpression(src))
  // `{@const a = b}` and anything else that is no expression: every word but one after a dot.
  return codeOnly(src).match(/(?<![\w$])(?<!(?<!\.\.)\.)[A-Za-z_$][\w$]*/g) || []
}

/**
 * The names the template reads outside every node `holds` accepts — by default
 * a `<mesa:boundary>` that has a `failed` to mount, where a rejected load has
 * somewhere to show. A top-level snippet counts only when something counted
 * renders it, so one rendered solely inside a holding boundary is not a read.
 * Prose in a text node is not a read; a name after a `.` is a property, and a
 * string literal names nothing. A name a block binds (`{#each users as user}`)
 * is that block's own, whatever the script calls by the same name.
 */
function uncaughtTemplateReads(body, catching = [], holds = null, args = '') {
  const top = body || []
  const globalFailed = top.some((n) => n.type === 'snippet' && n.name === 'failed')
  const catches = holds || ((n) => isBoundary(n) &&
    (globalFailed || (n.body || []).some((c) => c.type === 'snippet' && c.name === 'failed')))
  const code = (node, out, bound) => {
    if (Array.isArray(node)) {
      const consts = node.filter((n) => n?.type === 'systag' && /^@const\s/.test(n.value)).map((n) => n.value.replace(/^@const\s+/, 'const '))
      const inner = consts.length ? new Set([...bound, ...consts.flatMap(constNames)]) : bound
      for (const n of node) code(n, out, inner)
      return out
    }
    if (!node || typeof node !== 'object' || node.type === 'comment') return out
    if (catches(node)) { catching.push(node); return out }
    const read = (parts, scope = bound) => { for (const p of parts) for (const n of namesRead(p)) if (!scope.has(n)) out.add(n) }
    const within = (params) => new Set([...bound, ...paramNames(params)])
    if (node.type === 'text') { read(mustaches(node.value || '')); return out }
    if (node.type === 'each' || node.type === 'virtual-each') {
      const [, list, rest] = node.value.match(/^#each\s+(.+)\s+as\s+(.+)$/s) ?? []
      const h = parseEachHeader(node.type === 'each' ? node.value : `#each ${list} as ${parseVirtualOptions(rest.trim(), node.value).rest}`)
      const row = `${h.destructurePattern ?? h.itemName}${h.indexName ? `, ${h.indexName}` : ''}`
      const inner = within(row)
      read([h.arrayName, `(${row}) => 0`])
      if (h.keyName) read([h.keyName], inner)
      code(node.mainBlock, out, inner)
      return code(node.elseBlock, out, bound)
    }
    if (node.type === 'await') {
      read([node.value])
      code(node.parts.main, out, bound)
      code(node.parts.then, out, within(node.parts.thenValue?.replace(BLOCK_WORD, '') ?? ''))
      return code(node.parts.catch, out, within(node.parts.catchValue?.replace(BLOCK_WORD, '') ?? ''))
    }
    if (node.type === 'snippet') return code(node.body, out, within(node.rawArgs ?? ''))
    if (node.type === 'node') {
      for (const a of node.attributes || []) read([...mustaches(a.raw ?? a.value ?? ''), ...attributeNameReads(a)])
      return code(node.body, out, bound)
    }
    for (const k of Object.keys(node)) {
      if (k === 'content' || k === 'openTag' || k === 'type' || k === 'name') continue
      const v = node[k]
      if (typeof v === 'string') read([v])
      else if (v && typeof v === 'object') code(v, out, bound)
    }
    return out
  }
  const snippets = top.filter((n) => n.type === 'snippet' && n.name !== 'failed' && n.name !== 'pending')
  const names = code(top.filter((n) => n.type !== 'snippet'), new Set(), new Set(paramNames(args)))
  const counted = new Set()
  for (let grew = true; grew;) {
    grew = false
    for (const s of snippets) {
      if (counted.has(s) || !names.has(s.name)) continue
      counted.add(s)
      code(s, names, new Set())
      grew = true
    }
  }
  return names
}

/**
 * An awaited const the template reads, with no boundary above the read to
 * catch its rejection and no `$async.<name>.error` or `.status` read anywhere,
 * fails with nothing on the page saying so (`FJS-4290`). ReactiveScript refuses
 * the same shape (`UNHANDLED_FAILURE`, its rule R-f-5); the code is its name
 * (`FJS-D2134`). Returns the awaited consts whose failure nothing shows, which
 * the runtime reports when one rejects.
 */
function refuseUnhandledFailures(ctx, reads) {
  const awaited = Object.values(ctx.analysis.vars || {}).filter((v) => v.isAsync && v.kind === 'const')
  const unshown = new Set()
  if (!awaited.length) return unshown
  const catching = []
  const read = uncaughtTemplateReads(ctx.DOM?.body, catching)
  const caught = new Set(catching.flatMap((b) => boundaryWatchSet(awaited, b.body, ctx)))
  const errorRead = (name) => {
    const r = reads.get(name)
    return r && (r.errorInTemplate || r.fields.has('error') || r.fields.has('status'))
  }
  // A dependent adopts its upstream's failed first load (`FJS-D2393`), so
  // whatever shows the dependent shows the upstream; counting the upstream
  // unshown printed an error the page was already showing (`FJS-D2396`).
  //
  // That holds for the first load only: once the upstream has answered, a
  // refetch of it that fails is not adopted, so it keeps its name and the
  // runtime prints it then.
  const direct = new Set(awaited.filter((v) => errorRead(v.name) || caught.has(v)).map((v) => v.name))
  const shown = new Set(direct)
  for (const name of shown) {
    for (const up of asyncUpstream(ctx.analysis.vars, name)) shown.add(up)
  }
  ctx.analysis.dependentShownAsync = new Set([...shown].filter((name) => !direct.has(name)))
  for (const v of awaited) {
    const { name } = v
    if (errorRead(name)) continue
    if (!direct.has(name)) unshown.add(name)
    const bound = v.bound?.find((n) => read.has(n))
    if (bound) {
      ctx.analysis.errors.push(
        `UNHANDLED_FAILURE: the template reads '${bound}', destructured from an awaited \`const\`, and nothing ` +
        `shows the load failing. Read it inside a <mesa:boundary> with {#snippet failed(error, reset)} (RULE 16).`
      )
    }
    if (!read.has(name)) continue
    ctx.analysis.errors.push(
      `UNHANDLED_FAILURE: the template reads '${name}', an awaited \`const\`, and nothing shows it ` +
      `failing, so a rejected load reaches only the console. Read it inside a <mesa:boundary> ` +
      `with {#snippet failed(error, reset)}, or read \`$async.${name}.error\` (RULE 16).`
    )
  }
  return unshown
}

// A `<title>` at any depth of a <mesa:head>, an {#if} branch included: the block
// may draw it after mount, so the runtime has to be told where to put the range.
const hasTitle = (v) => !!v && typeof v === 'object' &&
  ((v.type === 'node' && v.name === 'title') || Object.values(v).some(hasTitle))

const isBoundary = (n) => n.type === 'node' && n.name === 'mesa' && n.elArg === 'boundary'

/**
 * An awaited const holds `undefined` until its first answer, so a template read
 * of it outside a `<mesa:boundary>` runs before there is anything to read, and
 * `{user.name}` threw a bare TypeError out of mount (`FJS-4292`). Any boundary
 * holds the read: one whose body reads the const shows its `pending`, or
 * nothing, until it lands. Reading `$async.<name>.loading`, `.pending` or
 * `.status` anywhere says the wait is handled. The code is Solid's name for the
 * same read (`FJS-D2134`); what the compiler cannot see is the runtime's
 * `_reportUnanswered`.
 */
function refuseUnheldLoads(ctx, reads) {
  const awaited = Object.values(ctx.analysis.vars || {}).filter((v) => v.isAsync && v.kind === 'const')
  if (!awaited.length) return
  const boundaries = []
  const read = uncaughtTemplateReads(ctx.DOM?.body, boundaries, isBoundary)
  // A boundary's own `pending` shows while the value is missing and its
  // `failed` when it never came, so neither holds a read. A boundary inside
  // one adds itself to the list.
  const standIns = (nodes) => (nodes ?? []).filter((n) => n.type === 'snippet' && (n.name === 'pending' || n.name === 'failed'))
  const early = new Set()
  const waits = (snippets) => {
    for (const s of snippets) for (const n of uncaughtTemplateReads(s.body, boundaries, isBoundary, s.rawArgs ?? '')) early.add(n)
  }
  waits(standIns(ctx.DOM?.body))
  for (const b of boundaries) waits(standIns(b.body))
  for (const { name, bound } of awaited) {
    const r = reads.get(name)
    if (r && ['loading', 'pending', 'status'].some((f) => r.fields.has(f))) continue
    const held = bound?.find((n) => read.has(n))
    if (held) {
      ctx.analysis.errors.push(
        `ASYNC_OUTSIDE_LOADING_BOUNDARY: the template reads '${held}', destructured from an awaited \`const\`, ` +
        `outside a <mesa:boundary>, and it is \`undefined\` until the load lands. Read it inside a <mesa:boundary> (RULE 16).`
      )
    }
    const inStandIn = [name, ...(bound ?? [])].find((n) => early.has(n))
    if (inStandIn) {
      ctx.analysis.errors.push(
        `ASYNC_OUTSIDE_LOADING_BOUNDARY: a boundary's 'pending' or 'failed' snippet reads '${inStandIn}', which comes from an ` +
        `awaited \`const\`. Those show while the load has not landed, so it is \`undefined\` there. Read it in the ` +
        `boundary's own body (RULE 16).`
      )
    }
    if (!read.has(name)) continue
    ctx.analysis.errors.push(
      `ASYNC_OUTSIDE_LOADING_BOUNDARY: the template reads '${name}', an awaited \`const\`, ` +
      `outside a <mesa:boundary>, and it is \`undefined\` until its first answer. Read it inside ` +
      `a <mesa:boundary>, which holds it until it lands, or branch on \`$async.${name}.loading\` (RULE 16).`
    )
  }
}

const REFUSED_BARE = DOOR_MEMBERS.filter((m) => !SUGAR_MEMBERS.includes(m))

// A rune compiled clean and threw `$state is not defined` at mount, far from
// the line that caused it. A model writing Mesa reaches for these first.
const SVELTE_RUNES = {
  state:    `A top-level 'let' is state: write 'let count = 0'.`,
  derived:  `A top-level 'const' is derived and recomputes when what it reads changes: write 'const doubled = count * 2'.`,
  effect:   `Write a '$:' block — '$: { … }' re-runs when what it reads changes — or '$.onMount(fn)' to run once after mount.`,
  props:    `Declare each prop with 'export let': 'export let label' or 'export let size = 1'. Mesa's '$props' is the bag of every prop passed, read as '$props.x', never called.`,
  bindable: `A prop is 'export let name = default', and a parent binds it with 'bind:name={value}'.`,
}

function refuseBareBuiltins(rawScript, source, ctx) {
  const say = (bare, where) =>
    `'$${bare}' is no longer injected — write '$.${bare}' instead${where}. ` +
    `The component's builtins are reached through '$'.`

  // Svelte's store subscription: `$user` beside a `user` the script declares.
  // It compiled as a read of a name nothing defines and threw at mount.
  const declared = new Set()
  const imported = new Set()
  const storeSay = (name, where) => `'$${name}' is Svelte's store subscription${where}, and Mesa has none. ` +
    (imported.has(name)
      ? `Read the object itself — '${name}.field' — and add '$: ${name}' to the script, or a change to it will not re-render: an import is inert until a '$:' names it.`
      : `Read '${name}' itself: a top-level 'let' or 'const' is already reactive.`)
  const isStore = (bare) => /^[A-Za-z_]/.test(bare) && declared.has(bare) &&
    !declared.has('$' + bare) && !SUGAR_MEMBERS.includes(bare)

  // ── the script ───────────────────────────────────────────────────────────
  if (rawScript) {
    let ast
    try {
      ast = acorn.parse(rawScript, { sourceType: 'module', ecmaVersion: 'latest' })
    } catch { ast = null }
    if (ast) {
      const collect = (id) => {
        if (!id) return
        if (id.type === 'Identifier') declared.add(id.name)
        else if (id.type === 'ObjectPattern') id.properties.forEach((pr) => collect(pr.value ?? pr.argument))
        else if (id.type === 'ArrayPattern') id.elements.forEach(collect)
        else if (id.type === 'AssignmentPattern') collect(id.left)
        else if (id.type === 'RestElement') collect(id.argument)
      }
      const sweep = (node) => {
        if (!node || typeof node !== 'object') return
        if (node.type === 'VariableDeclarator') collect(node.id)
        if (node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') collect(node.id)
        if (node.params) node.params.forEach(collect)
        if (node.type === 'ImportDeclaration') node.specifiers.forEach((sp) => { collect(sp.local); imported.add(sp.local.name) })
        for (const k of Object.keys(node)) {
          const c = node[k]
          if (Array.isArray(c)) c.forEach(sweep)
          else if (c && typeof c === 'object' && c.type) sweep(c)
        }
      }
      sweep(ast)

      let found = null
      const look = (node) => {
        if (found || !node || typeof node !== 'object') return
        for (const k of Object.keys(node)) {
          if (k === 'label') continue
          if ((k === 'key' || k === 'property') && !node.computed) continue
          const c = node[k]
          const visit = (n) => {
            if (found || !n || typeof n !== 'object' || !n.type) return
            if (n.type === 'Identifier' && n.name[0] === '$' && !declared.has(n.name)) {
              const bare = n.name.slice(1)
              // `$props` is Mesa's data bag (RULE 18c); only Svelte calls it.
              const called = node.type === 'CallExpression' && k === 'callee'
              if (REFUSED_BARE.includes(bare)) found = bare
              else if (Object.hasOwn(SVELTE_RUNES, bare) && (bare !== 'props' || called)) found = { rune: bare }
              else if (isStore(bare)) found = { store: bare }
            }
            look(n)
          }
          if (Array.isArray(c)) c.forEach(visit)
          else visit(c)
        }
      }
      look(ast)
      if (found?.rune) return `'$${found.rune}${found.rune === 'props' ? '()' : ''}' is a Svelte 5 rune, not Mesa. ${SVELTE_RUNES[found.rune]}`
      if (found?.store) return storeSay(found.store, '')
      if (found) return say(found, '')
    }
  }

  // ── the template ─────────────────────────────────────────────────────────
  const template = templateExpressions(source)
  const rx = new RegExp(String.raw`(?<![\w$])\$(${REFUSED_BARE.join('|')})\b`)
  const hit = template.match(rx)
  if (hit) return say(hit[1], ' in the template')
  for (const m of template.matchAll(/(?<![\w$])(?<!(?<!\.\.)\.)\$([A-Za-z_]\w*)/g))
    if (isStore(m[1])) return storeSay(m[1], ' in the template')

  return null
}

/**
 * `$.mounted` and `$.context` are COMPILED, not read (`FJS-477`).
 *
 * After the pre-parse rewrite both are ordinary identifiers — `$mounted`,
 * `$context` — and their local is emitted only when a sniff found the one shape
 * the compiler knows how to wire. Every other shape emitted a reference to a
 * local nothing declared: valid JavaScript, parses, and throws ReferenceError on
 * first render, which is Invariant 15's failure exactly.
 *
 * `$.mounted` is wired BY NAME — `ctx.analysis.mountedVar` is the expression the
 * whole template is gated behind — so an unassigned call has nothing to gate and
 * is refused rather than half-emitted. The gate used to be a regex over the
 * script text demanding `const NAME = $mounted(`, which is why the other three
 * spellings fell through it silently.
 *
 * `$.context` is two APIs on one path and only the sugar is compiled:
 *
 *   const v = $.context.key      consume — becomes a $$ctxRead + trackDerived
 *   $.context.key = v            provide — becomes a $$ctxProvide
 *   $.context.use / .provide     the runtime object, passed through untouched
 *
 * The first two are rewritten away and need no local. The third is left standing
 * and does, which is what `needsContextLocal` answers.
 */
function refuseCompiledDoorMisuse(ast) {
  const blessed = new Set()
  const mountedVars = []
  let needsContextLocal = false

  // A `$context` member the context pass consumes: the left of an assignment,
  // or the init of a declarator. Anything else is the runtime object itself.
  const sugarObject = (n) =>
    n?.type === 'MemberExpression' && !n.computed &&
    n.object?.type === 'Identifier' && n.object.name === '$context'
      ? n.object
      : null

  // Top level only: the template is gated on this name, and one declared inside a
  // function is not in its scope.
  for (const stmt of ast.body ?? []) {
    for (const d of stmt.type === 'VariableDeclaration' ? stmt.declarations : []) {
      const callee = d.init?.type === 'CallExpression' ? d.init.callee : null
      if (callee?.type !== 'Identifier' || callee.name !== '$mounted' || d.id.type !== 'Identifier') continue
      blessed.add(callee)
      mountedVars.push(d.id.name)
    }
  }

  // Only a whole top-level statement is compiled; the same member anywhere else
  // is a property of the runtime's one shared context object.
  for (const stmt of ast.body ?? []) {
    if (stmt.type === 'VariableDeclaration') {
      for (const d of stmt.declarations) {
        const o = d.id.type === 'Identifier' && sugarObject(d.init)
        if (o) blessed.add(o)
      }
    } else if (
      stmt.type === 'ExpressionStatement' &&
      stmt.expression.type === 'AssignmentExpression' &&
      stmt.expression.operator === '='
    ) {
      const o = sugarObject(stmt.expression.left)
      if (o) blessed.add(o)
    }
  }

  const MOUNTED_FIX =
    `'$.mounted' gates the template on a promise and the compiler wires it by NAME. ` +
    `Write 'const ready = $.mounted(fn)' and reference 'ready'. ` +
    `For work at mount with no gate, '$.onMount(fn)'.`

  // A function body is left to the context pass, which reports it by name.
  const isFn = (n) =>
    n.type === 'FunctionDeclaration' || n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression'

  // A pattern takes its keys off the shared runtime object, so every provided
  // value destructures as undefined.
  const refuseContextPattern = (n) => {
    const [pattern, source] =
      n.type === 'VariableDeclarator'   ? [n.id, n.init] :
      n.type === 'AssignmentExpression' ? [n.left, n.right] : []
    if (pattern?.type !== 'ObjectPattern' || source?.name !== '$context') return
    const bad = pattern.properties.find((p) => p.key?.name !== 'use' && p.key?.name !== 'provide')
    if (!bad) return
    const key = bad.key?.name ?? 'key'
    throw new Error(
      `'$context' cannot be destructured — '${key}' would always be undefined. ` +
      `Read each value on its own line: 'const ${key} = $context.${key}'.`
    )
  }

  const sweep = (node, inFn = false) => {
    if (!node || typeof node !== 'object') return
    inFn = inFn || isFn(node)
    refuseContextPattern(node)
    const unblessed = inFn ? null : sugarObject(node)
    if (unblessed && !blessed.has(unblessed)) {
      const key = node.property?.name
      if (key !== 'use' && key !== 'provide') {
        throw new Error(
          `'$context.${key}' is compiled, and only as a whole top-level statement. ` +
          `Read it with 'const ${key} = $context.${key}' or provide it with '$context.${key} = value'; ` +
          `anywhere else it reads and writes a property of the one object every component shares.`
        )
      }
    }
    for (const k of Object.keys(node)) {
      if (k === 'label') continue
      if ((k === 'key' || k === 'property') && !node.computed) continue
      const c = node[k]
      const visit = (n) => {
        if (!n || typeof n !== 'object' || !n.type) return
        if (n.type === 'Identifier' && !blessed.has(n)) {
          if (n.name === '$mounted') throw new Error(MOUNTED_FIX)
          // Every surviving `$context` is the runtime object, which is a real
          // export and works — it just needs its local declared.
          if (n.name === '$context') needsContextLocal = true
        }
        sweep(n, inFn)
      }
      if (Array.isArray(c)) c.forEach(visit)
      else visit(c)
    }
  }
  sweep(ast)

  return { mountedVars, needsContextLocal, MOUNTED_FIX }
}

/**
 * The template half of the same rule (`FJS-477`).
 *
 * The `$.x` → `$x` rewrite is script-only, so a template keeps `$.context.key`
 * and reads it off the door object — where the key is not a context key at all
 * but a property of `{ use, provide }`, answering `undefined` where the door
 * member exists and throwing where it does not. The sugar is a compile step and
 * a template expression is not compiled that way, so it is refused with the
 * script form named.
 *
 * `$.context.use(…)` and `$.context.provide(…)` are the runtime object and are
 * fine anywhere; they only need the local, which the caller requires.
 */
function refuseCompiledDoorInTemplate(source) {
  const template = templateExpressions(source)

  const timer = template.match(DECLARED_TIMER_RX)
  if (timer) {
    return `'$.${timer[1]}' is declared at the top level of <script>, like an effect, and cannot be ` +
      `called from the template. ${TIMER_GATES}.`
  }

  if (/(?<![\w$])\$\.?mounted\b/.test(template)) {
    return `'$.mounted' is not readable from the template — it is the gate, not a value. ` +
      `Write 'const ready = $.mounted(fn)' in the script and reference 'ready'.`
  }

  // Both spellings, because the sugar (`FJS-D135`) did not make the sugar-ness
  // go away: `$context.k` in a template is the same silent `undefined` that
  // `$.context.k` was, and the bare form is the one people will now write.
  const hit = template.match(/(?<![\w$])\$\.?context(?:\??\.(\w+)|\s*(?:\?\.)?\[\s*(?:(['"])(\w+)\2)?)/)
  const key = hit?.[1] ?? hit?.[3]
  if (hit && !key) {
    return `'$context[…]' is compiled and the compile step is script-only, and it takes a key by name. ` +
      `Read it once in the script with '$context.use(key)' and call what that returns in the template.`
  }
  if (hit && key !== 'use' && key !== 'provide') {
    return `'$context.${key}' is compiled and the compile step is script-only. ` +
      `Read it once in the script — 'const ${key} = $context.${key}' — and use that name in the template.`
  }

  return null
}

const DECLARED_TIMER_RX = /(?<![\w$])\$\.(after|every)\b/
const TIMER_GATES = `A timer is controlled by its declaration, not by a handle: gate it with ` +
  `'when' and re-arm it with 'key' — $.after(300, search, { key: query }), ` +
  `$.every(5000, load, { when: visible })`

/** The `$.after`/`$.every` call a top-level statement is, or null. */
function declaredTimerCall(node) {
  const call = node?.type === 'ExpressionStatement' ? node.expression : null
  const callee = call?.type === 'CallExpression' ? call.callee : null
  if (callee?.type !== 'MemberExpression' || callee.computed) return null
  if (callee.object?.type !== 'Identifier' || callee.object.name !== '$') return null
  const verb = callee.property?.name
  return verb === 'after' || verb === 'every' ? { call, verb } : null
}

/**
 * `$.after`/`$.every` are declarations, like an effect (`FJS-D2059`). Called
 * from a handler, each call would arm one more timer that nothing re-arms or
 * gates, which is the hand-written `setTimeout` again with a new name.
 */
function refuseNestedTimers(ast) {
  const declared = new Set()
  for (const n of ast.body) {
    const hit = declaredTimerCall(n)
    if (!hit) continue
    const { call, verb } = hit
    if (call.arguments.length < 2 || call.arguments.length > 3) {
      throw new Error(`'$.${verb}' takes (ms, fn) or (ms, fn, { key, when }); this call passes ${call.arguments.length}.`)
    }
    declared.add(call.callee)
  }
  const walk = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) { node.forEach(walk); return }
    if (
      node.type === 'MemberExpression' && !node.computed && !declared.has(node) &&
      node.object?.type === 'Identifier' && node.object.name === '$' &&
      (node.property?.name === 'after' || node.property?.name === 'every')
    ) {
      throw new Error(
        `'$.${node.property.name}' is declared at the top level of <script>, like an effect, ` +
        `and returns nothing — it cannot be called inside a function or used as a value. ${TIMER_GATES}.`
      )
    }
    for (const key of Object.keys(node)) {
      const child = node[key]
      if (child && typeof child === 'object') walk(child)
    }
  }
  ast.body.forEach(walk)
}

/**
 * A raw timer in a `.mesa` script is one the runtime clock does not own, so a
 * drive cannot hold it still and a test falls back to real time (`FJS-D2060`).
 * Only the arming call warns; the clear follows it.
 */
function warnRawTimers(ctx, scriptAST) {
  const RAW = new Set(['setTimeout', 'setInterval'])
  const HOSTS = new Set(['window', 'globalThis', 'self'])
  const found = []
  const walk = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) { node.forEach(walk); return }
    if (node.type === 'CallExpression') {
      const c = node.callee
      const name =
        c?.type === 'Identifier' ? c.name
        : c?.type === 'MemberExpression' && !c.computed && c.object?.type === 'Identifier' && HOSTS.has(c.object.name)
          ? c.property?.name
          : null
      if (RAW.has(name)) found.push(name)
    }
    for (const key of Object.keys(node)) {
      const child = node[key]
      if (child && typeof child === 'object') walk(child)
    }
  }
  walk(scriptAST)
  const moduleSrc = ctx.scriptModuleNodes?.[0]?.content
  if (moduleSrc && /\bset(Timeout|Interval)\b/.test(moduleSrc)) {
    try { walk(acorn.parse(moduleSrc, { ecmaVersion: 'latest', sourceType: 'module' })) } catch { /* the module's own parse reports it */ }
  }
  for (const name of new Set(found)) {
    const n = found.filter((f) => f === name).length
    const declared = name === 'setTimeout' ? '$.after' : '$.every'
    ctx.analysis.warnings.push(
      `${name}() is called ${n === 1 ? 'once' : n + ' times'} in this component's <script>. A raw timer ` +
      `is not on Mesa's clock, so a test or a drive cannot hold it still, and nothing cancels it ` +
      `when the component unmounts. Declare it with ${declared}(ms, fn, { key, when }) at the top level of ` +
      `<script>: 'when' gates it and a change of 'key' re-arms it` +
      (name === 'setTimeout' ? `; a sleep is 'await $.sleep(ms)', which works anywhere in <script>` : '') +
      ` (FJS-D2060).`
    )
  }
}

/**
 * `$` may not be destructured, aliased or shadowed (FJS-D132).
 *
 * Three ways to lose the door, all of which compile:
 *
 *   const { props } = $   — `$.async` is assigned after the head has run, so a
 *                           destructure at script top reads undefined; and the
 *                           compiler tracks `$.x`, never a copy of it.
 *   const d = $           — the four compiled members are recognized as `$.x`
 *                           and nothing else, so `d.context.k = 1` silently
 *                           assigns to the shared context object.
 *   let $ = …             — the door still exists and now points elsewhere.
 *
 * The walk is deep rather than top-level, because a parameter named `$` shadows
 * just as completely as a declaration does. Two things wearing the same
 * character are deliberately NOT bindings and must survive: the reactive label
 * `$:` / `$_name:`, which lives in JavaScript's separate label namespace, and a
 * property that happens to be called `$`.
 */
function refuseDollarMisuse(ast) {
  const refuse = (what, fix) => {
    throw new Error(`'$' cannot be ${what}. ${fix}`)
  }
  const bindsDollar = (node) => {
    if (!node) return false
    if (node.type === 'Identifier') return node.name === '$'
    if (node.type === 'ObjectPattern') return node.properties.some((pr) => bindsDollar(pr.value ?? pr.argument))
    if (node.type === 'ArrayPattern') return node.elements.some(bindsDollar)
    if (node.type === 'AssignmentPattern') return bindsDollar(node.left)
    if (node.type === 'RestElement') return bindsDollar(node.argument)
    return false
  }

  const walk = (node) => {
    if (!node || typeof node !== 'object') return

    if (node.type === 'VariableDeclarator') {
      if (node.init?.type === 'Identifier' && node.init.name === '$') {
        if (node.id.type === 'ObjectPattern' || node.id.type === 'ArrayPattern') {
          refuse('destructured', `Reach through it — '$.props', '$.onMount' — so the compiler can see which member you used.`)
        }
        refuse('aliased', `Write '$.x' where you need it; a copy is not tracked.`)
      }
      if (bindsDollar(node.id)) refuse('declared', `It is the component's own door.`)
    }
    if ((node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') && node.id?.name === '$') {
      refuse('declared', `It is the component's own door.`)
    }
    if (node.params?.some(bindsDollar)) refuse('used as a parameter name', `It is the component's own door.`)
    if (node.type === 'CatchClause' && bindsDollar(node.param)) {
      refuse('used as a catch binding', `It is the component's own door.`)
    }
    if (node.type === 'ImportDeclaration' && node.specifiers?.some((sp) => sp.local?.name === '$')) {
      refuse('imported', `It is the component's own door.`)
    }
    if (node.type === 'AssignmentExpression' && node.left?.type === 'Identifier' && node.left.name === '$') {
      refuse('assigned to', `It is the component's own door.`)
    }

    // Reaching THROUGH the door is the only legal mention of it, so `$.props`
    // is walked past without descending onto the `$` itself. Everything else
    // that names `$` is a reference to the object — passing it, returning it,
    // defaulting a parameter to it — and each one hands out a copy the compiler
    // cannot follow. Catching them here rather than case by case is what closed
    // `function f({ x } = $)`, a destructure wearing a default value.
    const skipObject =
      node.type === 'MemberExpression' &&
      node.object?.type === 'Identifier' && node.object.name === '$'

    for (const key of Object.keys(node)) {
      // `$:` is a label, which JavaScript keeps in its own namespace — it is
      // not a binding and never shadows anything.
      if (key === 'label') continue
      // `{ $: 1 }` and `obj.$` name a property, not a variable.
      if (key === 'key' && !node.computed) continue
      if (key === 'property' && !node.computed) continue
      if (key === 'object' && skipObject) continue
      const child = node[key]
      // Applied through one visitor so an array child is checked too — an
      // argument list is an array, and `f($)` walked straight past.
      const visit = (n) => {
        if (!n || typeof n !== 'object' || !n.type) return
        if (n.type === 'Identifier' && n.name === '$') {
          refuse('used as a value', `Reach through it — '$.props', '$.onMount' — so the compiler can see which member you used.`)
        }
        walk(n)
      }
      if (Array.isArray(child)) child.forEach(visit)
      else visit(child)
    }
  }
  ast.body.forEach(walk)
}

// Every DOTTED dep any `$:` form names, in one list: a bare path watch, a
// handler's dep list, an ordered group's entries. The root of each is an object
// something can push through, and two passes need to know that — the analyzer,
// to decide a `const` reading it is a derivation rather than a value read once,
// and the emitter, to declare the proxy. Deriving it twice is how the two
// drifted: the emitter merged all three lists (`FJS-599`) and the analyzer's
// seed went on reading `watchPaths` alone, so `$: page.query, () => load()`
// subscribed at runtime while `const urlQuery = { ...page.query }` beside it
// compiled to a plain const and the filter bar above the table never moved
// (`FJS-1065`).
//
// A BARE dep on a local is not here. Registering a proxy for it would change
// its accessor from `$$runtime.get($$sig_a)` to `$$proxy_a`, which is the
// deep-watch opt-in only the bare `$: a` form should trigger — and that form
// arrives as a watchPath. The emitter reads a bare local dep only where a root
// already exists.
//
// A bare dep on an IMPORT is here. An import has no signal to fall back on, so
// leaving it out compiled `$: store, () => f()` to a read of an inert object:
// the handler never ran again and nothing said so, while `$: store.x, () => f()`
// beside it worked (`FJS-1339`). The whole-object watch is the only thing the
// dep can mean.
function dottedWatchDeps(watchPaths, watchHandlers, watchGroups, isImport) {
  const counts = (d) => d.includes('.') || isImport(d)
  return [
    ...watchPaths.map((p) => p.path),
    ...watchHandlers.flatMap((wh) => wh.deps.filter(counts)),
    ...watchGroups
      .flatMap((g) => g.entries.flatMap((e) => e.deps))
      .filter(counts),
  ]
}

// A `$:` path as its root and the dotted rest, with `?.` read as `.`.
function splitWatchPath(path) {
  const norm = path.replace(/\?\./g, '.')
  const i = norm.indexOf('.')
  return i >= 0 ? { root: norm.slice(0, i), dotPath: norm.slice(i + 1) } : { root: norm, dotPath: '' }
}

// The signal a watch on `path` reads, in the one spelling the declarations and
// every reference share. It was built by hand at six sites, and two of them
// sliced before normalizing, so `$: (server?.status, …)` referenced
// `$$watch_server__status` beside a declared `$$watch_server_status` (`FJS-599`,
// `FJS-1025`).
function watchSigName(path) {
  const { root, dotPath } = splitWatchPath(path)
  // `a.b_c` and `a.b.c` are two paths, so a `_` the author wrote is marked.
  const name = [root, ...(dotPath ? dotPath.split('.') : [])].map((seg) => seg.replace(/_/g, '_$')).join('_')
  return `$$watch_${name}`
}

// Whether `root` reads through a watch proxy: `$$proxy_x` for an import or a
// const, `$$proxy_x()` for a signal-backed `let` or prop.
const isProxyAccessor = (acc, root) => acc === `$$proxy_${root}` || acc === `$$proxy_${root}()`

const watchRootsOf = (paths) => new Set(paths.map((path) => splitWatchPath(path).root))


// Methods that answer an array on everything that has them, so `date.split('-')` needs no iterable read.
const LIST_METHODS = new Set(['split', 'slice', 'concat', 'sort'])

/** Pass of analyzeScript: the destructuring expanders and the redeclaration guard the declaration scan shares. */
function declarationHelpers(raw, st) {
  const { vars, errors, warnings, passthroughDeclStarts } = st

  /**
   * Expand a destructuring declarator into synthetic flat identifier entries
   * in `vars`, as if the developer had written individual member-access consts.
   *
   *   const {name, age}   = source  →  const name = source.name
   *                                     const age  = source.age
   *   const {name: alias} = source  →  const alias = source.name
   *   const {name = 'X'}  = source  →  const name = source.name ?? 'X'
   *   const [a, b]        = source  →  const a = source[0]
   *                                     const b = source[1]
   *   const {[dyn]: v}    = source  →  WARNING + passthrough
   *
   * @param {object} pattern  Acorn ObjectPattern or ArrayPattern node
   * @param {string} initExpr Access expression for the RHS (e.g. 'source', 'source.totals')
   * @param {string} kind     'let' | 'const' | 'var'
   * @param {object} node     Original VariableDeclaration node (for nodeStart/nodeEnd)
   * @returns {boolean} true if fully expanded, false if a computed key forced passthrough
   */
  const orDefault = (read, right) =>
    `((${read}) !== undefined ? (${read}) : (${raw.slice(right.start, right.end)}))`

  const expandPattern = (pattern, initExpr, kind, node) => {
    // An awaited value is `undefined` until its load lands, and the author has
    // no place in a pattern to write the `?.` a named one would be read with.
    const soft = kind === 'const' && vars[initExpr]?.initNode?.type === 'AwaitExpression' ? '?.' : ''
    if (pattern.type === 'ObjectPattern') {
      for (const prop of pattern.properties) {
        // Rest element: { ...rest }
        if (prop.type === 'RestElement') {
          warnings.push(
            `Rest element in destructuring is not expanded by Mesa — ` +
            `'${raw.slice(prop.start, prop.end)}' emitted as plain JS`
          )
          passthroughDeclStarts.add(node.start)
          return false
        }
        // Computed key: { [expr]: val }
        if (prop.computed) {
          const keyStr = raw.slice(prop.key.start, prop.key.end)
          warnings.push(
            `Computed destructuring key '[${keyStr}]' cannot be statically expanded — ` +
            `emitted as plain JS. Consider: const val = source[${keyStr}]`
          )
          passthroughDeclStarts.add(node.start)
          return false
        }

        const keyName = prop.key.name ?? prop.key.value
        const memberExpr = IDENT.test(keyName)
          ? `${initExpr}${soft || '.'}${keyName}`
          : `${initExpr}${soft}[${JSON.stringify(keyName)}]`

        // { name: pattern } — recurse for nested destructuring
        if (
          prop.value.type === 'ObjectPattern' ||
          prop.value.type === 'ArrayPattern'
        ) {
          const ok = expandPattern(prop.value, memberExpr, kind, node)
          if (!ok) return false
          continue
        }
        if (prop.value.type === 'AssignmentPattern' && prop.value.left.type !== 'Identifier') {
          if (!expandPattern(prop.value.left, orDefault(memberExpr, prop.value.right), kind, node)) return false
          continue
        }

        // { name: alias } or { name } (shorthand, value is Identifier)
        // { name = default } (AssignmentPattern)
        let localName, syntheticInit

        if (prop.value.type === 'AssignmentPattern') {
          // { name = defaultValue }
          localName = prop.value.left.name
          const defaultSrc = raw.slice(prop.value.right.start, prop.value.right.end)
          syntheticInit = `(${memberExpr}) !== undefined ? (${memberExpr}) : (${defaultSrc})`
        } else {
          // { name } or { name: alias }
          localName = prop.value.name
          syntheticInit = memberExpr
        }
        if (refuseRedeclaration(localName, node)) continue

        vars[localName] = {
          name: localName,
          kind,
          initRaw: syntheticInit,
          // Synthetic initNode — null because we built the expression ourselves.
          // Dep detection in Pass 2 will parse initRaw from scratch.
          initNode: null,
          _syntheticInit: syntheticInit,
          deps: [],
          isExport: false,
          isDerived: false,
          isAsync: false,
          isProp: false,
          nodeStart: node.start,
          nodeEnd: node.end
        }
      }
      return true
    }

    if (pattern.type === 'ArrayPattern') {
      pattern.elements.forEach((el, idx) => {
        if (!el) return // holes: const [,second] = arr

        // Rest element: [...rest]
        if (el.type === 'RestElement') {
          warnings.push(
            `Rest element in array destructuring is not expanded by Mesa — ` +
            `'${raw.slice(el.start, el.end)}' emitted as plain JS`
          )
          passthroughDeclStarts.add(node.start)
          return
        }

        const memberExpr = `${initExpr}${soft}[${idx}]`

        // Nested pattern
        if (el.type === 'ObjectPattern' || el.type === 'ArrayPattern') {
          expandPattern(el, memberExpr, kind, node)
          return
        }
        if (el.type === 'AssignmentPattern' && el.left.type !== 'Identifier') {
          expandPattern(el.left, orDefault(memberExpr, el.right), kind, node)
          return
        }

        // Default: [a = default]
        let localName, syntheticInit
        if (el.type === 'AssignmentPattern') {
          localName = el.left.name
          const defaultSrc = raw.slice(el.right.start, el.right.end)
          syntheticInit = `(${memberExpr}) !== undefined ? (${memberExpr}) : (${defaultSrc})`
        } else {
          localName = el.name
          syntheticInit = memberExpr
        }
        if (refuseRedeclaration(localName, node)) return

        vars[localName] = {
          name: localName,
          kind,
          initRaw: syntheticInit,
          initNode: null,
          _syntheticInit: syntheticInit,
          deps: [],
          isExport: false,
          isDerived: false,
          isAsync: false,
          isProp: false,
          nodeStart: node.start,
          nodeEnd: node.end
        }
      })
      return !passthroughDeclStarts.has(node.start)
    }

    return true
  }

  /**
   * What a pattern's names read from. An init that is not a plain path is bound
   * once to a synthetic var of its own, because pasting it into each member
   * read ran `f()` once per name and the names came from different results —
   * two list handles from one `r.tethered()`, two record views from one
   * `r.record(id)` with `release` freeing only the second (`FJS-2138`).
   */
  const patternSource = (init, extra, node, pattern) => {
    const src = raw.slice(init.start, init.end)
    if (init.type === 'Identifier' || memberPath(init)) {
      return pattern.type === 'ArrayPattern' && vars[src]?.initNode?.type === 'NewExpression' ? arraySource(src, pattern, node) : src
    }
    const name = `$$pattern_${init.start}`
    vars[name] = {
      name,
      kind: 'const',
      initRaw: src,
      initNode: init,
      deps: [],
      isExport: false,
      isDerived: false,
      isAsync: false,
      isProp: false,
      ...extra,
      nodeStart: node.start,
      nodeEnd: node.end
    }
    const isList = pattern.type !== 'ArrayPattern' || init.type === 'ArrayExpression' || init.type === 'AwaitExpression' ||
      (init.type === 'CallExpression' && LIST_METHODS.has(init.callee.property?.name))
    return isList ? name : arraySource(name, pattern, node)
  }

  // `[a, b]` takes from any iterable, and a Set or a generator has no `[0]`.
  // Destructured once, for only as many as the pattern names: a second pass
  // over a generator starts where the first stopped, and one may never end.
  const arraySource = (src, pattern, node) => {
    const name = `$$items_${node.start}_${pattern.start}`
    const slots = pattern.elements.map((_, i) => `$$${i}`).join(', ')
    const take = `Array.isArray(${src}) || !${src}?.[Symbol.iterator] ? ${src} : (([${slots}]) => [${slots}])(${src})`
    vars[name] = {
      name,
      kind: 'const',
      takesFrom: src,
      initRaw: take,
      initNode: null,
      _syntheticInit: take,
      deps: [],
      isExport: false,
      isDerived: false,
      isAsync: false,
      isProp: false,
      nodeStart: node.start,
      nodeEnd: node.end
    }
    return name
  }

  /**
   * The names a destructuring pattern binds, and whether `expandPattern` can
   * express all of it (`flat`): a rest element or a computed key cannot be
   * written as one member read per name.
   */
  const patternBindings = (pattern) => {
    const names = []
    let flat = true
    const walk = (p) => {
      if (!p) return
      if (p.type === 'Identifier') names.push(p.name)
      else if (p.type === 'AssignmentPattern') {
        walk(p.left)
      } else if (p.type === 'ObjectPattern') {
        for (const prop of p.properties) {
          if (prop.type === 'RestElement') { flat = false; walk(prop.argument) }
          else {
            if (prop.computed) flat = false
            walk(prop.value)
          }
        }
      } else if (p.type === 'ArrayPattern') {
        for (const el of p.elements) {
          if (el?.type === 'RestElement') { flat = false; walk(el.argument) }
          else walk(el)
        }
      } else flat = false
    }
    walk(pattern)
    return { names, flat }
  }

  // A `$:` assignment IS a declaration, and it is the only one JavaScript does
  // not know about — acorn refuses every other redeclaration at parse time, so
  // `let x` twice never reaches here. This pass walks `ast.body` in source
  // order, so the guard on the `$:` side only fires when the declaration comes
  // FIRST; the other way round the plain declaration overwrote the entry and
  // the writable derived vanished with nothing said.
  const refuseRedeclaration = (name, node) => {
    if (!vars[name]?.isWritableDerived) return false
    errors.push({
      message: `'${name}' is already declared by '$: ${name} = ...'. ` +
        `A '$:' assignment is the declaration — remove the let/const/var, or drop the '$:' line.`,
      pos: node?.start ?? null
    })
    return true
  }

  return { expandPattern, patternSource, patternBindings, refuseRedeclaration }
}

/** Pass of analyzeScript: the names every import declaration binds. */
function collectImportedNames(ast) {
  // Pre-scan for import names so $: label parsing (also in Pass 1) can
  // distinguish imported identifiers from locally-declared functions.
  // An imported name in $: (a, b) is a path watch, never a handler.
  const importedNameSet = new Set()
  for (const node of ast.body) {
    if (node.type === 'ImportDeclaration') {
      for (const s of node.specifiers) importedNameSet.add(s.local.name)
    }
  }

  return importedNameSet
}

/** Pass of analyzeScript: refuses a `$:` label below the top level (RULE 1). */
function refuseNestedReactiveLabels(raw, ast) {
  // RULE 1, enforced. Pass 1 below only ever looks at `ast.body`, so a nested
  // `$:` reached the emitter untouched and compiled to a label nobody reads.
  for (const node of ast.body) {
    const isTopLevelLabel =
      node.type === 'LabeledStatement' && node.label?.name?.startsWith('$')
    // Walk INTO a top-level `$:` — its own body is legitimate, a `$:` nested
    // inside it is not.
    for (const nested of collectReactiveLabels(isTopLevelLabel ? node.body : node)) {
      const src  = raw.slice(nested.start, nested.end).split('\n')[0].trim()
      const shown = src.length > 60 ? src.slice(0, 57) + '...' : src
      // Thrown rather than pushed: everything in `errors` is downgraded to a
      // warning at the call site, and a warning is what this already was —
      // the module parses, runs, and renders a plausible number that is right
      // once and stale for ever. Refusing costs 0 of 397 .mesa files in this
      // workspace, and the correction is one line.
      throw new Error(
        `'${shown}' — '$:' is top-level only (RULE 1). Inside a function, a block or a ` +
        `callback it compiles to a JavaScript label and assigns once, so the value is ` +
        `right on the first call and stale after it, with nothing said. Move it to the ` +
        `top level of the <script>, or write a plain assignment if a one-shot write is ` +
        `what you meant.`
      )
    }
  }
}

/** Pass of analyzeScript: one top-level statement that declares an import, a `$context` provide, an export, a `let`, `const` or `var`. */
function collectDeclaration(node, raw, st, helpers) {
  const { vars, imports, errors, passthroughDeclStarts, contextProvides, exportedMembers } = st
  const { expandPattern, patternSource, refuseRedeclaration } = helpers

  if (node.type === 'ImportDeclaration') {
    imports.push(node)
    return
  }

  // $context.key = expr  — context provide
  if (
    node.type === 'ExpressionStatement' &&
    node.expression.type === 'AssignmentExpression' &&
    node.expression.operator === '=' &&
    node.expression.left?.type === 'MemberExpression' &&
    node.expression.left.object?.type === 'Identifier' &&
    node.expression.left.object.name === '$context' &&
    !node.expression.left.computed &&
    node.expression.left.property?.type === 'Identifier'
  ) {
    const key     = node.expression.left.property.name
    const initRaw = raw.slice(node.expression.right.start, node.expression.right.end)
    if (contextProvides.some((c) => c.key === key)) {
      errors.push({
        message: `'$context.${key}' is provided twice. One component provides a key once, and the value ` +
          `follows what it reads: write the whole of it on one line.`,
        pos: node.start,
      })
    }
    // initNode is what lets the emitter run rewriteAssignments over the value.
    contextProvides.push({ key, initRaw, initNode: node.expression.right, nodeStart: node.start })
    passthroughDeclStarts.add(node.start)
    return
  }

  // export function name() {…} — a method on the component's instance API
  // (VISION §10.2 / RULE 36). The declaration itself is emitted like any other
  // top-level function; what `export` adds is the registration that puts it on
  // whatever `bind:this` hands the parent.
  if (
    node.type === 'ExportNamedDeclaration' &&
    node.declaration?.type === 'FunctionDeclaration'
  ) {
    const name = node.declaration.id?.name
    if (name) exportedMembers.push({ name })
    return
  }

  // `export default` / `export * from`. Neither carries a declaration, so
  // the check below walked past both and the statement was emitted VERBATIM
  // inside the component function — where acorn refuses it as 'import and
  // export may only appear at the top level', at a line of generated code
  // the author never wrote. The component itself is the module's default
  // export; there is no second one to give away (RULE 56).
  if (node.type === 'ExportDefaultDeclaration' || node.type === 'ExportAllDeclaration') {
    const form = node.type === 'ExportDefaultDeclaration' ? 'export default' : 'export *'
    errors.push({
      message: `'${form}' — an instance <script> exports only props (\`export let\`, ` +
        `\`const\`, \`var\`) and methods (\`export function\`); the component is already the module's ` +
        `default export. Module-scope exports go in <script module>.`,
      pos: node.start
    })
    return
  }

  // Every other export form. They were dropped in silence, which is how a
  // component could reference its own exported function from its template and
  // throw ReferenceError on the first interaction with nothing to read.
  if (
    node.type === 'ExportNamedDeclaration' &&
    node.declaration?.type !== 'VariableDeclaration'
  ) {
    errors.push({
      message: `'${raw.slice(node.start, Math.min(node.end, node.start + 40)).split('\n')[0].trim()}' — ` +
        `an instance <script> exports only props (\`export let\`, \`const\`, \`var\`) ` +
        `and methods (\`export function\`). Module-scope exports go in <script module>.`,
      pos: node.start
    })
    return
  }

  if (
    node.type === 'ExportNamedDeclaration' &&
    node.declaration?.type === 'VariableDeclaration'
  ) {
    const decl = node.declaration
    for (const d of decl.declarations) {
      if (d.id.type !== 'Identifier') {
        errors.push({
          message: `'export ${decl.kind} ${raw.slice(d.id.start, d.id.end)}' — a prop is declared by name, one each. ` +
            `Write ${patternBindingNames([d.id]).map((n) => `'export ${decl.kind} ${n}'`).join(', ')}, ` +
            `or drop 'export' to destructure a local value.`,
          pos: node.start
        })
        continue
      }
      const name = d.id?.name
      if (!name) continue
      if (refuseRedeclaration(name, node)) continue
      vars[name] = {
        name,
        kind: decl.kind,
        initRaw: d.init ? raw.slice(d.init.start, d.init.end) : undefined,
        initNode: d.init,
        deps: [],
        isExport: true,
        isDerived: false,
        isAsync: false,
        isProp: true,   // all export let/const/var are props; kind determines mutability
        nodeStart: node.start,
        nodeEnd: node.end
      }
    }
    return
  }

  if (node.type === 'VariableDeclaration') {
    for (const d of node.declarations) {
      const name = d.id?.name
      if (!name) {
        // Pattern declarator — attempt to expand into flat identifier vars.
        if (d.id.type === 'ObjectPattern' || d.id.type === 'ArrayPattern') {
          const initExpr = d.init ? patternSource(d.init, { snapshot: node.kind === 'var', declaredAs: node.kind, written: raw.slice(d.id.start, d.id.end) }, node, d.id) : 'undefined'
          // The bound temporary is what a dev build inspects for getters (FJS-D667).
          if (d.id.type === 'ObjectPattern' && vars[initExpr] && !vars[initExpr].destructured) {
            const keys = d.id.properties
              .filter((p) => p.type === 'Property' && !p.computed)
              .map((p) => p.key.name ?? String(p.key.value))
            vars[initExpr].destructured = { keys, site: raw.slice(node.start, node.end).replace(/\s+/g, ' ').trim() }
          }
          // The names stand for the load they came from: a boundary reading one waits on it.
          if (d.init?.type === 'AwaitExpression' && node.kind === 'const') vars[initExpr].bound = [...patternNames(d.id)]
          expandPattern(d.id, initExpr, node.kind, node)
        } else {
          passthroughDeclStarts.add(node.start)
        }
        continue
      }
      if (refuseRedeclaration(name, node)) continue

      // $context.key consume — let/const/var name = $context.key
      const init = d.init
      if (
        init?.type === 'MemberExpression' &&
        init.object?.type === 'Identifier' &&
        init.object.name === '$context' &&
        !init.computed &&
        init.property?.type === 'Identifier'
      ) {
        const contextKey = init.property.name
        // Do NOT add to passthroughDeclStarts — the original `const x = $context.key`
        // must be suppressed so the compiler-generated track() version is the only
        // declaration emitted. Passthrough would re-declare x with `$context.key`
        // (undefined at runtime), overwriting the reactive signal.
        vars[name] = {
          name,
          kind: node.kind,
          initRaw: raw.slice(init.start, init.end),
          initNode: init,
          deps: [],
          isExport: false,
          isDerived: node.kind === 'const' || node.kind === 'let',
          isAsync: false,
          isProp: false,
          isContextConsume: true,
          contextKey,
          nodeStart: node.start,
          nodeEnd: node.end
        }
        continue
      }

      vars[name] = {
        name,
        kind: node.kind,
        initRaw: d.init ? raw.slice(d.init.start, d.init.end) : undefined,
        initNode: d.init,
        deps: [],
        isExport: false,
        isDerived: false,
        isAsync: false,
        isProp: false,
        nodeStart: node.start,
        nodeEnd: node.end
      }
    }
  }
}

/** Pass of analyzeScript: a `$: { }` block, an ordered watch group or an auto-tracked effect. */
function collectLabelBlock(body, debugName, raw, st) {
  const { watchGroups, effects, errors } = st

  // Check if this looks like an ordered watch group:
  // every statement is a SequenceExpression ending in a function.
  // If any statement is a bare expression, treat the whole block as
  // an auto-tracked side effect instead.
  const isWatchPair = (stmt) => {
    if (stmt.type !== 'ExpressionStatement') return false
    const e = stmt.expression
    if (e.type !== 'SequenceExpression') return false
    const lastE = e.expressions[e.expressions.length - 1]
    // Inside a block the handler must be an INLINE function. The bare form
    // (`$: dep, syncFn`) still accepts a function reference, but in a block
    // that shorthand is indistinguishable from a plain multi-value read:
    // `{ a, syncFn }` and `{ a, b }` have identical ASTs. Requiring `() =>`
    // here removes the ambiguity and costs one arrow per line in a form
    // whose whole purpose is ordering several handlers.
    return ['ArrowFunctionExpression', 'FunctionExpression'].includes(lastE.type)
  }
  const allAreWatchPairs = body.body.every(isWatchPair)

  // A block runs code. If its body provably does nothing — every statement
  // is a bare read — the author reached for braces to express a watch and
  // got silence instead: effects don't drive renders in Mesa, so an effect
  // with no side effect is unobservable.
  //
  // This is a compile error rather than a warning because it is decidable,
  // and because the previous behavior was worse than either: `$: { (a, b) }`
  // compiled to orderedGroup([{ deps: [a], handler: <value of b> }]) and
  // threw `fn is not a function` the first time `a` changed.
  // `[].every()` is true, so an empty block reads as "all watch pairs" —
  // check length explicitly.
  const looksLikeGroup = body.body.length > 0 && allAreWatchPairs
  if (!looksLikeGroup && _isInertBlock(body)) {
    const inner = raw.slice(body.start + 1, body.end - 1).trim()

    // Distinguish "you probably meant a handler" from "you probably meant
    // a watch". An unparenthesized sequence with an identifier tail is the
    // shape of an attempted `dep, handlerRef`, which blocks no longer take.
    const looksLikeHandlerRef = body.body.some((stmt) => {
      if (stmt.type !== 'ExpressionStatement') return false
      const e = stmt.expression
      if (e.type !== 'SequenceExpression') return false
      if (raw[e.start - 1] === '(') return false
      return e.expressions[e.expressions.length - 1].type === 'Identifier'
    })

    if (body.body.length === 0) {
      errors.push(
        `'$: { }' is empty. A '$: { }' block runs code; to watch values without a body, use '$: deps' instead.`
      )
    } else if (looksLikeHandlerRef) {
      const tail = inner.split(',').pop().trim()
      const head = inner.slice(0, inner.lastIndexOf(',')).trim()
      errors.push(
        `'$: { ${inner} }' does nothing. A handler inside a '$: { }' block must be an inline ` +
        `function — the reference shorthand is only available on the unbraced form, because ` +
        `'{ a, handler }' and '{ a, b }' are indistinguishable. ` +
        `If '${tail}' is a handler, write '${head}, () => ${tail}()'. ` +
        `If you meant to watch both values, drop the braces: '$: (${inner})'.`
      )
    } else {
      errors.push(
        `'$: { ${inner} }' does nothing — a '$: { }' block runs code, and this body only reads values. ` +
        `To watch these and re-render, drop the braces: '$: ${inner}'. ` +
        `To run something when they change, add a handler: '$: ${inner}, () => { ... }'.`
      )
    }
    return
  }

  // Beside ordinary code a pair is an expression whose function is never called.
  const pair = !looksLikeGroup && body.body.find(isWatchPair)
  if (pair) {
    const shown = shortRaw(raw.slice(pair.start, pair.end))
    errors.push({
      message: `'$: { … }' holds '${shown}', a watch with its handler, beside ordinary code, so the handler ` +
        `would never run. A block is all 'dep, () => …' lines or all code: ` +
        `move this one to its own '$: ${shown}'.`,
      pos: pair.start,
    })
    return
  }

  if (looksLikeGroup) {
    // Ordered watch group — all entries are dep, handler pairs.
    const entries = []
    for (const stmt of body.body) {
      const e = stmt.expression
      const seqExprs = e.expressions
      const lastE = seqExprs[seqExprs.length - 1]
      const depExprs = seqExprs.slice(0, -1)
      if (refuseValuelessDeps(depExprs, raw, errors)) continue
      if (depExprs.length === 1 && depExprs[0].type === 'CallExpression' && depExprs[0].callee.type === 'Identifier') {
        const call = raw.slice(depExprs[0].start, depExprs[0].end)
        errors.push({
          message: `'${call}, () => …' runs a handler after each call only as a '$:' line of its own. ` +
            `Move it out of the block: '$: ${call}, () => …'.`,
          pos: stmt.start,
        })
        continue
      }
      entries.push({
        deps: watchDeps(depExprs),
        reads: watchReads(depExprs, raw),
        takesValue: lastE.params.length > 0,
        isAsync: lastE.async || false,
        handlerRaw: raw.slice(lastE.start, lastE.end),
        depsRaw: depExprs.map((de) => raw.slice(de.start, de.end)).join(', ')
      })
    }
    if (entries.length > 0) {
      watchGroups.push({ entries, debugName })
    }
  } else {
    // Auto-tracked block effect — re-runs when any reactive dep changes.
    // `node` is what lets the emitter run rewriteAssignments over the
    // body; without it, writes inside the block are emitted as
    // `$$runtime.get($$sig_x) = …` and throw at runtime.
    effects.push({
      type: 'block',
      raw: raw.slice(body.start, body.end),
      node: body,
      debugName
    })
  }
}

// `const h = () => …` is a handler like `function h`; any other declared name is
// a value to watch.
const isConstFunction = (v) => v.kind === 'const' &&
  (v.initNode?.type === 'ArrowFunctionExpression' || v.initNode?.type === 'FunctionExpression')

/** Pass of analyzeScript: a `$: a, b` sequence, a post-call hook, a watch with a handler or a multi-path watch. */
function collectLabelSequence(node, expr, debugName, raw, st, importedNameSet) {
  const { vars, watchPaths, watchHandlers, postCallHooks, errors } = st

  const exprs = expr.expressions
  const lastEx = exprs[exprs.length - 1]
  const rest = exprs.slice(0, -1)
  // An Identifier is a handler only if it's NOT a known reactive variable
  // AND NOT an imported name. `$: dep, fn` is valid when fn is a locally-
  // declared function. `$: (a, b)` where a/b are imports or local lets
  // must go to Shape 3 (multi-path watch), not Shape 2 (watch+handler).
  const identIsHandler = lastEx.type === 'Identifier' &&
    (!vars[lastEx.name] || isConstFunction(vars[lastEx.name])) &&
    !importedNameSet.has(lastEx.name)
  const isHandler = [
    'ArrowFunctionExpression',
    'FunctionExpression',
  ].includes(lastEx.type) || identIsHandler
  // New shape: $: fn(), handler — post-execution hook
  // First element is a CallExpression on a local function.
  const firstEx = rest.length === 1 ? rest[0] : null
  if (
    isHandler &&
    firstEx?.type === 'CallExpression' &&
    firstEx.callee?.type === 'Identifier'
  ) {
    postCallHooks.push({
      fnName: firstEx.callee.name,
      handlerRaw: raw.slice(lastEx.start, lastEx.end),
      isAsync: lastEx.async || false,
      debugName,
      nodeStart: node.start,
      nodeEnd: node.end,
    })
    return
  }

  if (isHandler) {
    // Shape 2: $: dep, handler  or  $: (dep1, dep2), handler
    if (refuseValuelessDeps(rest, raw, errors)) return
    watchHandlers.push({
      deps: watchDeps(rest),
      reads: watchReads(rest, raw),
      isAsync: lastEx.async || false,
      handlerRaw: raw.slice(lastEx.start, lastEx.end),
      depsRaw: rest.map((e) => raw.slice(e.start, e.end)).join(', '),
      debugName,
      nodeStart: node.start,
      nodeEnd: node.end
    })
  } else {
    // Shape 3: $: (path1, path2)  — multi-path watch
    //
    // Everything here has to name a value. An element that names none is
    // refused rather than dropped: `$: o.x, doThing()` reads as a
    // watch+handler and is not one — a call is not a handler form (RULE
    // 7) — so it used to compile clean, register the watch and silently
    // discard the tail. `$: o.x, hits++` lost the author's statement
    // outright (`FJS-846`'s sibling, `FJS-848`).
    const flat = flattenSeq(exprs)
    const unnamed = flat.filter((e) => !memberPath(e))
    if (unnamed.length) {
      unnamed.forEach((e) => {
        const src = raw.slice(e.start, e.end)
        const isLast = e === flat[flat.length - 1]
        const deps = flat.slice(0, -1).map((d) => raw.slice(d.start, d.end)).join(', ')
        errors.push({
          message: isLast
            ? `'${src}' is the last element of a '$:' watch, which is the handler, and ` +
              `a handler must be a function (RULE 7). Write '$: ${deps}, () => ${src}'. ` +
              `As written it is neither a value to watch nor something that can be called, ` +
              `so nothing would run on a change.`
            : `'$: …' watches values, and '${src}' names none. Without a handler every element ` +
              `must be a variable or a dotted path.`,
          pos: e.start
        })
      })
      return
    }
    flat.forEach((e) => {
      const p = memberPath(e)
      if (refuseBagWatch(p, errors, e.start)) return
      watchPaths.push({
        path: p,
        soft: p.includes('?.'),
        debugName,
        nodeStart: node.start,
        nodeEnd: node.end
      })
    })
  }
}

/** Pass of analyzeScript: one top-level `$` label and the form it takes. */
function collectReactiveLabel(node, raw, st, helpers, importedNameSet) {
  const { vars, watchPaths, effects, errors } = st
  const { expandPattern, patternSource, patternBindings } = helpers

  const lbl = node.label.name

  // Only process Mesa reactive labels.
  if (!lbl.startsWith('$')) return

  // $: and $_name: are valid.
  // Any other $xxx: is reserved for future Mesa features — compiler error.
  const isBase   = lbl === '$'
  const isDebug  = lbl.startsWith('$_') && lbl.length > 2
  if (!isBase && !isDebug) {
    errors.push(
      `'${lbl}:' is reserved for future Mesa use. ` +
      `Use '$:' or '$_name:' (with underscore) for named effects.`
    )
    return
  }

  // The debug label name (without leading $_ ), or null for plain $:
  const debugName = isDebug ? lbl.slice(2) : null
  const body = node.body

  // Block form — $: { dep, handler \n dep, handler \n ... }
  // Each statement in the block must be a watch+handler expression statement.
  // The entries are collected as an ordered group and emitted as a single
  // orderedGroup() call — deps are subscribed individually but handlers run
  // in declared order, batched, once per flush.
  if (body.type === 'BlockStatement') {
    collectLabelBlock(body, debugName, raw, st)
    return
  }

  if (body.type !== 'ExpressionStatement') {
    // $: if / $: for / $: while etc. are not valid Mesa forms.
    // Use $: { if (...) { } } — the block form — for conditional side effects.
    if (body.type !== 'BlockStatement') {
      errors.push(
        `'$: ${body.type.replace('Statement', '').toLowerCase()} ...' is not a valid Mesa reactive form. ` +
        `Wrap it in a block: $: { ${raw.slice(body.start, body.end)} }`
      )
    }
    return
  }
  const expr = body.expression

  if (expr.type === 'SequenceExpression') {
    collectLabelSequence(node, expr, debugName, raw, st, importedNameSet)
    return
  }

  // Shape 4: $: path  or  $: identifier  — single path watch
  const p = memberPath(expr) || (expr.type === 'Identifier' ? expr.name : null)
  if (p) {
    if (refuseBagWatch(p, errors, expr.start)) return
    watchPaths.push({
      path: p,
      soft: p.includes('?.'),
      debugName,
      nodeStart: node.start,
      nodeEnd: node.end
    })
    return
  }

  // A bare read through a computed key is no path, and as an effect it would
  // run and change nothing.
  if (expr.type !== 'Literal' && _isInertBlock({ body: [body] })) {
    let at = expr
    while (at && !memberPath(at)) at = at.type === 'ChainExpression' ? at.expression : at.object
    const src = raw.slice(expr.start, expr.end)
    errors.push({
      message: `'$: ${src}' watches nothing: a watched path is names joined by dots, with no '[…]'.` +
        (at ? ` Write '$: ${raw.slice(at.start, at.end)}', which covers everything beneath it.` : ''),
      pos: expr.start,
    })
    return
  }

  // Shape 5: $: myVar = expr  — writable derived assignment.
  // Declares myVar as a writable signal whose value re-derives from expr
  // whenever its deps change, but can also be overridden manually.
  // myVar must not already be declared with let/const/var — the $: label
  // IS the declaration.
  if (
    expr.type === 'AssignmentExpression' &&
    expr.operator === '=' &&
    expr.left.type === 'Identifier'
  ) {
    const name = expr.left.name
    const rhsRaw = raw.slice(expr.right.start, expr.right.end)
    if (vars[name]) {
      errors.push({
        message: `'$: ${name} = ...' — '${name}' is already declared. ` +
          `Remove the existing let/const/var declaration.`,
        pos: node.start
      })
    } else {
      vars[name] = {
        name,
        kind: 'let',
        initRaw: rhsRaw,
        initNode: expr.right,
        deps: [],
        isExport: false,
        isDerived: false,    // pass 2 will detect deps and set this
        isAsync: false,
        isProp: false,
        isWritableDerived: true,  // flag for emitter to use createWritableSignal
        nodeStart: node.start,
        nodeEnd: node.end
      }
    }
    return
  }

  // Shape 5b: $: ({ a, b } = obj) / $: ([a, b] = pair) — the pattern's names
  // are the declaration, one writable derived each, expanded the way
  // `const { a, b } = obj` is. Names that are all declared already keep
  // the plain effect they always were.
  if (
    expr.type === 'AssignmentExpression' &&
    expr.operator === '=' &&
    (expr.left.type === 'ObjectPattern' || expr.left.type === 'ArrayPattern')
  ) {
    const { names, flat } = patternBindings(expr.left)
    const declared = names.filter((n) => vars[n])
    if (declared.length < names.length) {
      const first = names.find((n) => !vars[n])
      const rhs = raw.slice(expr.right.start, expr.right.end)
      if (declared.length) {
        errors.push(
          `'$: ${raw.slice(expr.left.start, expr.left.end)} = ...' — '${declared[0]}' is already declared ` +
          `but '${first}' is not. A '$:' pattern declares all of its names or none of them: ` +
          `declare all with let, or remove the let for '${declared[0]}'.`
        )
      } else if (!flat) {
        errors.push(
          `'$: ${raw.slice(expr.left.start, expr.left.end)} = ...' cannot declare a rest element or a ` +
          `computed key. Write one '$:' per name: '$: ${first} = ${rhs}.${first}'.`
        )
      } else {
        const before = new Set(Object.keys(vars))
        const rhsExpr = patternSource(expr.right, { kind: 'let', isWritableDerived: true }, node, expr.left)
        if (expandPattern(expr.left, rhsExpr, 'let', node)) {
          for (const n of names) if (!before.has(n) && vars[n]) vars[n].isWritableDerived = true
        }
      }
      return
    }
  }

  // Anything else (call expression, assignment, template literal, etc.)
  // is a $: auto-tracked side effect expression. Dependencies are detected
  // from the reactive variables referenced in the expression body.
  // The effect re-runs whenever any referenced reactive variable changes.
  effects.push({
    type: 'expression',
    raw: raw.slice(body.start, body.end),
    node: body,
    debugName
  })
}

/** Pass of analyzeScript: walks `ast.body` in source order, so a guard on one side sees what the other declared first. */
function collectTopLevel(raw, ast, st, helpers, importedNameSet) {
  for (const node of ast.body) {
    if (node.type === 'LabeledStatement') collectReactiveLabel(node, raw, st, helpers, importedNameSet)
    else collectDeclaration(node, raw, st, helpers)
  }
}

/** Pass of analyzeScript: each var's raw references and the bindings that can move on their own. */
function seedReactiveSet(ast, st) {
  const { vars, watchPaths, watchHandlers, watchGroups, imports } = st

  // ── Pass 2: detect deps and async ──────────────────────────────────────────
  // Raw references first: the reactive set is a transitive closure over them, so
  // every var's refs have to exist before any membership question is answerable.
  const rawRefs = {}
  for (const v of Object.values(vars)) {
    if (!v.initNode && v._syntheticInit) {
      try {
        const syntheticAst = acorn.parseExpressionAt(v._syntheticInit, 0, { ecmaVersion: 'latest' })
        rawRefs[v.name] = [...collectRefs(syntheticAst)]
      } catch (_) {
        rawRefs[v.name] = []  // unparseable synthetic — no deps
      }
      continue
    }
    if (!v.initNode) { rawRefs[v.name] = []; continue }
    if (v.initNode.type === 'AwaitExpression') {
      v.isAsync = true
      rawRefs[v.name] = [...collectRefs(v.initNode.argument)]
    } else {
      // `(await load()).rows` and `await load() || []` wait as much as a bare
      // `await load()` does. Wrapped, so an initializer that is itself an async
      // arrow is read as the function it is and not walked into.
      if (v.kind === 'const' && !v.isProp && _hasTopLevelAwait({ type: 'VariableDeclarator', init: v.initNode })) v.isAsync = true
      rawRefs[v.name] = [...collectRefs(v.initNode)]
    }
  }

  // Seed: the bindings that can MOVE on their own (FJS-D212). A `let` is a
  // signal, every prop is a signal the parent can push to, a `$context` read
  // moves when the provider does, and an awaited value arrives later. A local
  // `const` over static values is none of those — promoting it made its
  // initializer lazy, so `const handle = subscribe(id)` never subscribed when
  // nothing read `handle`.
  const reactiveSet = new Set(
    Object.values(vars)
      .filter((v) => v.kind === 'let' || v.isProp || v.isContextConsume || v.isAsync)
      .filter((v) => v.kind !== 'var')
      .map((v) => v.name)
  )
  // Also include imported names any `$:` form watches — they are the emitter's
  // proxy roots. A const that references one (e.g. `const style = themeNew`)
  // must be detected as derived so it gets a createMemo wrapper, not a static const.
  const importedHere = new Set(imports.flatMap((imp) => imp.specifiers.map((sp) => sp.local.name)))
  const isImport = (name) => !vars[name] && importedHere.has(name)
  watchRootsOf(dottedWatchDeps(watchPaths, watchHandlers, watchGroups, isImport)).forEach((root) => {
    if (!vars[root]) reactiveSet.add(root)  // only add imports, not local lets
  })
  return { rawRefs, reactiveSet }
}

/** Pass of analyzeScript: the names a call's result was bound to. */
function collectOpaqueValues(ast) {
  // Whether a name is PROMOTED and whether a binding over it is STATIC are two
  // decisions, and entangling them is what FJS-1070 was. `const list =
  // users.tethered()` is correctly not promoted — FJS-D212 keeps the initializer
  // eager, and EXTERNAL_REACTIVITY.md is why an imported call is not a door
  // reactivity comes through on its own — but what the call HANDED BACK may
  // hold getters over signals, so `{list.sortKey}` is not provably static.
  //
  // The downgrade in _renderGroup guessed from emitted text and answered by
  // the shape of the read: a call on a bare local was reactive, the identical
  // value behind a member was not. So one page had `<Table sortKey={list.sortKey} />`
  // moving — a prop is pushed from inside an effect — and `{list.sortKey}` in
  // the sentence beside it frozen, which reads as a data bug and sends the
  // reader to the service.
  //
  // Every name a call's result was bound to, then, including through a pattern:
  // `const { get: row } = r.record(id)` is the same fact one destructure along.
  const opaqueValues = new Set()
  // Whether the initializer's VALUE is a call's result — not whether a call
  // appears somewhere inside it. A blanket walk marks `const shown = (v) =>
  // JSON.stringify(v)`, whose body holds a call and whose value is a function
  // this script wrote, and basecamp's activity log was exactly that.
  const yieldsCall = (n) => {
    if (!n) return false
    switch (n.type) {
      case 'CallExpression': case 'NewExpression': case 'TaggedTemplateExpression': return true
      case 'AwaitExpression':       return yieldsCall(n.argument)
      case 'ChainExpression':       return yieldsCall(n.expression)
      case 'ConditionalExpression': return yieldsCall(n.consequent) || yieldsCall(n.alternate)
      case 'LogicalExpression':     return yieldsCall(n.left) || yieldsCall(n.right)
      case 'SequenceExpression':    return yieldsCall(n.expressions[n.expressions.length - 1])
      // `r.record(id).get` — the destructured half of the same fact.
      case 'MemberExpression':      return yieldsCall(n.object)
      default: return false
    }
  }
  const bindNames = (id, out) => {
    if (!id || typeof id !== 'object') return
    if (id.type === 'Identifier') { out.add(id.name); return }
    if (id.type === 'ObjectPattern') { id.properties.forEach((pr) => bindNames(pr.value ?? pr.argument, out)); return }
    if (id.type === 'ArrayPattern') { id.elements.forEach((el) => bindNames(el, out)); return }
    if (id.type === 'AssignmentPattern') { bindNames(id.left, out); return }
    if (id.type === 'RestElement') bindNames(id.argument, out)
  }
  // A top-level `function` is in no set the template classification reads,
  // so `{label('n')}` over `function label(p)` was written once while the
  // same call with no arguments, or to a `const` arrow, moved (FJS-4637).
  // What a call to it hands back may read a signal, which is this set's fact;
  // the script half is `callsLocal` in seedReactiveSet (FJS-1439).
  for (const node of ast.body) {
    const fn = node.type === 'ExportNamedDeclaration' ? node.declaration : node
    if (fn?.type === 'FunctionDeclaration' && fn.id) opaqueValues.add(fn.id.name)
  }
  for (const node of ast.body) {
    const decl = node.type === 'VariableDeclaration' ? node
      : node.type === 'ExportNamedDeclaration' && node.declaration?.type === 'VariableDeclaration' ? node.declaration
      : null
    if (!decl) continue
    for (const d of decl.declarations) if (yieldsCall(d.init)) bindNames(d.id, opaqueValues)
  }

  return { opaqueValues }
}

const isPattern = (v) => v.name.startsWith('$$pattern_')

/**
 * Whether `name` is `v` itself, or a name the pattern held by `v` binds. A
 * callback in the initializer may read either, and reading what it declares is
 * no dependency: `const { row } = make({ id: () => row.id })`.
 */
const isOwnName = (v, name, rawRefs) =>
  name === v.name || (isPattern(v) && !!rawRefs[name]?.includes(v.name))

/** How a callback in a pattern's initializer reads the names the pattern binds, or null when it reads none. */
function patternAccessors(ctx, v) {
  // A late dep is emitted after `v`, so it has no accessor to read it by yet.
  const names = [...(v.patternNames ?? []), ...(v.lateDeps ?? [])]
  if (!names.length) return null
  return Object.fromEntries(names.map((name) => {
    const own = ctx.analysis.vars[name]
    if (own.kind === 'let' || own.isAsync) return [name, `$$runtime.get($$sig_${name})`]
    return [name, own.isDerived ? `$$runtime.get(${name})` : name]
  }))
}

/** `track(1, 2)` hands over two arguments where the source said `(1, 2)`, one value. */
const wrapSequence = (code, node) => node?.type === 'SequenceExpression' ? `(${code})` : code

/** Pass of analyzeScript: promotes every var that reads a reactive one, then sets each var's deps. */
function closeReactiveSet(st, rawRefs, reactiveSet) {
  const { vars } = st

  // Closure: `const a = 1; const b = a; const c = b + page` promotes only `c`.
  for (let changed = true; changed;) {
    changed = false
    for (const v of Object.values(vars)) {
      if (v.kind === 'var' || reactiveSet.has(v.name)) continue
      if ((rawRefs[v.name] || []).some((r) => r !== v.name && reactiveSet.has(r))) {
        reactiveSet.add(v.name)
        changed = true
      }
    }
  }
  for (const v of Object.values(vars)) {
    v.deps = (rawRefs[v.name] || []).filter((r) => reactiveSet.has(r) && !isOwnName(v, r, rawRefs))
    v.isDerived = v.deps.length > 0
  }
}

// The imports a `$:` elsewhere on the page can arm a read through (`FJS-D2391`):
// all but a component, whose default export is no store. The analyzer and the
// emitter must agree, or a `const` is derived over a read emitted plain.
function readableImports(imports) {
  return new Set(imports.filter((i) => !String(i.source?.value).endsWith('.mesa')).flatMap((i) => i.specifiers.map((s) => s.local.name)))
}

/**
 * Pass of analyzeScript: a `const` is derived exactly when the rule gives its
 * initializer a trigger (`FJS-D2372`), so the script and the template agree on
 * which names move. `const x = load()` over a local `load` reading `userId` is
 * computed once; `const rows = list.rows` over a handle is live.
 */
function deriveByRule(ast, st, rawRefs, reactiveSet, importedNameSet, signals) {
  const { vars } = st
  const imported = new Set([...importedNameSet].filter((n) => !vars[n] && !signals.has(n)))
  const imports = ast.body.filter((n) => n.type === 'ImportDeclaration')
  const scope = ruleScope(ast, vars, watchedImportPaths(st, imported), imported, [], null, signals, readableImports(imports))
  for (const v of Object.values(vars)) {
    if (v.kind !== 'const' || v.isProp || v.isAsync || v.isContextConsume || v.isWritableDerived) continue
    const derived = scope.kinds.get(v.name) === 'derived'
    // Its text still names state the old closure saw, so it is emitted
    // rewritten: a raw `n` there is the signal's name, not its value.
    if (v.isDerived && !derived) v.ruleStatic = true
    v.isDerived = derived
    // A destructuring's synthetic var is a `const` whatever its declaration
    // said, and a `var` or `let` pattern was warned as one (Q6: `var` alone
    // clears it).
    if (v.initNode && (v.declaredAs ?? 'const') === 'const') {
      const { triggers, calls } = triggersOf(v.initNode, scope.script ??= scope.inScript())
      const shown = `'const ${v.written ?? v.name} = ${v.initRaw ?? '…'}'`
      warnHelperReads(st, shown, scope, triggers, calls, { once: `; if it is read once on purpose, declare it with \`var\`` })
      warnArrowOnlyTriggers(st, `'const ${v.written ?? v.name} = ${shortRaw(v.initRaw)}'`, v.initNode, triggers, true)
    }
    if (derived) reactiveSet.add(v.name)
    else reactiveSet.delete(v.name)
  }
  // A `$:` effect re-runs on what is written in it (`FJS-D2373`), so a helper's
  // unnamed read leaves `$: { if (rows().length) … }` as stale as a binding.
  // A `$: a, () => …` watch names its triggers; `$: x = …` re-derives on its
  // initializer's text like the rest.
  for (const ef of st.effects) {
    if (!ef.node) continue
    const { triggers, calls } = triggersOf(ef.node, scope.script ??= scope.inScript())
    warnHelperReads(st, `'$: ${shortRaw(ef.raw)}'`, scope, triggers, calls, { effect: true })
  }
  for (const v of Object.values(vars)) {
    if (!v.isWritableDerived || !v.initNode) continue
    const { triggers, calls } = triggersOf(v.initNode, scope.script ??= scope.inScript())
    const target = v.name.startsWith('$$pattern_') ? '(…)' : v.name
    warnHelperReads(st, `'$: ${target} = ${shortRaw(v.initRaw)}'`, scope, triggers, calls)
  }
  // A const the rule made derived and the old closure did not — one over a
  // watched import's path — is a memo handle, so a static const naming it in a
  // function body read `ring.x1` off the handle: undefined, with no error.
  for (const v of Object.values(vars)) {
    if (v.kind !== 'const' || v.isDerived || v.ruleStatic || v.isProp || v.isAsync || v.isContextConsume || v.isWritableDerived) continue
    if ((rawRefs[v.name] || []).some((r) => r !== v.name && reactiveSet.has(r))) v.ruleStatic = true
  }
  for (const v of Object.values(vars)) {
    const refs = (rawRefs[v.name] || []).filter((r) => !isOwnName(v, r, rawRefs))
    if (isPattern(v)) v.patternNames = (rawRefs[v.name] || []).filter((r) => r !== v.name && isOwnName(v, r, rawRefs))
    v.deps = refs.filter((r) => reactiveSet.has(r))
    // The functions it may call, for the order the declarations are emitted in.
    v.fnRefs = refs.filter((r) => isFunctionNode(vars[r]?.initNode))
  }
}

/**
 * The local names of the imports `config.externalSignals` declares. Each is a
 * reactive root under the rule; filed as a plain import, a binding reading one
 * was written once and never followed the signal.
 */
function externalSignalNames(body, externalSignals) {
  const out = new Set()
  if (!externalSignals) return out
  for (const imp of body ?? []) {
    if (imp.type !== 'ImportDeclaration') continue
    const declared = externalSignals[imp.source.value]
    if (!declared) continue
    for (const spec of imp.specifiers) {
      if (spec.type === 'ImportSpecifier' && declared.includes(spec.imported?.name ?? spec.local.name)) out.add(spec.local.name)
    }
  }
  return out
}

/** Pass of analyzeScript: refuses a const read in its own initializer. */
function refuseSelfReads(st) {
  const { vars, errors } = st

  // A `const` read in its own initializer, outside any function, is read
  // before it has a value — a TDZ throw when static and a memo computing from
  // its own handle when derived. Inside a callback it is fine, and the
  // emitter reads it through the memo there (`FJS-1064`).
  for (const v of Object.values(vars)) {
    if (v.kind !== 'const' || !v.initNode) continue
    const name = [v.name, ...(v.patternNames ?? [])].find((n) => readsName(v.initNode, n, () => false))
    if (!name) continue
    errors.push(
      `'${name}' reads itself in its own initializer, before it has a value. ` +
      `Read it inside a callback the initializer hands out, which runs once '${name}' exists.`
    )
  }
}

/** Pass of analyzeScript: refuses a `$:` assignment that reads a const declared below it. */
function refuseDerivedBeforeDeclaration(st) {
  const { vars, errors } = st

  // A `$: x = expr` computes expr where it is written, and a plain `const`
  // below it is still in its TDZ there. A derived const is read through a memo
  // and a `let` through a signal, so neither throws; a callback handed to a
  // call is followed since `.map(...)` runs it at once.
  for (const v of Object.values(vars)) {
    const init = v.initNode ?? (v._syntheticInit ? parseExpression(v._syntheticInit) : null)
    if (!v.isWritableDerived || !init) continue
    for (const c of Object.values(vars)) {
      if (c.kind !== 'const' || c.isDerived || c.isProp || c.nodeStart <= v.nodeStart) continue
      if (!readsName(init, c.name, (_fn, call) => !!call)) continue
      errors.push(
        `'$: ${v.name} = ...' reads '${c.name}', which is declared below it. A '$:' assignment ` +
        `runs where it is written, so '${c.name}' has no value yet. Move 'const ${c.name}' above the '$:' ` +
        `line, or make it a function declaration, which is available from the top of the script.`
      )
    }
  }
}

/** Pass of analyzeScript: refuses a declared timer whose `ms`, `key` or `when` reads a variable declared below it. */
function refuseTimerBeforeDeclaration(ast, st) {
  const { vars, errors } = st

  // `$.after`/`$.every` arm where they are written, and the effect reads `when`
  // and `key` at once. Every script variable — a `let`, a `$:` derived, a const —
  // is emitted as a `const` signal or memo at its own position, so one below the
  // call is in its TDZ and the component dies at mount, with nothing said at
  // compile time (`FJS-4145`). A function declaration hoists and is not in
  // `vars`; `fn` is called later and may read anything.
  for (const n of ast.body) {
    const hit = declaredTimerCall(n)
    if (!hit) continue
    const { call, verb } = hit
    const [msN, , optsN] = call.arguments
    const eager = [msN]
    if (optsN?.type === 'ObjectExpression') {
      for (const p of optsN.properties) {
        if (p.type === 'SpreadElement') { eager.push(p.argument); continue }
        const name = p.computed ? null : (p.key.name ?? p.key.value)
        if (name === 'key' || name === 'when') eager.push(p.value)
      }
    } else if (optsN) {
      eager.push(optsN)
    }
    for (const c of Object.values(vars)) {
      if (c.isProp || c.nodeStart == null || c.nodeStart <= n.start) continue
      if (!eager.some((e) => readsName(e, c.name, (_fn, callN) => !!callN))) continue
      errors.push(
        `'$.${verb}' reads '${c.name}', which is declared below it. A timer arms where it is ` +
        `written and reads 'ms', 'key' and 'when' at once, so '${c.name}' has no value yet. ` +
        `Move the '$.${verb}' line below '${c.name}'.`
      )
    }
  }
}

/** Pass of analyzeScript: the reactive deps of each watch handler and group entry. */
function annotateWatchDeps(st, reactiveSet) {
  const { watchHandlers, watchGroups } = st

  // ── Pass 3: annotate handlers and effects ──────────────────────────────────
  // effects use createEffect which auto-tracks deps at runtime — no pre-annotation needed.
  watchHandlers.forEach((h) => {
    h.reactiveDeps = h.deps.filter((d) => reactiveSet.has(d.split('.')[0]))
  })
  watchGroups.forEach((g) => {
    g.entries.forEach((entry) => {
      entry.reactiveDeps = entry.deps.filter((d) => reactiveSet.has(d.split('.')[0]))
    })
  })
}

/**
 * Pass of analyzeScript: drops a dep that closes a loop and is read only inside
 * a function the initializer hands out. `const a = rec({ cb: () => b.id })`
 * above `const b = rec(a.id)` runs as written, since `cb` is called once both
 * exist. An array method's callback runs at once, so its reads count.
 */
function dropLateDeps(st) {
  const { vars } = st
  const edges = (v) => [...(v?.deps ?? []), ...(v?.fnRefs ?? [])]
  const reaches = (from, to) => {
    const seen = new Set([from])
    for (const n of seen) for (const d of edges(vars[n])) {
      if (d === to) return true
      seen.add(d)
    }
    return false
  }
  const late = []
  for (const v of Object.values(vars)) {
    if (!v.initNode || isFunctionNode(v.initNode)) continue
    for (const d of edges(v)) {
      if (!readsName(v.initNode, d, (_fn, call) => runsCallbackNow(call)) && reaches(d, v.name)) late.push([v, d])
    }
  }
  for (const [v, d] of late) {
    v.deps = v.deps.filter((n) => n !== d)
    v.fnRefs = v.fnRefs?.filter((n) => n !== d)
    ;(v.lateDeps ??= []).push(d)
  }
}

/** Pass of analyzeScript: reports a circular dependency among vars. */
function refuseCycles(st) {
  const { vars, errors } = st

  // ── Pass 4: cycle detection ────────────────────────────────────────────────
  // Each name is walked once, since walking every path doubles the work with
  // each const that reads two earlier ones. A cycle still always has one edge
  // back into the current path, which is where it is reported.
  const done = new Set()
  const path = []
  const hasCycle = (name) => {
    if (done.has(name)) return
    const at = path.indexOf(name)
    if (at !== -1) {
      errors.push(`Circular dependency: ${[...path.slice(at), name].join(' → ')}`)
      return
    }
    path.push(name)
    for (const dep of vars[name]?.deps || []) hasCycle(dep)
    path.pop()
    done.add(name)
  }

  Object.keys(vars).forEach((n) => hasCycle(n))
}

/** Pass of analyzeScript: refuses `$context` inside a function. */
function refuseContextInFunctions(ast, st) {
  const { errors } = st

  // ── Pass 5: $context usage validation ────────────────────────────────────
  // $context.key = expr and let/const/var x = $context.key are only valid at
  // the top level of the script block. Usage inside functions is a compiler
  // error — the compiler won't detect or wire it there.
  const walkFnsForContext = (node) => {
    if (!node || typeof node !== 'object') return
    if (
      node.type === 'FunctionDeclaration' ||
      node.type === 'FunctionExpression' ||
      node.type === 'ArrowFunctionExpression'
    ) {
      // Walk this function's body for any $context identifier.
      // `$context.use` and `$context.provide` are the runtime object, which
      // works anywhere (RULE 25b).
      const check = (n) => {
        if (!n || typeof n !== 'object') return false
        if (n.type === 'MemberExpression' && !n.computed && n.object?.name === '$context' &&
            (n.property?.name === 'use' || n.property?.name === 'provide')) return false
        if (n.type === 'Identifier' && n.name === '$context') return true
        for (const key of Object.keys(n)) {
          if (key === 'type' || key === 'start' || key === 'end') continue
          const child = n[key]
          if (Array.isArray(child) && child.some(check)) return true
          if (child && typeof child === 'object' && check(child)) return true
        }
        return false
      }
      if (check(node.body)) {
        errors.push(
          `'$context' used inside a function or block. ` +
          `Context provides and consumes must be at the top level of the script block.`
        )
      }
      return // don't recurse further — inner functions reported independently
    }
    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'start' || key === 'end') continue
      const child = node[key]
      if (Array.isArray(child)) child.forEach(walkFnsForContext)
      else if (child && typeof child === 'object') walkFnsForContext(child)
    }
  }
  ast.body.forEach(walkFnsForContext)
}

/** Pass of analyzeScript: refuses `$.inspect` (already `$inspect` here) anywhere but a top-level statement. */
function refuseNestedInspect(ast, st) {
  // Only a top-level `$inspect(...)` or `$inspect(...).with(fn)` statement is
  // rewritten into a tracking effect and stripped when debug is off. Anywhere
  // else it stays a bare `$inspect` call, which a debug-off build never
  // declares, so it throws a ReferenceError when it runs.
  const declared = new Set()
  for (const n of ast.body) {
    let call = n.type === 'ExpressionStatement' ? n.expression : null
    if (call?.type === 'CallExpression' && call.callee?.type === 'MemberExpression' &&
        !call.callee.computed && call.callee.property?.name === 'with') call = call.callee.object
    if (call?.type === 'CallExpression' && call.callee?.type === 'Identifier' && call.callee.name === '$inspect') {
      declared.add(call.callee)
    }
  }
  let refused = false
  const walk = (node) => {
    if (refused || !node || typeof node !== 'object') return
    if (Array.isArray(node)) { node.forEach(walk); return }
    if (node.type === 'Identifier' && node.name === '$inspect' && !declared.has(node)) {
      refused = true
      st.errors.push(
        `'$.inspect' is declared at the top level of <script>, like an effect, and returns ` +
        `nothing — it cannot be called inside a function or a block, or used as a value.`
      )
      return
    }
    for (const key of Object.keys(node)) {
      const child = node[key]
      if (child && typeof child === 'object') walk(child)
    }
  }
  ast.body.forEach(walk)
}

/** Pass of analyzeScript: refuses a top-level declaration of a reserved or builtin name. */
function refuseReservedNames(ast) {
  // A top-level declaration naming something the compiler injects into the same
  // scope used to emit a duplicate binding and report nothing — see
  // BUILTIN_LOCALS. Walked off ast.body rather than `vars`, because `vars` does
  // not carry function or class declarations and both collide.
  for (const stmt of ast.body) {
    const node = (stmt.type === 'ExportNamedDeclaration' && stmt.declaration) || stmt
    const claim = (id, kind) => {
      if (!id) return
      if (id.type === 'Identifier') {
        if (id.name.startsWith(RESERVED_PREFIX)) {
          // Thrown for the same reason as below, and the message says which of
          // the two failures it prevented rather than picking one: the author
          // cannot tell from their own source whether the name they chose is
          // one the emitter declares or one it imports.
          throw new Error(
            `'${id.name}' cannot be declared as a ${kind} — '${RESERVED_PREFIX}' is reserved. ` +
            `Every name Mesa generates starts with it: the runtime import, each template, ` +
            `and the signal behind every reactive 'let'. A declaration here either redeclares ` +
            `one, which is a SyntaxError in the output, or shadows one, which throws at mount ` +
            `in a line you did not write. Drop the '${RESERVED_PREFIX}'.`
          )
        }
        if (BUILTIN_LOCALS.has(id.name)) {
          // Thrown rather than pushed: everything in `errors` is downgraded to a
          // warning at the call site, and a duplicate binding is not a warning —
          // the emitted module does not parse, so continuing produces the exact
          // silent-invalid-JS failure this check exists to stop.
          // The `__` names are not injected, they are the component function's
          // own parameters and the render callback's — so the sentence about a
          // duplicate binding is not the one that applies to them. Declaring
          // one SHADOWS rather than redeclares, which is why they compiled and
          // then failed at mount instead of failing to parse (`FJS-482`).
          const isParam = id.name.startsWith('__')
          throw new Error(isParam
            ? `'${id.name}' is part of how Mesa calls a component and cannot be declared as a ${kind}. ` +
              `Rename it — it is a parameter of the function your script becomes, so a declaration ` +
              `here shadows it and the component fails at mount rather than at compile.`
            : `'${id.name}' is a Mesa builtin and cannot be declared as a ${kind}. ` +
              `Rename it — the compiler injects '${id.name}' into the same scope, ` +
              `and two declarations of one name is a SyntaxError in the output.`
          )
        }
        return
      }
      if (id.type === 'ObjectPattern') id.properties.forEach((pr) => claim(pr.value ?? pr.argument, kind))
      else if (id.type === 'ArrayPattern')     id.elements.forEach((el) => claim(el, kind))
      else if (id.type === 'AssignmentPattern') claim(id.left, kind)
      else if (id.type === 'RestElement')       claim(id.argument, kind)
    }
    if (node.type === 'VariableDeclaration')    node.declarations.forEach((d) => claim(d.id, node.kind))
    else if (node.type === 'FunctionDeclaration') claim(node.id, 'function')
    else if (node.type === 'ClassDeclaration')    claim(node.id, 'class')
  }
}

export function analyzeScript(raw, ast, config = {}) {
  const vars = {}
  const watchPaths = []
  const watchHandlers = []
  const watchGroups = []
  const postCallHooks = []
  const effects = []
  const imports = []
  const errors = []
  const warnings = []
  // Nodes that cannot be expanded (e.g. computed keys) — emitted verbatim.
  const passthroughDeclStarts = new Set()
  const contextProvides = []   // { key, initRaw, nodeStart }
  const exportedMembers = []   // { name } — `export function` on the instance API
  const st = {
    vars, watchPaths, watchHandlers, watchGroups, postCallHooks, effects, imports,
    errors, warnings, passthroughDeclStarts, contextProvides, exportedMembers
  }

  const importedNameSet = collectImportedNames(ast)
  refuseNestedReactiveLabels(raw, ast)
  const helpers = declarationHelpers(raw, st)
  collectTopLevel(raw, ast, st, helpers, importedNameSet)

  const { rawRefs, reactiveSet } = seedReactiveSet(ast, st)
  const { opaqueValues } = collectOpaqueValues(ast)
  closeReactiveSet(st, rawRefs, reactiveSet)
  deriveByRule(ast, st, rawRefs, reactiveSet, importedNameSet, externalSignalNames(ast.body, config.externalSignals))
  refuseSelfReads(st)
  refuseDerivedBeforeDeclaration(st)
  refuseTimerBeforeDeclaration(ast, st)
  annotateWatchDeps(st, reactiveSet)
  refuseContextInFunctions(ast, st)
  refuseNestedInspect(ast, st)
  dropLateDeps(st)
  refuseCycles(st)

  // `$` is one binding the author never owns (FJS-D132).
  refuseDollarMisuse(ast)
  refuseNestedTimers(ast)

  refuseReservedNames(ast)
  refuseUnheldAwaits(ast)

  // Every list a warning was raised onto travels: a script-half hint left on
  // `st` alone printed as a warning and failed no gate (`FJS-D2520`).
  return {
    ...st,
    reactiveNames: [...reactiveSet],
    opaqueValues: [...opaqueValues],
  }
}

// ─── 5. CSS ────────────────────────────────────────────────────────────────────

// ─── CSS SCOPER ───────────────────────────────────────────────────────────────
//
// Proper tokenizer-based CSS scoper. Handles:
//   - Nested CSS rules (CSS Nesting spec)  p { &:hover {} }
//   - @layer, @container, @supports, @media — scopes rules inside, not the at-rule
//   - @keyframes, @font-face, @property — left entirely unscoped
//   - :global(selector) — strips wrapper, emits selector unscoped
//   - :global { ... } — entire block emitted unscoped
//   - :is(), :where(), :has() — commas inside () never split as selector lists
//   - Strings and comments — never confused with selectors
//   - & nesting reference — preserved, parent selector prepended in output
//
// Algorithm:
//   Walk characters tracking: string state, comment state, paren depth, brace
//   depth, and the current "selector accumulator". When we encounter `{` at
//   paren-depth 0 we have a complete selector or at-rule prelude. Push the
//   selector onto the nesting stack, scope it, emit. When we encounter `}` pop
//   the stack.
//
// Output is a single string of scoped CSS ready for injection.

// At-rules whose entire block content is NOT CSS rules — skip scoping inside.
const _OPAQUE_ATRULES = new Set([
  'keyframes', '-webkit-keyframes', '-moz-keyframes',
  'font-face', 'property', 'counter-style', 'font-palette-values',
  'page',
])

// At-rules that wrap CSS rules — scope inside them.
const _TRANSPARENT_ATRULES = new Set([
  'media', 'supports', 'layer', 'container', 'scope',
  'starting-style', 'document',
])

/**
 * Split a CSS selector list by commas, respecting nested parens.
 * "h1, :is(a, b), h3" → ["h1", ":is(a, b)", "h3"]
 */
function _splitSelectors(s) {
  const parts = []
  let depth = 0, cur = ''
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === '(' || c === '[') { depth++; cur += c }
    else if (c === ')' || c === ']') { depth--; cur += c }
    else if (c === ',' && depth === 0) { parts.push(cur.trim()); cur = '' }
    else cur += c
  }
  if (cur.trim()) parts.push(cur.trim())
  return parts
}

/**
 * Pseudo-elements must stay last in a compound selector — `a::before.hash` is
 * invalid, `a.hash::before` is what was meant. The single-colon legacy spellings
 * are pseudo-elements too, and are the reason this cannot just look for `::`.
 */
const _PSEUDO_ELEMENT = /::|:(?:before|after|first-line|first-letter|placeholder|backdrop|marker|selection|file-selector-button)(?![\w-])/

/** Index of the last top-level combinator, or -1: the subject starts after it. */
function _subjectCut(sel) {
  let depth = 0, cut = -1
  for (let i = 0; i < sel.length; i++) {
    const c = sel[i]
    if (c === '(' || c === '[') depth++
    else if (c === ')' || c === ']') depth--
    else if (depth === 0 && /[\s>+~]/.test(c)) cut = i
  }
  return cut
}

/** A compound that IS the document root: `:root[data-theme]`, `html.dark`, `body`. */
const _ROOT_COMPOUND = /^(?::root|html|body)(?![\w-])/

/**
 * Append `.cssId` to the RIGHTMOST compound selector.
 *
 * This is the whole scoping strategy, and it used to be the opposite: selectors
 * were emitted as `.cssId <selector>`, an ANCESTOR selector, while the class was
 * put ON the element. Those two cannot both be true —
 * `.hash button` matches a `button` INSIDE a `.hash` element, and never the
 * `<button class="hash">` that carries it. So a component could not style its
 * own root, silently: the rule was emitted, the class was emitted, and nothing
 * matched. Confirmed in Chrome before changing it.
 *
 * The rightmost form also stops styles leaking INTO child components, which the
 * ancestor form allowed — a child's elements carry the child's id, not this
 * one's. Reach across a component boundary with `:global(...)`, which is what
 * it is for.
 */
function _appendScope(sel, cssId) {
  const cut = _subjectCut(sel)
  const head = cut === -1 ? '' : sel.slice(0, cut + 1)
  const tail = cut === -1 ? sel : sel.slice(cut + 1)
  if (!tail) return sel   // trailing combinator — malformed, leave it alone

  // A compound containing `&` is already scoped, because `&` expands to the
  // parent selector and the parent was scoped when it was emitted. Appending
  // again would just produce `p.hash:hover.hash`.
  //
  // The subject is what matters, not the whole selector: in `& + p` the `&`
  // sits on the LEFT and the subject `p` carries no scope at all, so it matched
  // any adjacent `p` on the page, including outside the component. Scoping the
  // rightmost compound is what closes that.
  if (tail.includes('&')) return sel

  // Insert before a pseudo-element if the compound has one.
  const m = tail.match(_PSEUDO_ELEMENT)
  if (m && m.index > 0) {
    return `${head}${tail.slice(0, m.index)}.${cssId}${tail.slice(m.index)}`
  }
  if (m && m.index === 0) {
    // A bare `::before` with no subject — scope the element it hangs off, which
    // is whatever preceded the combinator; nothing sensible to do here.
    return `${head}${tail}`
  }
  return `${head}${tail}.${cssId}`
}

/** Scopes the rightmost compound that is not wholly `:global(…)`, if there is one. */
function _scopeAroundGlobal(sel, cssId) {
  let end = sel.length
  while (end > 0) {
    const cut = _subjectCut(sel.slice(0, end))
    const compound = sel.slice(cut + 1, end)
    if (compound && _hasLocalPart(compound)) {
      if (_ROOT_COMPOUND.test(compound) || compound.includes(`.${cssId}`)) return sel
      return sel.slice(0, cut + 1) + _appendScope(compound, cssId) + sel.slice(end)
    }
    end = cut
  }
  return sel
}

// Whether a compound names an element of this component. `:global(.tab)` is
// another component's element, and a state or an attribute written on it
// (`:hover`, `::after`, `[aria-selected]`) still is; a class beside it is ours.
// A nested `&` stands for a rule already scoped.
function _hasLocalPart(compound) {
  if (/^(?:&|[>+~]$)/.test(compound)) return false
  if (!compound.includes(':global(')) return true
  let rest = compound, before
  do { before = rest; rest = rest.replace(/::?[\w-]+\([^()]*\)|\[[^\]]*\]/g, '') } while (rest !== before)
  return /[.#*\w]/.test(rest.replace(/::?[\w-]+/g, ''))
}

/**
 * Scope a single selector token against the given component cssId.
 * Handles :global(), :global blocks signal (caller handles block form).
 */
function _scopeSelector(sel, cssId) {
  if (!sel) return sel

  // :global(inner) is emitted unscoped; the compounds beside it keep the scope
  if (sel.includes(':global(')) {
    return unwrapGlobal(_scopeAroundGlobal(sel.trim(), cssId)).trim()
  }

  // Already scoped
  if (sel.includes(`.${cssId}`)) return sel

  // & nesting ref — handled inside _appendScope, which scopes the SUBJECT.
  // Returning early here left `& + p`'s subject unscoped, so it matched any
  // adjacent `p` on the page.

  // Document-root selectors: :root, html, body — these target ancestors of any
  // component element and never carry the scope class, so emit them unscoped,
  // exactly like :global would. Only when the root is the SUBJECT: in
  // `:root[data-theme="dark"] .card` the subject is `.card`, which is scoped.
  const trimSel = sel.trim()
  if (_ROOT_COMPOUND.test(trimSel.slice(_subjectCut(trimSel) + 1))) return sel

  return _appendScope(sel, cssId)
}

/**
 * Scope a full selector list string (may contain commas).
 * Returns the scoped selector list.
 * Returns null if this is a :global { } block opener (caller handles).
 * `lower` is the target's rewrite of a selector its engine cannot match,
 * applied before scoping so `p` becomes `._p.mHASH` on native.
 */
function _scopeSelectorList(raw, cssId, lower) {
  const trimmed = raw.trim()

  // :global { } block — entire block is unscoped, signal with null
  if (trimmed === ':global') return null

  const parts = _splitSelectors(trimmed)
  return parts.map(s => _scopeSelector(lower ? lower(s) : s, cssId)).join(', ')
}

/**
 * Core CSS tokenizer and scoper.
 * Single-pass, character-by-character. `readToken()` is the only reader —
 * advances `i` up to but NOT including the terminator char. The main loop
 * always consumes the terminator itself with `i++` after branching on it.
 */
export function scopeCSS(css, cssId, lower) {
  let i = 0
  const len = css.length
  let out = ''

  // Stack entries: { type: 'rule'|'atrule'|'opaque'|'global', scoped: string|null }
  const stack = []

  function readComment() {
    const start = i; i += 2
    while (i < len - 1) {
      if (css[i] === '*' && css[i+1] === '/') { i += 2; break }
      i++
    }
    return css.slice(start, i)
  }

  function readString(q) {
    const start = i; i++
    while (i < len) {
      if (css[i] === '\\') { i += 2; continue }
      if (css[i] === q) { i++; break }
      i++
    }
    return css.slice(start, i)
  }

  // Read text until a terminator at paren-depth 0: '{', '}', ';'
  // Does NOT consume the terminator. Returns { text, term } where term is
  // the char at css[i] (or null if EOF).
  function readToken() {
    let text = ''
    let pd = 0  // paren depth
    while (i < len) {
      if (css[i] === '/' && css[i+1] === '*') { text += readComment(); continue }
      if (css[i] === '"' || css[i] === "'") { text += readString(css[i]); continue }
      const c = css[i]
      if (c === '(' || c === '[') { pd++; text += c; i++; continue }
      if ((c === ')' || c === ']') && pd > 0) { pd--; text += c; i++; continue }
      if (pd > 0) { text += c; i++; continue }
      if (c === '{' || c === '}' || c === ';') return { text, term: c }
      text += c; i++
    }
    return { text, term: null }
  }

  function readOpaqueBlock() {
    // i is right after the opening '{'. Read until matching '}'.
    let depth = 1, text = ''
    while (i < len && depth > 0) {
      if (css[i] === '/' && css[i+1] === '*') { text += readComment(); continue }
      if (css[i] === '"' || css[i] === "'") { text += readString(css[i]); continue }
      const c = css[i++]
      if (c === '{') { depth++; text += c }
      else if (c === '}') { depth--; if (depth > 0) text += c }
      else text += c
    }
    return text
  }

  function readGlobalBlock() {
    // Same as opaque but returns the raw unscoped text (no wrapping braces)
    return readOpaqueBlock()
  }

  // Main loop — always reads one full token + terminator per iteration
  while (i < len) {
    const { text, term } = readToken()
    const prelude = text.trim()

    if (term === null) {
      if (prelude) out += prelude
      break
    }

    if (term === ';') {
      out += text + ';'
      i++ // consume ';'
      continue
    }

    if (term === '}') {
      // Closing a block
      if (prelude) out += text  // trailing content before }
      i++ // consume '}'
      const frame = stack.pop()
      if (frame) {
        out += '}'
        if (frame.type === 'atrule' || frame.type === 'rule' || frame.type === 'inner') {
          // normal close
        }
      } else {
        // unmatched } — emit anyway
        out += '}'
      }
      continue
    }

    // term === '{' — opening a block
    i++ // consume '{'

    // Strip comments from prelude before scoping, but preserve them in output
    const commentPattern = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\*[\s\S]*?\*\//g      // `accept="image/*"` is no comment
    const comments = []
    const cleanPrelude = prelude.replace(commentPattern, m => {
      if (m[0] !== '/') return m
      comments.push(m)
      return ''
    }).trim()
    const commentStr = comments.join(' ')

    if (cleanPrelude.startsWith('@')) {
      const atName = cleanPrelude.slice(1).split(/[\s(]/)[0].toLowerCase()
      if (_OPAQUE_ATRULES.has(atName)) {
        const inner = readOpaqueBlock()
        out += (commentStr ? commentStr + ' ' : '') + cleanPrelude + ' {' + inner + '}'
      } else {
        out += (commentStr ? commentStr + ' ' : '') + cleanPrelude + ' {'
        stack.push({ type: 'atrule', scoped: null })
      }
      continue
    }

    if (cleanPrelude === ':global') {
      const inner = readGlobalBlock()
      out += inner
      continue
    }

    if (!cleanPrelude) {
      out += (commentStr ? commentStr + ' ' : '') + '{'
      stack.push({ type: 'inner', scoped: null })
      continue
    }

    const scoped = _scopeSelectorList(cleanPrelude, cssId, lower)

    if (scoped === null) {
      const inner = readGlobalBlock()
      out += inner
      continue
    }

    // `&` is emitted as written, never replaced by the parent's text: the rule
    // stays nested, and a nested selector with no `&` is read as a DESCENDANT
    // of its parent, so `.x { &:hover }` emitted as `.x { .x:hover }` matched
    // `.x .x:hover` and styled nothing (`FJS-4289`).
    out += (commentStr ? commentStr + ' ' : '') + scoped + ' {'
    stack.push({ type: 'rule', scoped })
  }

  return out
}

export function processCSS(ctx) {
  const { styleNodes } = ctx
  // The id is derived from the style content, so it is the same in every
  // compilation of this component — see `cssHash`. `styleNodes` is already
  // populated here, and `process()` below joins it the same way.
  const cssId = cssHash(styleNodes.map((n) => n.content).join('\n'))
  ctx.css = {
    id: cssId,
    result: null,
    _rules: [],
    _externalClasses: new Set(),
    active() {
      return styleNodes.length > 0
    },
    getContent() {
      return this._rules.join('\n')
    },
    containsExternal() {
      return this._externalClasses.size > 0
    },
    isExternalClass(n) {
      return this._externalClasses.has(n)
    },
    markAsExternal(n) {
      this._externalClasses.add(n)
    },
    resolveAsNode(classSet, [prefix, suffix]) {
      const id = this.id
      return xNode('css-class', { classSet, prefix, suffix, id }, (ctx, n) => {
        // The separator is conditional: an element with no authored classes
        // would otherwise emit `class=" hash"` with a leading space.
        // `class` is diverted out of the attribute list into this set and
        // re-emitted here, so it never reaches the serializer's escape.
        const authored = attrValue([...n.classSet].join(' '))
        ctx.write(`${n.prefix}${authored}${authored ? ' ' : ''}${n.id}${n.suffix}`)
      })
    },
    resolve(cls) {
      return cls.local ? `${cls.local} ${cssId}` : cssId
    },
    process() {
      if (!styleNodes.length) return
      const raw = styleNodes.map((n) => n.content).join('\n')
      this._rules.push(scopeCSS(raw, cssId, TARGETS[ctx.config.target]?.lowerSelector))
    }
  }
}

// ─── 6. BUILDER ───────────────────────────────────────────────────────────────

/**
 * The component-scope declarations every target emits ahead of its template
 * block — the door, the builtins, `$$props`, `$$attributes` — pushed onto
 * `ctx.module.head`. Nothing here names a DOM: the DOM builder and the
 * terminal emitter both call it and then write their own `module.body`.
 */
export function buildHead() {
  const ctx = this

  // $delegate is emitted at module scope after the component function
  ctx.module.head.push(xNode('$events-noop', () => {}))

  ctx.module.head.push(
    xNode('$$emit', (w) => {
      if (ctx.inuse.$emit) w.writeLine('const $$emit = $$runtime.makeEmitter($$option);')
    })
  )

  ctx.module.head.push(
    xNode('$context-decl', (w) => {
      if (ctx.inuse.$context) w.writeLine('const $context = $$runtime.context;')
    })
  )

  // ── `$` — the component's own door (FJS-D132) ────────────────────────────
  // Two halves, split by what varies per instance. The instance-independent
  // ones are built once at module scope and reached through the prototype, so
  // mounting a component allocates one object and copies nothing; before this,
  // the five animation helpers were re-listed in a literal on every mount.
  //
  // The instance keys are assigned rather than passed in a literal because the
  // locals they read (`$$props`, `$$emit`, …) are themselves emitted into this
  // same block and only when in use — see the sniff that sets ctx.inuse.
  ctx.module.top.push(
    xNode('$$shared-decl', (w) => {
      if (!ctx.inuse.$mesa) return
      w.writeLine('const $$shared = {')
      w.writeLine('  transition: $$runtime.transition, entrance: $$runtime.entrance,')
      w.writeLine('  fade: $$runtime.fade, slide: $$runtime.slide, fly: $$runtime.fly,')
      w.writeLine('  onMount: $$runtime.onMount, onDestroy: $$runtime.onDestroy,')
      w.writeLine('  onCleanup: $$runtime.onCleanup, tick: $$runtime.tick,')
      // Measuring and focusing are the target's own, so they come from its runtime.
      const own = TARGETS[ctx.config.target] ? '$$host' : '$$runtime'
      w.writeLine(`  measure: ${own}.measure, viewport: ${own}.viewport, focus: ${own}.focus,`)
      if (ctx.inuse.$timers) w.writeLine('  after: $$runtime.after, every: $$runtime.every,')
      w.writeLine('};')
    })
  )

  // ── $context — string-keyed provide/consume ───────────────────────────────
  // contextProvide and contextRead are used at component init time.
  // Injected as locals so they're available in the component factory scope.
  ctx.module.head.push(
    xNode('$context-fns', (w) => {
      if (ctx.inuse.$contextFns) {
        w.writeLine('const $$ctxProvide = $$runtime.contextProvide;')
        w.writeLine('const $$ctxRead    = $$runtime.contextRead;')
      }
    })
  )

  // ── Declare Mesa builtins as local variables ─────────────────────────────
  // Makes $$onMount, $$onDestroy, $$onCleanup available anywhere in the factory.
  ctx.module.head.push(
    xNode('$builtins-decl', (w) => {
      w.writeLine('const $$onMount   = $$runtime.onMount;')
      w.writeLine('const $$onDestroy = $$runtime.onDestroy;')
      w.writeLine('const $$onCleanup = $$runtime.onCleanup;')
      if (ctx.inuse.$mounted) w.writeLine('const $mounted   = $$runtime.onMounted;')
      if (ctx.inuse.$inspect && ctx.config.debug !== false) w.writeLine('const $inspect   = $$runtime.inspect;')
      if (ctx.inuse.$sleep) w.writeLine('const $$sleep    = $$runtime.sleeper();')
    })
  )

  // ── $$props — all props passed to this component (including undeclared) ───
  ctx.module.head.push(
    xNode('$$props-decl', (w) => {
      if (ctx.inuse.$props) w.writeLine('const $$props = $$option.props ?? {};')
    })
  )

  // ── $$attributes — what the caller passed that this component did not declare
  //
  // This used to be `$$option.props` unfiltered, which made it identical to
  // `$$props` and useless for the thing VISION §12 says it is for: forwarding.
  // Spreading it onto an element wrote every declared prop to the DOM —
  // `<button tone="danger" variant="ghost" loading="false">`.
  //
  // The declared names are known here, so the filter is applied at emit time
  // and the runtime helper only has to do the subtraction.
  ctx.module.head.push(
    xNode('$$attributes-decl', (w) => {
      if (!ctx.inuse.$attributes) return
      const declared = Object.values(ctx.analysis?.vars ?? {})
        .filter((v) => v.isProp)
        .map((v) => v.name)
      w.writeLine(`const $$attributes = $$runtime.restProps($$option.props, ${JSON.stringify(declared)});`)
    })
  )

  // The instance half of `$`. Pushed last because it reads the locals every
  // block above conditionally emits, and `$context`/`$$mounted`/`$$inspect` are
  // only there when the sniff found them in use.
  ctx.module.head.push(
    xNode('$dollar-decl', (w) => {
      if (!ctx.inuse.$mesa) return
      w.writeLine('const $ = Object.create($$shared);')
      if (ctx.inuse.$slots)      w.writeLine('$.slots = $$slots;')
      if (ctx.inuse.$props)      w.writeLine('$.props = $$props;')
      if (ctx.inuse.$attributes) w.writeLine('$.attributes = $$attributes;')
      if (ctx.inuse.$emit)       w.writeLine('$.emit = $$emit;')
      if (ctx.inuse.$context)    w.writeLine('$.context = $context;')
      if (ctx.inuse.$mounted)    w.writeLine('$.mounted = $mounted;')
      if (ctx.inuse.$sleep)      w.writeLine('$.sleep = $$sleep;')
      if (ctx.inuse.$inspect && ctx.config.debug !== false) w.writeLine('$.inspect = $inspect;')
    })
  )

  // ── the bare spellings (`FJS-D135`) ──────────────────────────────────────
  // An alias, not a second value: one binding under two names, so a component
  // mixing the spellings cannot end up with two of anything. Pushed after the
  // door so `$` is built either way, and `$async` is not here — its container
  // is declared in `mod.code`, after the head has run, and its alias goes
  // beside it.
  ctx.module.head.push(
    xNode('$sugar-decl', (w) => {
      if (ctx.inuse.$sugar_props)      w.writeLine('const $props = $$props;')
      if (ctx.inuse.$sugar_attributes) w.writeLine('const $attributes = $$attributes;')
      if (ctx.inuse.$sugar_slots)      w.writeLine('const $slots = $$slots;')
    })
  )
}

export function buildRuntime() {
  const ctx = this
  buildHead.call(ctx)

  const runtime = xNode.block({ scope: true })
  ctx.module.body.push(runtime)

  // ── <mesa:mounted> — gate entire template behind mount promise ────────────
  // If present, the mounted node is removed from the DOM body and the remaining
  // content is wrapped as a makeBlock content block passed to mountedBlock().
  const _mountedIdx = (ctx.DOM.body || []).findIndex(
    n => n.type === 'node' && n.name === 'mesa' && n.elArg === 'mounted'
  )
  if (_mountedIdx >= 0) {
    const mountedNode = ctx.DOM.body[_mountedIdx]

    // onerror attr — rewrite through accessors/setters so reactive vars work
    const onerrorAttr = (mountedNode.attributes || []).find(a => a.name === 'onerror')
    const onerrorExpr = onerrorAttr?.value
      ? rewriteExpr(unwrapExp(onerrorAttr.value), ctx.accessors, ctx.setters, ctx.proxyFireFns)
      : 'null'

    // mount={expr} — sync or async condition. If the resolved value is falsy,
    // the content block is never shown (no pending, no failed — just blank).
    // Can be used without a $.mounted(fn) call for pure sync gating:
    //   <mesa:mounted mount={hero} />  →  show template only if hero is truthy
    const mountAttr = (mountedNode.attributes || []).find(a => a.name === 'mount')
    const mountExpr = mountAttr?.value
      ? rewriteExpr(unwrapExp(mountAttr.value), ctx.accessors, ctx.setters, ctx.proxyFireFns)
      : null

    // Static elimination: if mount={expr} is a statically-detectable falsy value
    // (literal false/0/'' or a non-exported local const with falsy literal init),
    // skip the entire mountedBlock — don't compile the template at all.
    const _FALSY_LITERALS = new Set(['false', '0', "''", '""', '``', 'null', 'undefined'])
    const _rawMountExpr = mountAttr?.value ? unwrapExp(mountAttr.value).trim() : null
    const _isStaticallyFalsy = _rawMountExpr && (() => {
      if (_FALSY_LITERALS.has(_rawMountExpr)) return true
      const v = ctx.analysis.vars?.[_rawMountExpr]
      // Only eliminate if it's a non-exported local const with falsy literal init
      return v && v.kind === 'const' && !v.isProp && !v.isDerived &&
             _FALSY_LITERALS.has(v.initRaw?.trim())
    })()

    if (_isStaticallyFalsy) {
      // Template is statically dead — emit nothing (not even a mountedBlock call)
      ctx.analysis.warnings.push(
        `<mesa:mounted mount={${_rawMountExpr}}> — expression is statically false. ` +
        `Template omitted from build output.`
      )
      return
    }

    // Co-located snippets (inside wrapping form body)
    const colocatedSnippets = (mountedNode.body || []).filter(n => n.type === 'snippet')
    const colocatedNames = new Set(colocatedSnippets.map(s => s.name))
    const hasPendingLocal = colocatedNames.has('pending')
    const hasFailedLocal  = colocatedNames.has('failed')

    // Build content body: full DOM minus the mounted node itself.
    // Co-located snippets are merged in, overriding global snippets of same name.
    const contentBody = (ctx.DOM.body || []).filter((n, i) => {
      if (i === _mountedIdx) return false // remove the mounted node
      // Remove global snippet if co-located overrides it
      if (n.type === 'snippet' && colocatedNames.has(n.name)) return false
      return true
    }).concat(colocatedSnippets) // append co-located snippets at end

    // Global snippets (in the content body after filtering)
    const finalSnippets = contentBody.filter(n => n.type === 'snippet')
    const hasPendingGlobal = !hasPendingLocal && finalSnippets.some(s => s.name === 'pending')
    const hasFailedGlobal  = !hasFailedLocal  && finalSnippets.some(s => s.name === 'failed')

    const pendingRef = (hasPendingLocal || hasPendingGlobal)
      ? '$$runtime.anchored((__anchor) => $$snippet_pending(__anchor))'
      : 'null'
    const failedRef = (hasFailedLocal || hasFailedGlobal)
      ? '$$runtime.anchored((__anchor, $$err) => $$snippet_failed(__anchor, () => $$err))'
      : 'null'

    // mountedVar — variable name of the $.mounted() call (e.g. 'mounting')
    const mountedVar = ctx.analysis.mountedVar

    // Determine the promise expression:
    //   - $.mounted(fn) present → use the promise variable
    //   - mount={expr} only → wrap expr in Promise.resolve() for one-shot sync gate
    //   - neither → warn and use Promise.resolve() (always shows)
    let promiseExpr
    if (mountedVar) {
      promiseExpr = mountExpr
        // A function that returns nothing still opens the gate, so its value
        // closes it only by being false; the condition is read either way.
        ? `${mountedVar}.then(v => (v ?? true) && !!(${mountExpr}))`
        : mountedVar
    } else if (mountExpr) {
      // mountedBlock shows an undefined, which is what $.mounted answers; an
      // unset prop here is a closed gate.
      promiseExpr = `Promise.resolve(${mountExpr}).then(v => !!v)`
    } else {
      ctx.warning({ message: 'Warning: <mesa:mounted> requires a $.mounted(fn) call or mount={expr} attribute.' })
      promiseExpr = 'Promise.resolve(true)'
    }

    // Hoist snippets to runtime (outer) scope so mountedBlock can reference them
    // before the content block is mounted. Snippets must be defined at component
    // scope, not inside the makeBlock callback.
    const snippetsToHoist = contentBody.filter(n => n.type === 'snippet')
    const contentBodyNoSnippets = contentBody.filter(n => n.type !== 'snippet')

    snippetsToHoist.forEach(s => nameSnippet(ctx, s.name))
    snippetsToHoist.forEach(s => {
      runtime.push(ctx.makeSnippet(s))
    })

    // Build the content block from the filtered DOM body (no snippets — already hoisted)
    const contentDOM = { ...ctx.DOM, body: contentBodyNoSnippets }
    const contentBB = ctx.buildBlock(contentDOM, {
      inline: false,
      allowSingleBlock: false,
    })

    // Emit: mountedBlock(anchor, () => promise, pendingBlock, contentBlock, failedBlock, onerror)
    // If the promise resolves to a falsy value, contentBlock is suppressed.
    runtime.push(xNode('mounted:block', {
      block: contentBB.block,
      promiseExpr,
      pendingRef,
      failedRef,
      onerrorExpr
    }, (w, nd) => {
      w.write(true, `$$runtime.mountedBlock(__anchor, () => ${nd.promiseExpr}, `)
      w.write(`${nd.pendingRef}, `)
      w.add(nd.block)
      w.write(`, ${nd.failedRef}`)
      if (nd.onerrorExpr !== 'null') w.write(`, ${nd.onerrorExpr}`)
      w.writeLine(');')
    }))

    runtime.push(
      xNode('addStyle', (w) => {
        if (!ctx.css.active()) return
        const style = ctx.css.getContent()
        if (!style) return
        if (typeof ctx.config.css === 'function') ctx.config.css(style, ctx.config.path, ctx, w)
        else if (ctx.config.css)
          w.writeLine(`$$runtime.addStyles('${ctx.css.id}', \`${Q(style)}\`);`)
        else ctx.css.result = style
      })
    )
    return
  }

  const bb = ctx.buildBlock(ctx.DOM, {
    inline: true,
    allowSingleBlock: true,
    template: { name: '$$parentElement', cloneNode: true },
    adoptable: ctx.config.hydratable && !TARGETS[ctx.config.target],
  })

  if (bb.singleBlock) {
    runtime.push(
      xNode('attach-single', { block: bb.singleBlock, reference: bb.reference }, (w, n) => {
        if (n.reference) {
          // Component singleBlock — reference is the instVar ($$inst_0).
          // Emit as: const $$inst_0 = Component(...); then get $$dom from it.
          w.add(n.block)
          w.writeLine(`let $$parentElement = ${n.reference}.$dom;`)
        } else {
          w.write(true, 'let $$parentElement = ')
          w.add(n.block)
          w.write('.$dom;')
        }
      })
    )
  } else {
    runtime.push(bb.template)
    runtime.push(bb.source)
  }

  runtime.push(
    xNode('addStyle', (w) => {
      if (!ctx.css.active()) return
      const style = ctx.css.getContent()
      if (!style) return
      if (typeof ctx.config.css === 'function') ctx.config.css(style, ctx.config.path, ctx, w)
      else if (ctx.config.css)
        w.writeLine(`$$runtime.addStyles('${ctx.css.id}', \`${Q(style)}\`);`)
      else ctx.css.result = style
    })
  )

  runtime.push(
    xNode('return-dom', (w) => {
      w.writeLine('$$runtime.append(__anchor, $$parentElement);')
    })
  )
}

/**
 * A {#snippet}'s name, for {@render} and for an expression that hands it on:
 * `{provideSlot('sidebar', sidebar)}` → `provideSlot('sidebar', $$snippet_sidebar)`.
 * A script name of the same spelling is refused (checkSnippetNames); an {#each}
 * or {#await} name in scope here still takes precedence.
 */
function nameSnippet(ctx, name) {
  ctx.localSnippetNames.add(name)
  if (ctx.accessors && ctx.accessors[name] === undefined) ctx.accessors[name] = `$$snippet_${name}`
}

export function buildBlock(data, option = {}) {
  const ctx = this
  const rootTemplate = xNode.node({ inline: true })
  let rootSVG = false
  let requireFragment = option.template?.requireFragment || false
  const binds = xNode.block()
  const result = {}
  const inuseBefore = Object.assign({}, ctx.inuse)
  const closeConsts = constScope(ctx)

  if (!option.parentElement) option.parentElement = '$$parentElement'
  if (option.each?.blockPrefix) binds.push(option.each.blockPrefix)

  if (option.allowSingleBlock) {
    const visibleNodes = data.body.filter((n) => {
      if (n.type === 'comment' && !ctx.config.preserveComments) return false
      return true
    })
    if (visibleNodes.length === 1) {
      const n = visibleNodes[0]
      // Components must go through the full buildBlock path to get an anchor
      // comment in the template. Skip the singleBlock short-circuit for them.
      if (n.type === 'node' && n.name.match(/^[A-Z]/)) {
        // fall through to normal build path
      } else if (n.type === 'node') {
        // non-component single node — old singleBlock path intact
      }
    }
  }

  const go = (data, isRoot, tpl) => {
    const hasConst = data.body.some((n) => n.type === 'systag' && /^@const\b/.test(n.value))
    const afterConsts = []
    let body = data.body.filter((n) => {
      if (['script', 'style'].includes(n.type)) return false
      if (n.type === 'comment' && !ctx.config.preserveComments) return false
      if (n.type === 'fragment') {
        const f = ctx.makeFragment?.(n)
        if (f) binds.push(f)
        return false
      }
      // Extract snippets — compile them as hoisted local functions, exclude from template
      if (n.type === 'snippet') {
        nameSnippet(ctx, n.name)
        if (!hasConst) {
          binds.push(ctx.makeSnippet(n))
          return false
        }
        // Emitted here and compiled after the {@const}s beside it, whose names it
        // would otherwise read as the plain values they had at mount.
        const slot = xNode.block()
        binds.push(slot)
        afterConsts.push(() => slot.push(ctx.makeSnippet(n)))
        return false
      }
      return true
    })

    for (let i = 1; i < body.length; ) {
      if (body[i].type === 'text' && body[i - 1].type === 'text') {
        body[i - 1].value += body[i].value
        body.splice(i, 1)
      } else i++
    }

    if (isRoot) {
      let svg = false,
        other = false
      body.forEach((node) => {
        // A component and these draw no element of their own here.
        if (node.type !== 'node' || /^[A-Z]/.test(node.name)) return
        if (node.name === 'mesa' && ['window', 'document', 'body', 'head'].includes(node.elArg)) return
        if (svgElements[node.name]) svg = true
        else other = true
      })
      // A block inside <svg> parses in the SVG namespace whatever its root
      // tag is; a root <a> is legal in both, and judged alone it made a
      // hotspot's <ellipse> an HTMLUnknownElement (FJS-1613).
      if ((svg && !other) || (ctx.namespace === 'svg' && (svg || other))) rootSVG = true
    }

    let labelRequest = null

    const requireLabel = (final, noParent) => {
      if (labelRequest) {
        if (labelRequest.final) {
          labelRequest.set(tpl.push(xNode.nodeComment({ label: true })))
        } else {
          if (final) labelRequest.final = true
          if (noParent) labelRequest.noParent = true
          return labelRequest
        }
      }
      labelRequest = {
        name: null,
        node: null,
        final,
        noParent,
        set(n) {
          labelRequest.name = n.bindName()
          labelRequest.node = n
          labelRequest = null
        },
        resolve() {
          if (!labelRequest.node) {
            if (labelRequest.noParent)
              labelRequest.set(tpl.push(xNode.nodeComment({ label: true })))
            else if (isRoot) {
              labelRequest.name = tpl._boundName = option.parentElement
              labelRequest = null
            } else {
              labelRequest.name = tpl.bindName()
              labelRequest = null
            }
          }
        }
      }
      return labelRequest
    }

    // A BLOCK owns its anchor — the same rule a component invocation follows,
    // and for the same reason (`FJS-110`). A pending label is otherwise
    // satisfied by the next text node, and `tpl` keeps those as separate
    // entries while the emitted template is ONE STRING, where adjacent text
    // parses as a single DOM Text node. Two blocks separated only by
    // whitespace then resolve to that one node, and for a block the cost is
    // worse than a stale prop push: each inserts its content before the shared
    // anchor, so the second block's DOM sits inside the first block's
    // [marker, anchor) range — tearing the first branch down removes the
    // second one's content, and the block that built it sees no reason to run
    // again. `FJS-512`, which read as a `{#if}` going stale while an attribute
    // beside it stayed current.
    const ownAnchor = (kind) => {
      const label = requireLabel(true, true)
      label.set(tpl.push(xNode.nodeComment({ label: true, value: kind })))
      return label
    }

    // `tpl.push` joins a string onto a text entry already last, and the parser
    // joins adjacent text the same way. Two runs that are still separate here
    // had a node between them that draws nothing in place ({@const},
    // <mesa:window>, a portal), so when either is written by a binding they
    // need a node each: sharing one, the later write erases the other's text.
    // <title> and <textarea> hold text only: a comment there parses as its own
    // source, so they get no separator.
    const pushText = (value, bound) => {
      const prev = last(tpl.children)
      if (prev?.$type === 'node:text' && (bound || prev._boundName) && !/^(title|textarea)$/.test(tpl.name))
        tpl.push(xNode.nodeComment({ value: 'text' }))
      return tpl.push(value)
    }

    const buildNode = (n) => {
      if (n.type === 'text') {
        if (n.value.includes('{')) {
          // pathOnly is the PROSE rule only (FJS-D213), the same split
          // coerceNullish makes below: an attribute is markup somebody wrote by
          // hand, where a brace can only have been meant as an expression.
          const pe = ctx.parseText(n.value, {
            pathOnly: ctx.config?.pathInterpolation === true
          })
          ctx.detectDependency(pe)
          let textNode
          if (pe.staticText != null) {
            textNode = pushText(pe.staticText, false)
          } else {
            textNode = pushText(' ', true)
            // Use rewriteTextResult so reactive variable references are read through signals.
            // coerceNullish is the TEXT rule only (FJS-D208): an attribute value
            // still carries whatever it evaluates to, because `null` there means
            // remove and `undefined` there means leave alone.
            // Holes in one text run share one write. A live hole beside others
            // is a memo of its own, so a change re-runs only the holes that
            // name it (step 1.3); the write re-joins the cached values.
            const holes = []
            const verdict = {}
            const ruled = templatePart(ctx, verdict)
            const holeCount = pe.parts.filter((p) => p.type === 'exp').length
            const part = ruled && holeCount > 1
              ? (raw) => {
                const own = {}
                const code = templateRead(ctx, raw, own)
                if (own.unruled) verdict.unruled = true
                if (!own.live) return code
                verdict.live = true
                const name = `$$hole${ctx.uniqIndex++}`
                holes.push(`const ${name} = $$runtime.createMemo(() => (${code}));`)
                return `${name}()`
              }
              : ruled
            const exp = rewriteTextResult(pe, ctx.accessors ?? null, { coerceNullish: true, rewritePart: part })
            const live = ruledLive(verdict)
            const once = !live
            for (const h of holes) binds.push(xNode.raw(h))
            if (!once) { liveBinding(ctx, n.start); hydrationVar(ctx, textNode, n.start) }
            binds.push(
              xNode('bindText', { el: textNode.bindName(), exp, live, srcStart: n.start }, (w, nd) => {
                // _renderGroup turns a one-line constant into this write and
                // passes a multi-line one through; left a bindText, the flagged
                // client counts that node as a read nobody keyed (FJS-4573).
                if (once && nd.exp.includes('\n')) w.writeLine(`${nd.el}.nodeValue = ${mark(nd.srcStart)}${nd.exp};`)
                else w.writeLine(`${verdictTag(nd.live)}$$runtime.bindText(${nd.el}, () => (${mark(nd.srcStart)}${nd.exp}));`)
              })
            )
          }
          labelRequest?.set(textNode)
        } else {
          const _sn = pushText(n.value, false); labelRequest?.set(_sn)
        }
      } else if (n.type === 'node') {
        if (n.name === 'mesa') {
          if (n.elArg === 'boundary') {
            if (isRoot) requireFragment = true

            // Watch the async-derived values this boundary's body reads — not
            // every one in the component. See boundaryWatchSet for the two cases
            // that keep the old whole-component union.
            const allAsyncVars = Object.values(ctx.analysis.vars || {}).filter(v => v.isAsync)
            const asyncVars = boundaryWatchSet(allAsyncVars, n.body, ctx)

            // Co-located snippets inside <mesa:boundary> body
            const bodySnippets = (n.body || []).filter(nd => nd.type === 'snippet')
            const hasPendingLocal = bodySnippets.some(s => s.name === 'pending')
            const hasFailedLocal  = bodySnippets.some(s => s.name === 'failed')

            // Global snippets in top-level DOM body (fallback)
            const globalSnippets = scopeSnippets(ctx.DOM.body)
            const hasPendingGlobal = !hasPendingLocal && globalSnippets.some(s => s.name === 'pending')
            const hasFailedGlobal  = !hasFailedLocal  && globalSnippets.some(s => s.name === 'failed')

            // Waiting on nothing and catching nothing: the boundary is inert.
            if (!asyncVars.length && !hasFailedLocal && !hasFailedGlobal) {
              ctx.analysis.warnings.push(
                '<mesa:boundary> reads no async value and has no `failed` snippet, so it neither waits nor catches. ' +
                'Read the awaited value inside it, or add {#snippet failed(error, reset)}.'
              )
            }

            // Co-located snippets are declared beside the boundaryBlock call, which
            // names them. A name declared already, by another boundary or by a
            // global snippet, is a second `const` in one scope or one out of
            // reach in another branch, so that boundary gets a scope of its own.
            const ownScope = bodySnippets.some(s => ctx.localSnippetNames.has(s.name))
            const out = ownScope ? xNode.block() : binds
            bodySnippets.forEach(s => {
              nameSnippet(ctx, s.name)
              out.push(ctx.makeSnippet(s))
            })
            if (ownScope) binds.push(xNode('boundary:scope', { body: out }, (w, nd) => {
              w.writeLine('{')
              w.indent++
              w.add(nd.body)
              w.indent--
              w.writeLine('}')
            }))

            // Content = non-snippet children of <mesa:boundary>
            const contentBody = (n.body || []).filter(nd => nd.type !== 'snippet')
            const contentBlock = ctx.buildBlock({ body: contentBody }, { inline: false })

            // Under the flag the boundary is a keyed block of its own: anchored
            // on whatever follows it, it had no key the server could bracket
            // its branch with (FJS-4517).
            const hydBoundary = ctx.config?.hydratable && !TARGETS[ctx.config.target]
            // Never the parent element: content goes in before the anchor, so a
            // boundary that is a last child would render outside its parent.
            const label = hydBoundary ? ownAnchor('boundary') : requireLabel(true, true)
            if (hydBoundary) {
              hydrationVar(ctx, label, n.start)
              hydrationSite(ctx, 'block', n.start)
            }

            const statesExpr = asyncVars.length
              ? `[${asyncVars.map(v => `$$async_${v.name}`).join(', ')}]`
              : '[]'

            const pendingRef = (hasPendingLocal || hasPendingGlobal)
              ? '$$runtime.anchored((__anchor) => $$snippet_pending(__anchor))'
              : 'null'
            const failedRef = (hasFailedLocal || hasFailedGlobal)
              ? '$$runtime.anchored((__anchor, $$err, $$reset) => $$snippet_failed(__anchor, () => $$err, () => $$reset))'
              : 'null'

            out.push(xNode('boundary:bind',
              { label, statesExpr, block: contentBlock.block, pendingRef, failedRef },
              (w, nd) => {
                w.write(true, `$$runtime.boundaryBlock(${nd.label.name}, () => (${nd.statesExpr}), `)
                w.add(nd.block)
                w.write(`, ${nd.pendingRef}`)
                w.write(`, ${nd.failedRef}`)
                w.writeLine(');')
              }
            ))
          } else if (n.elArg === 'window' || n.elArg === 'document' || n.elArg === 'body') {
            // <mesa:window> / <mesa:document> / <mesa:body>
            // onevent — add listener to the global target, cleaned up on destroy.
            // bind:prop — window-only property bindings (scrollY, innerWidth etc.)
            // These are self-closing — children are silently ignored otherwise.
            const target = n.elArg   // 'window' | 'document' | 'body'

            // Enforce self-closing: children inside these are always a mistake.
            const realChildren = (n.body || []).filter(
              c => !(c.type === 'text' && !c.value.trim())
            )
            if (realChildren.length) {
              ctx.analysis.errors.push(
                `<mesa:${target}> is self-closing and cannot have children. ` +
                `Use <mesa:${target} onevent={handler} /> (self-closing syntax).`
              )
            }
            n.attributes.forEach((p) => {
              if (p._skip) return
              const pname = p.name

              const on = eventAttribute(pname)
              if (on) {
                const { event, modifiers } = on
                const rawHand = p.value ? unwrapExp(p.value) : '() => {}'
                let handler = ctx.accessors ? rewriteExpr(rawHand, ctx.accessors, ctx.setters, ctx.proxyFireFns) : rawHand

                const mods = applyEventModifiers(ctx, modifiers, event, liveEventHandler(rawHand, handler))
                handler = mods.handler

                binds.push(xNode('globalEvent', { target, event, handler, optsStr: mods.optsStr }, (w, nd) => {
                  w.writeLine(`$$runtime.addGlobalEvent('${nd.target}', '${nd.event}', ${nd.handler}${nd.optsStr});`)
                }))
                return
              }

              // bind:prop — window properties only
              if (pname.startsWith('bind:')) {
                if (target !== 'window') {
                  ctx.analysis.errors.push(
                    `bind: is only supported on mesa:window, not mesa:${target}`
                  )
                  return
                }
                const prop = pname.slice(5)
                if (!Object.hasOwn(WINDOW_BINDS, prop)) {
                  ctx.analysis.errors.push(
                    `mesa:window bind:${prop} — not a bindable window property; ` +
                    `bind: takes ${Object.keys(WINDOW_BINDS).join(', ')}`
                  )
                  return
                }
                const varName = p.value ? unwrapExp(p.value) : prop
                const setter = ctx.setters?.[varName]
                if (!setter) {
                  ctx.analysis.errors.push(
                    `mesa:window bind:${prop}={${varName}} — '${varName}' must be a top-level let variable`
                  )
                  return
                }
                // Only the scroll position can be written.
                const getter = WINDOW_BINDS[prop] === 'scroll' ? `, () => (${ctx.accessors[varName]})` : ''
                binds.push(xNode('windowBind', { prop, setter, getter }, (w, nd) => {
                  w.writeLine(`$$runtime.bindWindow('${nd.prop}', ${nd.setter}${nd.getter});`)
                }))
              }
            })
            if (isRoot) requireFragment = true
          } else if (n.elArg === 'portal') {
            // <mesa:portal to={expr}>children</mesa:portal>
            // Renders children into a different DOM node (e.g. document.body).
            // Removes them on destroy. Fully reactive — if `to` changes, portal moves.
            if (isRoot) requireFragment = true
            const toProp = n.attributes.find((a) => a.name === 'to')
            const toRaw = toProp?.value ? unwrapExp(toProp.value) : 'document.body'
            const toExp = ctx.accessors ? templateRead(ctx, toRaw) : toRaw
            ctx.detectDependency(toRaw)
            // A portal's children land in `to`, not here, so they are HTML
            // even when the portal is written inside an <svg>.
            const ns = ctx.namespace
            ctx.namespace = 'html'
            const portalBlock = ctx.buildBlock(n, { inline: true })
            ctx.namespace = ns
            binds.push(xNode('portal', { block: portalBlock, toExp }, (w, nd) => {
              if (nd.block.source) {
                w.write(true, `$$runtime.portal(() => (${nd.toExp}), $$runtime.makeBlock(`)
                w.add(nd.block.template)
                w.write(', ($$parentElement) => {', true)
                w.indent++
                w.add(nd.block.source)
                w.indent--
                w.write(true, '}));', true)
              } else {
                w.write(true, `$$runtime.portal(() => (${nd.toExp}), $$runtime.makeBlock(`)
                w.add(nd.block.template)
                w.write('));', true)
              }
            }))
          } else if (n.elArg === 'head') {
            // <mesa:head> — render children into document.head, remove on destroy.
            // Does NOT set requireFragment because head content is not inserted into
            // the page's DOM template — it goes to document.head via addToHead().
            // Setting requireFragment here caused the page's $tpl0 to become a fragment
            // template, which broke child() traversal for single-root pages.
            //
            // Special case: <style> children are extracted and injected as raw style
            // elements — they must not go through the CSS scoper (buildBlock strips them).
            const styleChildren = (n.body ?? []).filter(c => c.type === 'style')
            const nonStyleChildren = (n.body ?? []).filter(c => c.type !== 'style')
            const nonStyleNode = { ...n, body: nonStyleChildren }

            // Emit raw <style> injections for each <style> child
            for (const styleNode of styleChildren) {
              // style nodes store their CSS in .content
              const cssText = (styleNode.content ?? '').trim()
              if (cssText) {
                binds.push(xNode('headStyle', { cssText }, (w, nd) => {
                  const escaped = nd.cssText.replace(/[\\`]|\$\{/g, '\\$&')
                  w.write(true, `$$runtime.addHeadStyle(\`${escaped}\`);`, true)
                }))
              }
            }

            // Handle non-style children normally
            const draws = (c) => c.type === 'text' ? c.value.trim() : c.type !== 'comment' || ctx.config.preserveComments
            if (nonStyleChildren.some(draws)) {
              // A template with no tag in it is a text node, not a factory.
              const textOnly = nonStyleChildren.every((c) => c.type === 'text' || c.type === 'comment')
              const titled = hasTitle(nonStyleChildren) ? ', true' : ''
              const headBlock = ctx.buildBlock(nonStyleNode, { inline: true })
              binds.push(xNode('headBlock', { block: headBlock, titled }, (w, nd) => {
                if (nd.block.source) {
                  w.write(true, '$$runtime.addToHead($$runtime.makeBlock(')
                  w.add(nd.block.template)
                  w.write(', ($$parentElement) => {', true)
                  w.indent++
                  w.add(nd.block.source)
                  w.indent--
                  w.write(true, `})()${nd.titled});`, true)
                } else {
                  // nd.block.template is a $$runtime.template(...) factory — call it to get DOM
                  w.write(true, `$$runtime.addToHead(${textOnly ? '$$runtime.makeBlock(' : ''}`)
                  w.add(nd.block.template)
                  w.write(`${textOnly ? ')()' : '()'}${nd.titled});`, true)
                }
              }))
            }
          } else if (n.elArg === 'element') {
            // <mesa:element this={tag}> — an element whose tag is an expression.
            //
            // Compiled as the placeholder element `MESA_DYNAMIC_TAG` so the whole
            // ordinary element path runs over it — attributes, events, bindings,
            // children, CSS scoping — and wrapped in a keyBlock on the tag, which
            // rebuilds when it changes. $$runtime.dynamicElement then transplants
            // the placeholder onto an element created from the live expression.
            //
            // A tag SELECTOR in a scoped <style> cannot match it: the scoper works
            // on the parsed template, where the tag is the placeholder. Match on a
            // class instead.
            const thisProp = n.attributes.find(a => a.name === 'this')
            const rawTag = thisProp?.value ? unwrapExp(thisProp.value) : null
            if (!rawTag) {
              ctx.analysis.errors.push(
                '<mesa:element> requires a tag expression: <mesa:element this={tag}>.'
              )
              return
            }
            const tagExp = ctx.accessors ? templateRead(ctx, rawTag) : rawTag
            ctx.detectDependency(rawTag)
            const elNode = {
              ...n,
              name: MESA_DYNAMIC_TAG,
              elArg: null,
              attributes: n.attributes.filter(a => a !== thisProp)
            }
            const block = ctx.buildBlock({ body: [elNode] }, { inline: true })
            // Its own anchor, as a block's: with the placeholder gone the
            // whitespace on either side parses as ONE text node, and a label
            // satisfied by that node put the element ahead of the whitespace
            // that preceded it.
            const label = ownAnchor('element')
            hydrationSite(ctx, 'block', dynamicElementBlock(n.start))
            hydrationVar(ctx, label, dynamicElementBlock(n.start))
            binds.push(xNode('dynamic-element', { label, tagExp, block }, (w, nd) => {
              w.write(true, `$$runtime.keyBlock(${nd.label.name}, () => (${nd.tagExp}), `)
              // svgToFragment hands back the nodes themselves, not a factory.
              const built = nd.block.template.svg ? '() => ' : ''
              w.write(`$$runtime.makeBlock($$runtime.dynamicElement(() => (${nd.tagExp}), ${built}`)
              w.add(nd.block.template)
              w.write(')')
              if (nd.block.source) {
                w.write(', ($$parentElement) => {', true)
                w.indent++
                w.add(nd.block.source)
                w.indent--
                w.write(true, '}')
              }
              w.write(')')
              if (!nd.label.node) w.write(', true')
              w.write(');', true)
            }))
            if (isRoot) requireFragment = true
          } else if (n.elArg === 'mounted') {
            // The top-level one was lifted out of the body before this ran; any
            // that reaches here is nested, where it gates nothing.
            ctx.analysis.errors.push(
              '<mesa:mounted> gates the whole template and must be a top-level ' +
              'node of the component.'
            )
          } else {
            // Anything else under the mesa: namespace emitted NOTHING and said
            // nothing — the element and every child vanished from the output, so
            // a misspelling read as "the feature does not work" (`FJS-023`).
            ctx.analysis.errors.push(
              `<mesa:${n.elArg}> is not a Mesa element. Known: ` +
              `${MESA_ELEMENTS.join(', ')}.` +
              (n.elArg === 'self'
                ? ' A component renders itself by importing its own file — ' +
                  "import Tree from './Tree.mesa' inside Tree.mesa, then <Tree />."
                : '')
            )
          }
          return
        }

        const held = heldComponent(ctx, n)
        if (held) {
          if (isRoot) requireFragment = true
          const label = ownAnchor('key')
          hydrationVar(ctx, label, held.start)
          binds.push(ctx.makeKeyBlock(held, label))
          return
        }

        if (n.name === 'component' || n.name.match(/^[A-Z]/)) {
          if (isRoot) requireFragment = true
          // Always push an anchor comment for component invocations — both at root
          // level (where it's the fragment anchor) and inside element templates
          // (where it becomes a comment node inside the element for append() to use).
          // Without this, non-root components resolve to the parent *element* as
          // anchor, making append(el, dom) = el.before(dom) a no-op on detached nodes.
          //
          // And it must be a comment of the component's OWN, never a text node it
          // happens to sit beside. A pending label is otherwise satisfied by the
          // next text node (see the text branch above), and `tpl` keeps those as
          // separate entries while the emitted template is one STRING — where
          // adjacent text parses as a single DOM Text node. So two components
          // separated only by whitespace, inside a block, both resolved their
          // anchor to that one node. The DOM was right (each inserts before the
          // same node, in order) and nothing looked wrong, but the component
          // registry is keyed BY ANCHOR: the second registration replaced the
          // first, and the first component never received another prop push for
          // the life of the page. `FJS-110` — a kit <Button disabled={…}> beside
          // a <Button>Cancel</Button> stayed disabled forever while a plain
          // <button> with the identical expression followed it.
          const label = ownAnchor(n.name)
          hydrationVar(ctx, label, n.start)
          const component = ctx.makeComponent(n)
          binds.push(insertComponent(component, label))
          return
        }

        const el = xNode.node({ name: n.name })
        tpl.push(el)
        labelRequest?.set(el)
        const firstBind = binds.body.length
        const lastBinds = []
        n.attributes.forEach((p) => {
          if (p._skip) return

          // {…expr} spread — emit spreadAttributes(el, () => expr) at runtime
          if (p.name.startsWith('{...') && p.name.endsWith('}')) {
            const rawExpr = p.name.slice(1, -1)   // strip outer { }
            const spreadExpr = rawExpr.slice(3)   // strip leading ...
            const verdict = {}
            const exp = ctx.accessors ? templateValue(ctx, spreadExpr, verdict) : spreadExpr
            ctx.detectDependency(spreadExpr)
            // Keyed whatever it reads: a constant object may hold a handler, and
            // the client needs the node to put it on.
            liveBinding(ctx, n.start)
            hydrationVar(ctx, el, n.start)
            const later = writtenAfter(ctx, n.attributes, p)
            binds.push(
              xNode('spreadAttributes', { el: el.bindName(), exp, later }, (w, nd) => {
                const names = nd.later ? `, () => [${nd.later}]` : ''
                w.writeLine(`$$runtime.spreadAttributes(${nd.el}, () => (${nd.exp})${names});`)
              })
            )
            return
          }

          const b = ctx.bindProp(p, n, el)
          if ((LIVE_ATTRIBUTE.has(b?.bind?.$type) && b.bind.live) || REACHED_ELEMENT.has(b?.bind?.$type)) {
            liveBinding(ctx, n.start)
            hydrationVar(ctx, el, n.start)
          }
          if (b?.first) binds.body.splice(firstBind, 0, b.bind)
          else if (b?.last) lastBinds.push(b.bind)
          else if (b?.bind) binds.push(b.bind)
        })
        for (const bind of lastBinds) binds.push(bind)
        n.classes.forEach((c) => el.class.add(c))
        // An element that arrives already stamped came out of Markdown, whose
        // template lines are not the file's: its value is the file's
        // `line:column` and only the file name is missing (FJS-1711).
        const _own = el.attributes.findIndex((a) => a.name === LOC_ATTR)
        if (_own >= 0) {
          const _at = ctx.locIn(el.attributes[_own].value)
          if (_at) el.attributes[_own].value = _at
          else el.attributes.splice(_own, 1)
        } else {
          const _loc = ctx.locOf(n.start)
          if (_loc) el.attributes.push({ name: LOC_ATTR, value: _loc })
          // An element showing one field of a loaded file takes that file's
          // line when the value was recorded (`FJS-D1231`): a template line is
          // shared by every entry it draws.
          const _read = _loc && !TARGETS[ctx.config.target] ? fieldRead(n, ctx) : null
          if (_read) {
            binds.push(
              xNode('stampFrom', { el: el.bindName(), ..._read }, (w, nd) => {
                w.writeLine(`$$runtime.stampFrom(${nd.el}, () => [${nd.box}, ${nd.key}]);`)
              })
            )
          }
        }
        el.voidTag = n.voidTag
        if (!n.closedTag) {
          const ns = ctx.namespace
          if (n.name === 'svg') ctx.namespace = 'svg'
          else if (n.name === 'math') ctx.namespace = 'math'
          else if (n.name === 'foreignObject') ctx.namespace = 'html'
          go(n, false, el)
          ctx.namespace = ns
        }
      } else if (n.type === 'each') {
        if (isRoot) requireFragment = true
        const eachAnchor = ownAnchor('each')
        hydrationVar(ctx, eachAnchor, n.start)
        binds.push(ctx.makeEachBlock(n, { label: eachAnchor }).source)
      } else if (n.type === 'virtual-each') {
        assertAt(!isRoot,
          `{#virtual each} needs an element of its own around it — its rows and spacers are drawn in that element, which is the scroll container. Wrap the block in one, e.g. <div style="height:400px;overflow-y:auto">…</div>.`,
          n.start)
        binds.push(ctx.makeVirtualEachBlock(n, { label: ownAnchor('virtual-each') }))
      } else if (n.type === 'if') {
        if (isRoot) requireFragment = true
        const ifAnchor = ownAnchor('if')
        hydrationVar(ctx, ifAnchor, n.start)
        binds.push(ctx.makeifBlock(n, ifAnchor))
      } else if (n.type === 'key') {
        if (isRoot) requireFragment = true
        const keyAnchor = ownAnchor('key')
        hydrationVar(ctx, keyAnchor, n.start)
        binds.push(ctx.makeKeyBlock(n, keyAnchor))
      } else if (n.type === 'await') {
        if (isRoot) requireFragment = true
        const awaitAnchor = ownAnchor('await')
        hydrationVar(ctx, awaitAnchor, n.start)
        binds.push(ctx.makeAwaitBlock(n, awaitAnchor))
      } else if (n.type === 'systag') {
        if (n.value.startsWith('@render ')) {
          if (isRoot) requireFragment = true
          binds.push(ctx.makeRenderTag(n, ownAnchor('render')))
        } else if (n.value.startsWith('@html ')) {
          if (isRoot) requireFragment = true
          const rawExpr = n.value.slice('@html '.length).trim()
          const exp = ctx.accessors ? templateRead(ctx, rawExpr) : rawExpr
          ctx.detectDependency(rawExpr)
          const label = ownAnchor('html')
          hydrationSite(ctx, 'block', n.start)
          hydrationVar(ctx, label, n.start)
          // Inside a block the anchor's parent is a fragment at first run, so
          // the runtime cannot read the namespace off the DOM.
          const ns = ctx.namespace === 'svg' || ctx.namespace === 'math' ? `, '${ctx.namespace}'` : ''
          binds.push(xNode('html-tag', { label, exp, ns }, (w, nd) => {
            w.writeLine(`$$runtime.createEffect(() => { $$runtime.setInnerHTML(${nd.label.name}, ${nd.exp}${nd.ns}); });`)
          }))
        } else if (n.value.startsWith('@const ')) {
          const decl = constDeclaration(ctx, n.value)
          if (decl.error) ctx.analysis.errors.push(decl.error)
          else {
            ctx.detectDependency(n.value.slice('@const '.length))
            binds.push(xNode('constTag', { lines: decl.lines }, (w, nd) => {
              for (const l of nd.lines) w.writeLine(l)
            }))
          }
        } else {
          // An unknown {@tag} used to be dropped in silence — this branch was a
          // comment reading "other @directives fall through silently". A typo
          // ({@rendr items}) or a Svelte habit ({@debug x}) compiled clean,
          // emitted nothing, and left you hunting for markup that was never
          // there. {@debug n} and {@nonsense n} produced byte-identical output.
          const tag = (n.value.match(/^@[\w-]*/) || ['@'])[0]
          const hint = tag === '@debug'
            ? " Mesa's inspector is $.inspect(expr) — top-level, dev-only, and it unwraps proxies."
            : ''
          ctx.analysis.warnings.push(
            `Unknown template tag {${tag} …} — dropped, nothing was emitted for it. ` +
            `Known tags are {@render}, {@html} and {@const}; {@attach} goes inside ` +
            `an element's tag, not on its own.${hint}`
          )
        }
      } else if (n.type === 'comment') {
        // A node of its own: pushed as a string it joined the text beside it,
        // and every walk past it counted one node too few.
        const _cn = tpl.push(xNode.baseNode('node:author-comment', { content: n.content }, (w, nd) => w.write(nd.content)))
        labelRequest?.set(_cn)
      }
    }
    body.forEach((n) => {
      const reported = ctx.analysis.errors.length
      try {
        buildNode(n)
        locateReported(ctx, reported, n)
      } catch (e) {
        throw locateThrown(ctx, e, n)
      }
    })
    afterConsts.forEach((make) => make())

    labelRequest?.resolve()
  }

  try { go(data, true, rootTemplate) } finally { closeConsts() }

  // The adopting pass rewrites a template call. A page that is only text is
  // built as a bare text node, which it never sees.
  if (option.adoptable && rootTemplate.children.every((c) => c.$type === 'node:text')) requireFragment = true

  let innerBlock = null
  if (binds.body.length) {
    innerBlock = xNode.block()
    if (!option.oneElement) {
      innerBlock.push(
        xNode('bindNodes', { tpl: rootTemplate, root: option.parentElement }, (w, n) => {
          // Pass 1: mark which subtrees contain bindings.
          const mark = (node) => {
            let binding = !!node._boundName
            ;(node.children || [])
              .slice()
              .reverse()
              .forEach((child) => {
                if (mark(child)) {
                  binding = true
                  node._innerBinding = true
                }
              })
            return binding
          }
          mark(n.tpl)

          // Pass 2: emit explicit let-statements for each bound node.
          //
          // Since compact mode strips inter-element whitespace from the template
          // HTML, each xNode child index maps 1-to-1 to a DOM sibling index —
          // there are no surprise whitespace text nodes between elements.
          // We advance using .firstChild / .nextSibling only as needed, deriving
          // each node's expression from the nearest preceding reference at the
          // same level. Intermediate (unbound) elements with inner bindings get
          // a cheap $$t temp variable so their children have a stable anchor.
          //
          // This completely replaces the old path-string + refer() approach.
          // Benefits: readable compiled output, no ^ climb-back, immune to the
          // whitespace desync that caused refer() to return null elements.

          const stmts = []
          let tempIdx = 0

          const walkEmit = (node, parentExpr) => {
            let cursor = null    // JS expression for the last referenced sibling
            let cursorIdx = -1  // xNode sibling index of cursor

            ;(node.children || []).forEach((child, idx) => {
              if (!child._boundName && !child._innerBinding) return

              // Build the JS expression to reach this DOM node.
              let expr
              if (cursor === null) {
                // No prior sibling reference — descend from parent then step right.
                expr = `${parentExpr}.firstChild`
                for (let k = 0; k < idx; k++) expr += '.nextSibling'
              } else {
                // Advance from the last known position.
                const steps = idx - cursorIdx
                expr = cursor
                for (let k = 0; k < steps; k++) expr += '.nextSibling'
              }

              if (child._boundName) {
                stmts.push(`let ${child._boundName} = ${expr};`)
                cursor = child._boundName
                cursorIdx = idx
              }

              if (child._innerBinding) {
                // Need a stable anchor to descend into this node's children.
                // Reuse the bound name if available; otherwise mint a temp.
                let anchor
                if (child._boundName) {
                  anchor = child._boundName
                } else {
                  anchor = `$$t${tempIdx++}`
                  stmts.push(`let ${anchor} = ${expr};`)
                  cursor = anchor
                  cursorIdx = idx
                }
                walkEmit(child, anchor)
              }
            })
          }

          const single = n.tpl.children.length === 1 && !requireFragment
          if (single) {
            const topNode = n.tpl.children[0]
            // The root IS the single element — no firstChild needed for it.
            if (topNode._boundName) stmts.push(`let ${topNode._boundName} = ${n.root};`)
            if (topNode._innerBinding) walkEmit(topNode, topNode._boundName ?? n.root)
          } else {
            // Multi-root fragment: walk the template's children directly.
            walkEmit(n.tpl, n.root)
          }

          stmts.forEach((s) => w.writeLine(s))
        })
      )
    }
    innerBlock.push(binds)
    if (option.inline) result.source = innerBlock
  } else {
    result.name = '$$runtime.noop'
    result.source = null
  }

  if (!option.inline) {
    const template = xNode.template({ body: rootTemplate, svg: rootSVG, requireFragment })
    if (option.template) Object.assign(template, option.template)
    else template.inline = true

    result.block = xNode(
      'block',
      {
        $wait: [innerBlock],
        innerBlock,
        tpl: template,
        each: option.each,
        parentElement: option.parentElement
      },
      (w, n) => {
        w.write('$$runtime.makeBlock(')
        w.add(n.tpl)
        if (!w.isEmpty(n.innerBlock)) {
          if (n.each) {
            w.write(`, ($$parentElement, ${n.each.itemName}`)
            if (n.each.indexName) w.write(`, ${n.each.indexName}`)
            w.write(') => {', true)
          } else {
            w.write(`, ($$parentElement) => {`, true)
          }
          w.indent++
          w.add(n.innerBlock)
          w.indent--
          w.write(true, '}')
        }
        w.write(')')
      }
    )
  } else {
    result.template = xNode.template({ body: rootTemplate, svg: rootSVG, requireFragment })
    if (option.template) Object.assign(result.template, option.template)
    else result.template.inline = true
  }

  result.inuse = {}
  for (const k in ctx.inuse) result.inuse[k] = ctx.inuse[k] - (inuseBefore[k] || 0)
  return result
}

function insertComponent(component, label) {
  return xNode(
    'insert-component',
    { makeBind: component.makeBind, label },
    (w, n) => {
      // n.label.name is the comment node from DOM traversal — used as the anchor.
      const anchorName = n.label.name
      w.add(n.makeBind(anchorName))
    }
  )
}

// ─── 7. PARTS ─────────────────────────────────────────────────────────────────

export function makeifBlock(data, label) {
  hydrationSite(this, 'block', data.start)
  const getBlock = (b) => {
    if (b.singleBlock)
      return xNode('make-block', { block: b.singleBlock }, (w, n) => {
        w.write('() => ')
        w.add(n.block)
      })
    return b.block
  }

  const parts = []
  data.parts.forEach((part) => {
    const rx = part.value.match(/^(#if|:elif|:else\s+if)\s(.*)$/s)
    const rawExp = rx?.[2]?.trim()
    assert(rawExp, 'Wrong binding: ' + part.value)
    // Rewrite condition expression so reactive lets read through signals.
    const exp = this.accessors ? templateRead(this, rawExp) : rawExp
    this.detectDependency(exp)
    parts.push({ exp, block: getBlock(this.buildBlock(part, { allowSingleBlock: true })) })
  })
  const elseBlock = data.elsePart
    ? getBlock(this.buildBlock({ body: data.elsePart }, { allowSingleBlock: true }))
    : null

  return xNode('if:bind', { label, parts, elseBlock }, (w, n) => {
    w.write(true, `$$runtime.ifBlock(${n.label.name}, `)
    if (n.parts.length === 1) {
      w.write(
        n.elseBlock
          ? `() => (${n.parts[0].exp}) ? 0 : 1`
          : `() => (${n.parts[0].exp}) ? 0 : null`
      )
      w.indent++
    } else {
      w.write('() => {')
      w.indent++
      n.parts.forEach((p, i) => w.write(true, `if(${p.exp}) return ${i};`))
      if (n.elseBlock) w.write(true, `return ${n.parts.length};`)
      w.write(true, '}')
    }
    const allParts = n.elseBlock ? [...n.parts, { block: n.elseBlock }] : n.parts
    w.write(', [')
    allParts.forEach((p, i) => {
      if (i) w.write(', ')
      w.add(p.block)
    })
    w.write(']')
    w.indent--
    w.write(true)
    if (!n.label.node) w.write(', true')
    w.write(');', true)
  })
}

export function makeKeyBlock(data, label) {
  hydrationSite(this, 'block', data.start)
  const rx = data.value.match(/^#key\s+(.+)$/s)
  assert(rx, 'Wrong #key expression: ' + data.value)
  const rawExp = rx[1].trim()
  const exp = this.accessors ? templateRead(this, rawExp) : rawExp
  this.detectDependency(exp)
  const inner = this.buildBlock(data, { inline: true })

  return xNode('key:bind', { label, exp, block: inner }, (w, n) => {
    w.write(true, `$$runtime.keyBlock(${n.label.name}, () => (${n.exp}), `)
    if (n.block.source) {
      w.write('$$runtime.makeBlock(')
      w.add(n.block.template)
      w.write(', ($$parentElement) => {', true)
      w.indent++
      w.add(n.block.source)
      w.indent--
      w.write(true, '})')
    } else {
      w.write('$$runtime.makeBlock(')
      w.add(n.block.template)
      w.write(')')
    }
    if (!n.label.node) w.write(', true')
    w.write(');', true)
  })
}

// ─── {#snippet name(args)} / {@render name(args)} ─────────────────────────────

/**
 * splitArgs — split an argument list at top-level commas.
 * `r, i` → ['r', 'i'];  `f(a, b), i` → ['f(a, b)', 'i'].
 */
function splitArgs(src) {
  const out = []
  let depth = 0, start = 0
  for (let i = 0; i < src.length; i++) {
    const c = src[i]
    if (c === '"' || c === "'") { i = afterString(src, i) - 1; continue }
    if (c === '`') { i = afterTemplate(src, i) - 1; continue }
    if (c === '/' && !/[/*]/.test(src[i + 1])) { i = afterRegex(src, i, start) - 1; continue }
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') depth--
    else if (c === ',' && depth === 0) { out.push(src.slice(start, i)); start = i + 1 }
  }
  const tail = src.slice(start)
  if (tail.trim()) out.push(tail)
  return out.map(a => a.trim()).filter(Boolean)
}

/**
 * snippetParam — one declared parameter → the name the compiled function takes,
 * and what each name it binds reads through.
 *
 *   person       → { param: 'person',  reads: { person: 'person()' } }
 *   [name, q]    → { param: '$$arg0',  reads: { name: '$$arg0()[0]', q: '$$arg0()[1]' } }
 *   { id, label } → { param: '$$arg0', reads: { id: '$$arg0().id', label: '$$arg0().label' } }
 *
 * A pattern cannot be written into the parameter list, because the value that
 * arrives there is the GETTER — `{@render row(p)}` emits `row(el, () => p())`,
 * so `(__anchor, [name, q])` destructures a function and throws `function is
 * not iterable` from the compiled file, naming nothing (FJS-339).
 *
 * Destructuring at the top of the body instead would read the argument once,
 * and a snippet's DOM is built once: that is the frozen-argument bug the
 * getters exist to prevent (VISION §9.5), and it is why `{#each}`'s answer —
 * unwrap the item, then destructure — does not transfer. A block re-runs per
 * item; a snippet does not. So the destructuring moves into the READ, and each
 * bound name keeps its own subscription.
 *
 * The getter is numbered per component, as `$$patN` is: a snippet nested in
 * another closes over the outer getter, and one name for both would shadow it.
 */
export function snippetParam(ctx, raw, snippetName) {
  const src = raw.trim()
  if (/^[A-Za-z_$][\w$]*$/.test(src)) return { param: src, reads: { [src]: `${src}()` } }

  const param = `$$arg${ctx._snippetArgSeq ?? 0}`
  ctx._snippetArgSeq = (ctx._snippetArgSeq ?? 0) + 1
  const bad   = (why) => assert(false,
    `{#snippet ${snippetName}}: cannot destructure the parameter \`${src}\` — ${why}. ` +
    `A snippet argument arrives as a getter, so each name in a pattern is compiled into a ` +
    `read of its own; only a flat [a, b] or { a, b: c } can be. Take the value whole and ` +
    `destructure inside the body if you do not need it to update.`)

  const isArray = src.startsWith('[') && src.endsWith(']')
  const isObj   = src.startsWith('{') && src.endsWith('}')
  if (!isArray && !isObj) bad('it is neither an identifier nor a flat pattern')

  const reads = {}
  const parts = src.slice(1, -1).split(',')
  parts.forEach((partRaw, i) => {
    // A hole in an array pattern — `[, b]` — binds nothing and skips a slot.
    const part = partRaw.trim()
    if (!part) return
    if (part.includes('=')) bad('a default value cannot be read lazily')
    if (part.startsWith('...')) bad('a rest element cannot be read lazily')
    if (/[[\]{}]/.test(part)) bad('a nested pattern is not supported')

    if (isArray) {
      assert(/^[A-Za-z_$][\w$]*$/.test(part), `{#snippet ${snippetName}}: \`${part}\` is not a binding name`)
      reads[part] = `${param}()[${i}]`
      return
    }
    const [key, alias] = part.split(':').map(s => s.trim())
    assert(/^[A-Za-z_$][\w$]*$/.test(key), `{#snippet ${snippetName}}: \`${key}\` is not a property name`)
    const bound = alias ?? key
    assert(/^[A-Za-z_$][\w$]*$/.test(bound), `{#snippet ${snippetName}}: \`${bound}\` is not a binding name`)
    reads[bound] = `${param}().${key}`
  })

  assert(Object.keys(reads).length, `{#snippet ${snippetName}}: the pattern \`${src}\` binds nothing`)
  return { param, reads }
}

/**
 * makeSnippet — compile {#snippet name(args)}...{/snippet} to a local function.
 *
 * The snippet compiles to:
 *   const $$snippet_name = (__anchor, arg1, arg2) => {
 *     const $$parentElement = $tpl_N()
 *     ... bindings ...
 *     __anchor.before($$parentElement)
 *   }
 *
 * The snippet closes over reactive variables from the outer component scope.
 * Each {@render name(expr)} call mounts a fresh instance before its anchor.
 *
 * ── Arguments are GETTERS ─────────────────────────────────────────────────
 *
 * `{@render row(order)}` passes `() => order`, and inside the body `order`
 * resolves through `order()`. A snippet's DOM is built once and then kept up to
 * date by the same effects everything else uses, so an argument that arrives as
 * a plain value is read once and frozen — the caller's next value never reaches
 * the markup. That is what made a kit Table draw its first set of rows and then
 * ignore the store: no error, no re-render, just stale cells.
 *
 * Reading through a getter keeps the fine-grained model. The read happens
 * inside the binding's own effect, so it subscribes to whatever signal the
 * caller's expression touched.
 */
export function makeSnippet(data) {
  const ctx = this
  const { name, rawArgs, body } = data
  // A snippet declared inside a component tag is emitted under a unique name —
  // it is passed as a prop, not resolved by {@render}, and two components in
  // the same block may each take one called `row`.
  const varName = data.varName ?? `$$snippet_${name}`

  // Each parameter is an identifier or a destructuring pattern. A pattern binds
  // several names to ONE getter, so what changes is the expression each of them
  // reads through, never the getter itself — see snippetParam.
  const params   = rawArgs ? splitArgs(rawArgs).map((a) => snippetParam(ctx, a, name)) : []
  const argNames = params.map(p => p.param)

  // Inside the body, an argument reads through its getter. Saved and restored
  // around the build, so a same-named outer variable is shadowed for the
  // snippet's body and nowhere else.
  const savedAccessors = {}
  if (ctx.accessors) {
    for (const p of params) for (const [bound, read] of Object.entries(p.reads)) {
      savedAccessors[bound] = ctx.accessors[bound]
      ctx.accessors[bound] = read
    }
  }

  // Build as non-inline — produces result.block which is a makeBlock(tpl, fn) expression.
  // Each {@render} call invokes the block factory to get a fresh cloned DOM fragment.
  const block = ctx.buildBlock({ body }, { inline: false })

  if (ctx.accessors) {
    for (const bound of Object.keys(savedAccessors)) {
      if (savedAccessors[bound] === undefined) delete ctx.accessors[bound]
      else ctx.accessors[bound] = savedAccessors[bound]
    }
  }

  return xNode('snippet-def', { name, varName, argNames, block, content: !!data.content }, (w, n) => {
    // A parameter the caller passed nothing for reads as undefined.
    const argList = ['__anchor', ...n.argNames.map((a) => `${a} = () => {}`)].join(', ')
    // The block is a makeBlock(...) expression — we wrap it in a function.
    // Args are passed as plain values; reactive outer vars close over their signal getters.
    w.writeLine(n.content
      ? `const ${n.varName} = $$runtime.content((${argList}) => {`
      : `const ${n.varName} = (${argList}) => {`)
    w.indent++
    w.write(true, 'const $$frag = (')
    w.add(n.block.block)
    w.writeLine(')();')    // call makeBlock factory to get a fresh clone
    w.writeLine('__anchor.before($$frag.$dom ?? $$frag);')
    w.indent--
    w.writeLine(n.content ? '});' : '};')
  })
}

/**
 * makeRenderTag — compile {@render name(args)} to a snippet call.
 *
 * Resolution order:
 *   1. Local {#snippet name} → $$snippet_name(anchor, args)
 *   2. Declared variable (export let / let / const) holding a snippet function
 *      → const $$v = get($$sig_name); if ($$v) $$v(anchor, args)
 *   3. Optional-chained form name?.() → treat as (2) unconditionally
 */
/**
 * `{@render name(args)}`, `{@render name?.(args)}` or `{@render name}`, taken
 * apart: the callee's name, whether it is optional-chained, the raw argument
 * text and each argument. One owner for the DOM builder and for `lower()`.
 */
export function parseRenderTag(value) {
  const expr = value.slice('@render '.length).trim()
  const callMatch = expr.match(/^([\w$]+)\s*(\??\.)?\s*\((.*)\)$/s)
  const rawArgs = callMatch ? callMatch[3].trim() : ''
  return {
    expr,
    name: callMatch ? callMatch[1] : expr.replace(/\??\.\(\)$/, '').trim(),
    optional: expr.includes('?.'),
    rawArgs,
    args: rawArgs ? splitArgs(rawArgs) : [],
  }
}

/**
 * A block's `{@const}` scope: what `constDeclaration` writes into
 * `ctx.accessors` while it is open is put back when it closes. The DOM
 * builder opens one per `buildBlock` and `lower()` one per block body, since
 * that is where the declaration's JavaScript `const` lives; a read past the
 * block called a memo that was not in scope there, and the ReferenceError was
 * contained into a blank (FJS-2273).
 */
export function constScope(ctx) {
  const outer = ctx._constScope
  const frame = ctx._constScope = []
  const plain = ctx._plainConsts
  const sources = ctx._bindSources
  return () => {
    ctx._constScope = outer
    ctx._plainConsts = plain
    ctx._bindSources = sources
    if (!ctx.accessors) return
    for (const { name, prev } of frame.reverse()) {
      if (prev === undefined) delete ctx.accessors[name]
      else ctx.accessors[name] = prev
    }
  }
}

/**
 * `{@const name = expr}` or `{@const { a, b } = expr}`, taken apart: the names
 * it binds, the value's source and, for a pattern, its own source; or
 * `{ error }`. One owner for the declaration and for whoever lists what a
 * template reads.
 */
function parseConstTag(tagValue) {
  const constExpr = tagValue.slice('@const '.length).trim()
  const eqIdx = constExpr.indexOf('=')
  // A pattern is split by the parser: its own defaults hold `=`, so the
  // first one is not the assignment.
  let pattern = null
  if (/^[[{]/.test(constExpr)) {
    try {
      const decl = acorn.parse(`const ${constExpr}`, { ecmaVersion: 'latest' }).body[0].declarations[0]
      if (decl.init) {
        pattern = {
          names: patternBindingNames([decl.id]),
          source: constExpr.slice(0, decl.id.end - 6),
          value: constExpr.slice(decl.init.start - 6, decl.init.end - 6),
        }
      }
    } catch {}
  }
  if (eqIdx === -1 || (!pattern && /^[[{]/.test(constExpr))) {
    return { error: '{@const}: expected assignment form: {@const name = expr}' }
  }
  return {
    pattern,
    names: pattern ? pattern.names : [constExpr.slice(0, eqIdx).trim()],
    value: pattern ? pattern.value : constExpr.slice(eqIdx + 1).trim(),
  }
}

/**
 * `{@const name = expr}` or `{@const { a, b } = expr}`, read once for every
 * target: `{ names, value, code, lines }` with `lines` the statements that
 * declare it, or `{ error }`. A value that reads reactive state is a memo, and
 * each name it binds is then read through the memo; a value that reads none
 * is a plain `const`, and its names shadow an outer accessor as themselves.
 * Either way the names stay registered until the open `constScope` closes.
 */
export function constDeclaration(ctx, tagValue) {
  const { error, pattern, names, value } = parseConstTag(tagValue)
  if (error) return { error }
  const verdict = {}
  const code = ctx.accessors ? templateValue(ctx, value, verdict) : value
  // A default (`{ a = d }`) or a computed key is an expression of its own.
  const taken = pattern && eachPattern(pattern.source, ctx.accessors)
  const live = ruledLive(verdict) || (pattern && taken !== pattern.source)
  const memo = live ? `$$_const_${names.join('$$')}` : null
  const register = (name, read) => {
    if (!ctx.accessors) return
    ctx._constScope?.push({ name, prev: ctx.accessors[name] })
    ctx.accessors[name] = read
  }
  let lines
  if (memo && pattern) {
    // One memo holds the values the pattern names; each name reads its
    // own key, so a name that is not used wakes nothing.
    names.forEach((nm) => register(nm, `${memo}().${nm}`))
    lines = [
      `const ${memo} = $$runtime.createMemo(() => { const ${taken} = ${code}; return { ${names.join(', ')} }; });`,
      `const { ${names.join(', ')} } = ${memo}();`,
    ]
  } else if (memo) {
    register(names[0], `${memo}()`)
    lines = [`const ${memo} = $$runtime.createMemo(() => (${code}));`, `const ${names[0]} = ${memo}();`]
  } else {
    for (const nm of names) if (ctx.accessors?.[nm] !== undefined) register(nm, nm)
    ctx._plainConsts = [...(ctx._plainConsts ?? []), ...names]
    lines = [`const ${pattern ? taken : names[0]} = ${code};`]
  }
  enterBindSources(ctx, 'const', value, names.map((nm) => [nm, ctx.accessors?.[nm]]))
  return { names, value, code, lines }
}

/** Refuse a `{@render}` that would call something other than what it names. */
export function checkRender(ctx, { name, expr }, node) {
  if (!/^[A-Za-z_$][\w$]*$/.test(name)) {
    ctx.analysis.errors.push(
      `{@render ${expr}} -- {@render} takes a name. Name the snippet first: ` +
      `\`{@const row = o.row}{@render row(x)}\`. — ${ctx.posOf(node.start)}`
    )
  } else if (node.slot && shadowsSnippet(ctx, name)) {
    ctx.analysis.errors.push(
      `${node.slot} is inside a block that binds '${name}', so it would render that value and not ` +
      `the slot's content. Rename the slot or the name the block binds. — ${ctx.posOf(node.start)}`
    )
  }
}

/** Whether what a `{@render}` calls is read through state, so it can be replaced while mounted. */
export const readsState = (accessor, name) => !!accessor && accessor !== name

export function makeRenderTag(data, label) {
  const ctx = this
  hydrationSite(ctx, 'site', data.start)
  hydrationVar(ctx, label, data.start)
  const hyd = ctx.config?.hydratable && !TARGETS[ctx.config.target]
  // Under the flag the call goes through hydRender, which hands the snippet
  // the server's content for this site to adopt.
  const site = (callee, anchor, args) => hyd
    ? `$$runtime.hydRender(${anchor}, ($$a) => ${callee}($$a${args ? ', ' + args : ''}))`
    : `${callee}(${args ? `${anchor}, ${args}` : anchor})`
  const parsed = parseRenderTag(data.value)
  const { expr, name: snippetName, optional: isOptional, rawArgs: rawCallArgs, args } = parsed
  checkRender(ctx, parsed, data)

  // Rewrite any reactive variable reads in the args, then hand each one over as
  // a GETTER — see makeSnippet. A value read here would be read once, when the
  // snippet's DOM is built, and never again.
  const callArgs = args
    .map(a => `() => (${ctx.accessors ? rewriteExpr(a, ctx.accessors, ctx.setters, ctx.proxyFireFns) : a})`)
    .join(', ')

  ctx.detectDependency(rawCallArgs || expr)

  // Route: local snippet vs variable-held snippet
  // A snippet parameter or an {#each} item of the same name is the nearer one.
  const isLocalSnippet = ctx.localSnippetNames.has(snippetName) && !shadowsSnippet(ctx, snippetName)
  const varAccessor = !isLocalSnippet && (ctx.accessors?.[snippetName] ?? (scriptBinds(ctx, snippetName) ? snippetName : null))

  return xNode('render-tag', { label, snippetName, callArgs, isLocalSnippet, varAccessor, isOptional }, (w, n) => {
    const swaps = !n.isLocalSnippet && readsState(n.varAccessor, n.snippetName)
    if (n.isLocalSnippet) {
      // Local {#snippet} — call directly
      w.writeLine(`${site(`$$snippet_${n.snippetName}`, n.label.name, n.callArgs)};`)
    } else if (swaps) {
      w.writeLine(`$$runtime.renderSnippet(${n.label.name}, () => ${n.varAccessor}, ($$at, $$sf) => ${site('$$sf', '$$at', n.callArgs)}${n.isOptional ? ', true' : ''});`)
    } else if (n.varAccessor) {
      // A plain variable holding a snippet function: it cannot change.
      const getter = n.varAccessor.endsWith('()') ? n.varAccessor : `${n.varAccessor}`
      const call = site('$$sf', n.label.name, n.callArgs)
      if (n.isOptional) {
        w.writeLine(`{ const $$sf = ${getter}; if ($$sf) ${call}; }`)
      } else {
        w.writeLine(`{ const $$sf = ${getter}; ${call}; }`)
      }
    } else {
      // Unknown name — assume local snippet (will fail at runtime if wrong)
      w.writeLine(hyd
        ? `${site(`$$snippet_${n.snippetName}`, n.label.name, n.callArgs).replace(`$$snippet_${n.snippetName}(`, (callee) => callee.slice(0, -1) + '?.(')};`
        : `$$snippet_${n.snippetName}?.(${n.callArgs ? `${n.label.name}, ${n.callArgs}` : n.label.name});`)
    }
  })
}

/**
 * The `{#each}` header, taken apart: `#each ITEMS as ITEM[, INDEX] [(KEY)]`.
 * One owner for the DOM builder and for `lower()` in ir.js, so the two cannot
 * disagree on where the key ends or what a destructured item binds.
 *
 * `patNames` is what a destructuring pattern binds; `itemName` is `$$item`
 * then, because the row receives the whole item and destructures it itself.
 */
export function parseEachHeader(value) {
  const rx = value.match(/^#each\s+(.+)\s+as\s+(.+)$/s)
  assert(rx, `Wrong #each expression '${value}'`)
  const arrayName = rx[1]
  let right = rx[2]
  let keyName = null

  // A destructuring pattern, [a, b] or {name, id}, comes off first: a default
  // in it may hold a comma or a call, and neither is the index or the key.
  const isDestructure = right.startsWith('[') || right.startsWith('{')
  let destructurePattern = null
  if (isDestructure) {
    let depth = 0, patEnd = 0
    const open = right[0], close = open === '[' ? ']' : '}'
    for (let ci = 0; ci < right.length; ci++) {
      if (right[ci] === open) depth++
      else if (right[ci] === close) { depth--; if (depth === 0) { patEnd = ci + 1; break } }
    }
    destructurePattern = right.slice(0, patEnd).trim()
    right = right.slice(patEnd)
  }

  // Extract the key expression from the trailing (...) — supports nested parens
  // e.g. `item (item.id)` or `item (item.name + fn(item))`
  const keyRx = right.match(/^(.*?)\s*\((.+)\)\s*$/s)
  if (keyRx) {
    // Verify the parens are balanced — the outer () must wrap the entire key
    const candidate = keyRx[2]
    let depth = 0
    let valid = true
    for (const ch of candidate) {
      if (ch === '(') depth++
      if (ch === ')') { depth--; if (depth < 0) { valid = false; break } }
    }
    if (valid && depth === 0) {
      right = keyRx[1]
      keyName = candidate
    }
  }
  right = right.trim()

  let itemName, indexName = null

  if (isDestructure) {
    // What is left after the pattern and the key is the optional `, idx`
    indexName = right.startsWith(',') ? right.slice(1).trim() || null : null
    // Use a synthetic item name; the destructure happens inside makeItem
    itemName = '$$item'
  } else {
    const rx2 = right.trim().split(/\s*,\s*/)
    assert(rx2.length <= 2, `Wrong #each expression '${value}'`)
    itemName = rx2[0]
    indexName = rx2[1] || null
  }

  let patNames = []
  if (isDestructure) {
    try {
      const fn = acorn.parseExpressionAt(`(${destructurePattern}) => 0`, 0, { ecmaVersion: 'latest' })
      patNames = patternBindingNames(fn.params)
    } catch (e) {
      assert(false, `Wrong #each pattern '${destructurePattern}' in '${value}': ${e.message}`)
    }
  }

  return { arrayName, itemName, indexName, keyName, isDestructure, destructurePattern, patNames }
}

/**
 * Enter the accessor frame a row's expressions are rewritten under: the item
 * and the index become getters (`it` → `it()`), a destructured name a read off
 * the row's pattern function, and the lift register is replaced for the row.
 * Returns `patFn` (the `$$patN` a destructuring row declares, or null) and
 * `restore()`, which puts the outer frame back. The DOM builder and `lower()`
 * both enter it, so a row reads the same way on every target.
 */
export function eachFrame(ctx, header, rowSource) {
  const { arrayName, itemName, indexName, isDestructure, patNames } = header
  let patFn = null
  if (isDestructure) {
    ctx._eachPatternSeq = (ctx._eachPatternSeq ?? 0) + 1
    patFn = `$$pat${ctx._eachPatternSeq}`
  }
  const reads = isDestructure ? patNames.map((n) => [n, `${patFn}().${n}`]) : [[itemName, `${itemName}()`]]
  const prevSources = enterBindSources(ctx, 'row', arrayName, reads)
  const prevAccessors = ctx.accessors ? { ...ctx.accessors } : null
  const outerLift = ctx.accessors?.[EACH_LIFT] ?? null
  let lift = null
  if (ctx.accessors) {
    lift = eachLiftFrame(ctx, {
      getters: isDestructure ? ['$$item', patFn, indexName] : [itemName, indexName],
      rowSource,
    })
    Object.defineProperty(ctx.accessors, EACH_LIFT, { value: lift, configurable: true })
    for (const [n, read] of reads) ctx.accessors[n] = read
    if (isDestructure) ctx.accessors['$$item'] = '$$item()'
    if (indexName) ctx.accessors[indexName] = `${indexName}()`
  }
  // A write to a destructured name would land on the row's raw object and
  // notify nobody. Listing it as a setter is what gets the write refused.
  const prevSetters = ctx.setters
  if (isDestructure && ctx.setters) {
    ctx.setters = { ...ctx.setters, ...Object.fromEntries(patNames.map((n) => [n, n])) }
  }
  const restore = () => {
    ctx.setters = prevSetters
    ctx._bindSources = prevSources
    if (!prevAccessors) return
    ctx.accessors = prevAccessors
    // The copy is a spread, which drops a non-enumerable key: an `{#each}`
    // nested in a row would otherwise end lifting for the rest of that row.
    if (outerLift) Object.defineProperty(ctx.accessors, EACH_LIFT, { value: outerLift, configurable: true })
  }
  return { patFn, lift, restore }
}

/**
 * Record where the names a block binds were read from, as `[name, read]`
 * pairs, and return the outer record for the block's restore. `bindOwner`
 * reads it to find the `let` a write into one of them has to notify.
 */
function enterBindSources(ctx, kind, source, reads) {
  const prev = ctx._bindSources ?? null
  const next = { ...prev }
  for (const [n, read] of reads) if (n) next[n] = { kind, source, read }
  ctx._bindSources = next
  return prev
}

/**
 * What the open blocks bind `name` to: a row or an `{@const}` with the source
 * it was read from, `{ kind: 'opaque' }` for a name with none (a snippet
 * parameter, a `{:then}` value, a row's index), or null when no block binds it.
 */
function blockBinding(ctx, name) {
  const from = ctx._bindSources?.[name]
  // An inner block that binds the same name reads it another way.
  if (from && ctx.accessors?.[name] === from.read) return from
  return templateBinds(ctx, name) ? { kind: 'opaque' } : null
}

/**
 * The variable an `{#each}` list is read from, and whether it is read as a
 * path: `g.items` is `{ name: 'g', path: true }`, `todos.filter(...)` is
 * `{ name: 'todos', path: false }`. A path hands back the same array on every
 * read; a call builds a new one.
 */
function listRoot(source) {
  let node
  try { node = acorn.parseExpressionAt(source, 0, { ecmaVersion: 'latest' }) } catch { return { name: null, path: false } }
  if (source.slice(node.end).trim()) return { name: null, path: false }
  let path = true
  for (;;) {
    if (node.type === 'ChainExpression') node = node.expression
    else if (node.type === 'MemberExpression') node = node.object
    // `rows ?? []` is `rows` whenever there is a row to write to.
    else if (node.type === 'LogicalExpression' && node.operator !== '&&' &&
      node.right.type === 'ArrayExpression' && !node.right.elements.length) node = node.left
    else if (node.type === 'CallExpression') { path = false; node = node.callee }
    else break
  }
  const name = node.type === 'Identifier' ? node.name : null
  return { name, path: path && name !== null }
}

/**
 * What a write into the object `name` holds has to notify: `{ owner }`, the
 * top-level `let` it was read from, followed through rows and `{@const}`s
 * (`{#each g.items as item}` inside `{#each groups as g}` is `groups`);
 * `{ proxy: true }` when that is read through a watch proxy, which notifies on
 * its own; `{ refusal }` when the write would repaint nothing; null when the
 * name comes to something that is no reactive state. Only a source read as a
 * path is followed: a row rebinds past its equality guard only when the list
 * comes back as the same array (RULE 43), and `todos.filter(...)` or a derived
 * `const` is a new array of the same objects, so the count would update and
 * the row would not.
 */
function bindOwner(ctx, name) {
  const alias = name
  const seen = new Set()
  let row = null
  let from
  while (!seen.has(name) && (from = blockBinding(ctx, name))) {
    seen.add(name)
    if (from.kind === 'opaque') {
      return { refusal: `'${name}' is handed in by the block around it (a snippet parameter, a {:then} value or a row's index), which does not say what state it came from, so nothing that shows it would update. Bind the \`let\` it comes from, or write the change in a handler that reassigns it.` }
    }
    const list = listRoot(from.source)
    if (from.kind === 'row') row = name
    if (!list.path && from.kind === 'row') {
      return { refusal: `'${name}' is a row of \`${from.source.trim()}\`, which builds a new list on each read, so the row never sees the write. Bind on a row of the list itself (\`{#each ${list.name ?? 'list'} as ${name}}\`), or write the change in a handler that reassigns the list.` }
    }
    if (!list.path) {
      return { refusal: `'${name}' is a {@const} of \`${from.source.trim()}\`, which is not a path into a \`let\`, so nothing that shows it would update. Bind the place it came from, or write the change in a handler that reassigns it.` }
    }
    name = list.name
  }
  const acc = ctx.accessors?.[name]
  if (acc === `$$runtime.get($$sig_${name})`) return { owner: name }
  if (isProxyAccessor(acc, name)) return { proxy: true }
  if (row) {
    return { refusal: `'${row}' is a row of \`${name}\`, which is not a top-level \`let\`, so the write has no list to notify. Bind on a row of the \`let\` it comes from, or write the change in a handler that reassigns it.` }
  }
  const v = ctx.analysis?.vars?.[name]
  if (v?.kind !== 'const' || !v.isDerived || v.isProp) return null
  const through = name === alias ? '' : `'${alias}' is read from \`${name}\`, and `
  return { refusal: `${through}\`const ${name}\` is derived, so a write into it does not reach the \`let\` it came from and nothing that shows it would update. Bind the \`let\` itself, or write the change in a handler that reassigns it.` }
}

/**
 * A row's destructuring pattern as it is emitted: a default (`{ a = d }`) and
 * a computed key (`{ [k]: v }`) are expressions, so they read through the
 * accessors, while the names the pattern binds stay bare. A copied map leaves
 * the lift register behind, since a pattern has nowhere to declare a `$$selN`.
 */
export function eachPattern(pattern, accessors) {
  if (!pattern || !accessors) return pattern
  return rewriteExpr(`(${pattern}) => 0`, { ...accessors }).slice(1, -') => 0'.length)
}

/**
 * The key function a row block hands its runtime, or null when the header has
 * no key. It takes the raw item, so a destructured key applies the pattern first.
 */
function eachKeyFunction(ctx, header) {
  const { itemName, indexName, keyName, isDestructure, destructurePattern, patNames } = header
  if (!keyName) return null
  if (!isDestructure && keyName === itemName) return xNode('key-function', (w) => w.write('$$runtime.noop'))
  const keyLink = isDestructure ? {} : { [itemName]: '$$item' }
  if (indexName) keyLink[indexName] = '$index'
  const keyExp = replaceKeyword(keyName, (n) => keyLink[n] ?? n)
  // The arrow binds `$$item` and the pattern's names itself: an enclosing
  // destructured row's `$$item` getter would turn the first into `$$item()`,
  // and a `let` of a pattern name would key every row by that one value.
  const keyAccessors = { ...ctx.accessors }
  for (const n of ['$$item', ...patNames]) delete keyAccessors[n]
  const exp = ctx.accessors ? templateRead(ctx, keyExp, null, (src) => rewriteExpr(src, keyAccessors)) : keyExp
  const patAccessors = indexName ? { ...ctx.accessors, [indexName]: '$index' } : ctx.accessors
  return xNode('key-function', { exp, pat: eachPattern(destructurePattern, ctx.accessors && patAccessors) }, (w, n) => {
    w.write(n.pat
      ? `($$item, $index) => { const ${n.pat} = $$item; return ${n.exp}; }`
      : `($$item, $index) => ${n.exp}`)
  })
}

/**
 * `buildBlock`'s `each` option for a row under `eachFrame`.
 *
 * A destructured item is read THROUGH the item signal. A row is rebound in
 * place when its position gets a new item, so a `const` pattern taken once at
 * the top of the row would keep the first item's values for the row's life.
 */
function eachRowOptions(ctx, header, patFn) {
  const { itemName, indexName, isDestructure, destructurePattern, patNames } = header
  if (!isDestructure) return { itemName, indexName }
  return {
    itemName, indexName,
    blockPrefix: xNode('destruct-prefix', { pat: eachPattern(destructurePattern, ctx.accessors), fn: patFn, names: patNames }, (w, n) => {
      w.writeLine(`const ${n.fn} = () => { const ${n.pat} = $$item(); return { ${n.names.join(', ')} }; };`)
    }),
  }
}

/** The `$$selN` a row's lifted equalities read, declared beside its block. */
function writeEachLifts(w, lifts) {
  for (const [outer, name] of lifts) w.writeLine(`const ${name} = $$runtime.createKeyedEquals(() => ${outer});`)
}

export function makeEachBlock(data, option) {
  hydrationSite(this, 'block', data.start)
  this.require('rootCD')

  const header = parseEachHeader(data.value)
  const { arrayName } = header
  const keyFunction = eachKeyFunction(this, header)

  const frame = eachFrame(this, header, templateSource(data.mainBlock))
  const { patFn, lift } = frame

  const nodeItems = trimEmptyNodes(data.mainBlock)

  const block = this.buildBlock(
    { body: nodeItems.length ? nodeItems : data.mainBlock },
    { allowSingleBlock: true, each: eachRowOptions(this, header, patFn) }
  )

  frame.restore()

  let elseBlock = null
  if (data.elseBlock) {
    const eb = this.buildBlock({ body: data.elseBlock }, { allowSingleBlock: false })
    elseBlock = eb.block
  }

  // Rewrite array expression so reactive lets read through signals.
  const rewrittenArray = this.accessors ? templateRead(this, arrayName) : arrayName

  const source = xNode(
    'each',
    {
      keyFunction,
      block: block.block,
      elseBlock,
      label: option.label,
      onlyChild: option.onlyChild,
      arrayExpr: rewrittenArray,
      lifts: lift ? [...lift.names] : []
    },
    (w, n) => {
      const el = n.onlyChild ? n.label : n.label.name
      // mode=1: anchor is the container element itself (append children into it)
      // mode=0: anchor is a comment node (insert before it)
      // onlyChild: the each IS the only child of an element passed directly
      const mode = n.onlyChild ? 1 : !n.label.node ? 1 : 0
      writeEachLifts(w, n.lifts)
      w.writeLine(`$$runtime.$$eachBlock(${el}, ${mode}, () => (${n.arrayExpr}),`)
      w.indent++
      w.write(true)
      if (n.keyFunction) w.add(n.keyFunction)
      else w.write('$$runtime.eachDefaultKey')
      w.write(',')
      w.add(n.block)
      if (n.elseBlock) {
        w.write(', ')
        w.add(n.elseBlock)
      }
      w.indent--
      w.write(true, ');', true)
    }
  )

  this.detectDependency(arrayName)
  return { source }
}

export function makeVirtualEachBlock(data, option) {
  // {#virtual each arr as item (key) height=48 viewport="500px"} — an {#each}
  // header and row, with trailing options, drawn by $$virtualEach.
  const rx = data.value.match(/^#each\s+(.+)\s+as\s+(.+)$/s)
  assert(rx, `Wrong #virtual each expression '${data.value}'`)
  const { optionsExpr, rest } = parseVirtualOptions(rx[2].trim(), data.value)
  const header = parseEachHeader(`#each ${rx[1]} as ${rest}`)
  const keyFunction = eachKeyFunction(this, header)

  const frame = eachFrame(this, header, templateSource(data.mainBlock))
  const nodeItems = trimEmptyNodes(data.mainBlock)
  const block = this.buildBlock(
    { body: nodeItems.length ? nodeItems : data.mainBlock },
    { allowSingleBlock: true, each: eachRowOptions(this, header, frame.patFn) }
  )
  frame.restore()

  const arrayExpr = this.accessors ? templateRead(this, header.arrayName) : header.arrayName
  this.detectDependency(header.arrayName)

  return xNode('virtual-each',
    { label: option.label, arrayExpr, keyFunction, optionsExpr, block: block.block, lifts: frame.lift ? [...frame.lift.names] : [] },
    (w, n) => {
      writeEachLifts(w, n.lifts)
      w.write(true, `$$runtime.$$virtualEach(${n.label.name}, () => (${n.arrayExpr}), `)
      if (n.keyFunction) w.add(n.keyFunction)
      else w.write('null')
      w.write(',')
      w.add(n.block)
      if (n.optionsExpr) w.write(`, ${n.optionsExpr}`)
      w.writeLine(');')
    }
  )
}

/**
 * Split `{#virtual each}`'s trailing options off the `as` binding.
 *
 * `height=48 viewport="500px"` are documented (VISION §9.7) and used to land in
 * the item binding, where `row height=48` became the identifier list — so a
 * component written from the docs died as `Unexpected identifier 'height'`,
 * naming neither the block nor the option. An unrecognized option is refused by
 * name here rather than silently becoming part of the binding again.
 *
 * Scanned at bracket depth 0 only, so a destructuring default (`as { n = 1 }`)
 * and a key expression containing `=` are not mistaken for options.
 */
const VIRTUAL_EACH_OPTIONS = ['height', 'viewport']

function parseVirtualOptions(right, raw) {
  let depth = 0
  let quote = null
  let cut   = -1

  for (let i = 0; i < right.length; i++) {
    const ch = right[i]
    if (quote) { if (ch === quote && right[i - 1] !== '\\') quote = null; continue }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue }
    if (ch === '(' || ch === '[' || ch === '{') { depth++; continue }
    if (ch === ')' || ch === ']' || ch === '}') { depth--; continue }
    if (depth !== 0) continue

    const m = /^\s+([A-Za-z_$][\w$]*)\s*=(?!=)/.exec(right.slice(i))
    if (!m) continue
    assert(
      VIRTUAL_EACH_OPTIONS.includes(m[1]),
      `Unknown {#virtual each} option '${m[1]}' in '${raw}' — the options are ${VIRTUAL_EACH_OPTIONS.join(', ')}`
    )
    if (cut < 0) cut = i
    i += m[0].length - 1
  }

  if (cut < 0) return { optionsExpr: '', rest: right }

  const parts = []
  const OPT_RE = /([A-Za-z_$][\w$]*)\s*=\s*("[^"]*"|'[^']*'|[^\s]+)/g
  let m
  const options = right.slice(cut)
  assert(
    !options.replace(OPT_RE, '').trim(),
    `{#virtual each}: '${options.replace(OPT_RE, '').trim()}' follows an option and would be dropped, ` +
    `in '${raw}' — write the key before the options: \`as row (row.id) height=40\``
  )
  while ((m = OPT_RE.exec(options))) {
    const [, name, rawValue] = m
    if (name === 'height') {
      assert(
        /^\d+(\.\d+)?$/.test(rawValue) && Number(rawValue) > 0,
        `{#virtual each} height must be a positive number of pixels, got '${rawValue}' in '${raw}'`
      )
      parts.push(`height: ${Number(rawValue)}`)
    } else {
      // A bare `viewport=500px` is not a JS string; quote whatever was written.
      const value = /^["'].*["']$/.test(rawValue) ? rawValue.slice(1, -1) : rawValue
      assert(
        !value.includes('{') && !/^\d+(\.\d+)?$/.test(value) || value === '0',
        `{#virtual each} viewport is a CSS length written out, as \`viewport="400px"\`, got '${rawValue}' in '${raw}'`
      )
      parts.push(`viewport: ${JSON.stringify(value)}`)
    }
  }

  return { optionsExpr: `{ ${parts.join(', ')} }`, rest: right.slice(0, cut).trim() }
}

/**
 * Run `fn` with each name a `{:then}` / `{:catch}` parameter binds read as
 * itself: the branch is handed a plain value, and an outer prop or signal of
 * the same name otherwise wins inside the branch, reading the prop.
 */
export function withAwaitParam(ctx, param, fn) {
  if (!param || !ctx.accessors) return fn()
  const parsed = acorn.parseExpressionAt(`(${param}) => 0`, 0, { ecmaVersion: 'latest' })
  const saved = {}
  for (const name of patternBindingNames(parsed.params)) {
    saved[name] = ctx.accessors[name]
    ctx.accessors[name] = name
  }
  try { return fn() } finally {
    for (const name of Object.keys(saved)) {
      if (saved[name] === undefined) delete ctx.accessors[name]
      else ctx.accessors[name] = saved[name]
    }
  }
}

export function makeAwaitBlock(data, label) {
  hydrationSite(this, 'block', data.start)
  const rx = data.value.match(/^#await\s+(.+)$/s)
  assert(rx, 'Wrong #await expression')
  const rawExp = rx[1].trim()
  const exp = this.accessors ? templateRead(this, rawExp, null, (src) => rewriteExpr(src, this.accessors)) : rawExp
  this.detectDependency(rawExp)
  // An adopted await reads the server's value instead of its expression, and
  // still has to re-run when what the expression reads changes.
  let deps
  if (this.config?.hydratable && !TARGETS[this.config.target]) {
    const reads = awaitReads(rawExp, (name) => !!this.accessors?.[name])
    deps = reads === null ? null : this.accessors ? rewriteExpr(reads, this.accessors) : reads
  }

  // A server render writes only the settled branch (FJS-D1647), so no pending
  // binding is ever in the markup a hydratable client adopts.
  this.unkeyed = (this.unkeyed ?? 0) + 1
  let pendingBlock
  try {
    pendingBlock = data.parts.main?.length
      ? this.buildBlock({ body: data.parts.main }, { allowSingleBlock: false }).block
      : null
  } finally { this.unkeyed-- }

  // A default or a computed key in the pattern reads the accessors outside it.
  const thenValue = eachPattern(data.parts.thenValue?.match(/^:then\s*(.*)/s)?.[1]?.trim() || null, this.accessors)
  const thenBlock = data.parts.then?.length
    ? withAwaitParam(this, thenValue, () => this.buildBlock(
        { body: data.parts.then },
        { allowSingleBlock: false, extraArguments: thenValue ? [thenValue] : [] }
      ).block)
    : null

  const catchValue = eachPattern(data.parts.catchValue?.match(/^:catch\s*(.*)/s)?.[1]?.trim() || null, this.accessors)
  const catchBlock = data.parts.catch?.length
    ? withAwaitParam(this, catchValue, () => this.buildBlock(
        { body: data.parts.catch },
        { allowSingleBlock: false, extraArguments: catchValue ? [catchValue] : [] }
      ).block)
    : null

  return xNode(
    'await:bind',
    { label, exp, pendingBlock, thenBlock, catchBlock, thenValue, catchValue, deps, fresh: deps !== undefined },
    (w, n) => {
      w.writeLine(`$$runtime.awaitBlock(${n.label.name}, () => (${n.exp}),`)
      w.indent++
      // pendingBlock — no value passed, keep $$parentElement convention (used by makeBlock)
      const pendingArgs = '($$parentElement) => '
      // thenBlock/catchBlock — awaitBlock calls these as thenBlock(value), catchBlock(err)
      // so the first param IS the resolved/rejected value, not $$parentElement.
      // Drop the leading $$parentElement to correctly bind the value name.
      const thenArgs  = (val) => val ? `(${val}) => `  : '() => '
      const catchArgs = (val) => val ? `(${val}) => `  : '() => '
      w.write(true)
      n.pendingBlock
        ? (w.write(pendingArgs + (n.fresh ? FRESH_OPEN : '')), w.add(n.pendingBlock), n.fresh && w.write(FRESH_CLOSE))
        : w.write('null')
      w.write(',')
      w.write(true)
      n.thenBlock  ? (w.write(thenArgs(n.thenValue)),  w.add(n.thenBlock))  : w.write('null')
      w.write(',')
      w.write(true)
      n.catchBlock ? (w.write(catchArgs(n.catchValue)), w.add(n.catchBlock)) : w.write('null')
      if (n.deps !== undefined) w.write(`,`), w.write(true), w.write(n.deps === null ? 'true, null' : `true, () => (${n.deps})`)
      w.indent--
      w.writeLine(');')
    }
  )
}

// What an `{#await}` expression reads, as `(a, b)`, with every call left out:
// the calls are the fetch the server already made. Null when a read cannot be
// told apart from a call -- a call inside a call's arguments, a member chain or
// a method on a reactive name, a function, an assignment -- and the client then
// evaluates the expression itself.
function awaitReads(exp, reactive) {
  let ast
  try { ast = acorn.parseExpressionAt(exp, 0, { ecmaVersion: 'latest' }) } catch { return null }
  if (exp.slice(ast.end).trim()) return null
  const reads = new Set()
  const rootOf = (n) => { while (n.type === 'MemberExpression') n = n.object; return n }
  // Every computed key on the way to the root: `table[id].url` reads `id` too.
  const keys = (n, inArgs) => {
    for (; n.type === 'MemberExpression'; n = n.object) if (n.computed && !visit(n.property, inArgs)) return false
    return true
  }
  const REFUSED = new Set(['ArrowFunctionExpression', 'FunctionExpression', 'ClassExpression', 'AssignmentExpression',
    'UpdateExpression', 'AwaitExpression', 'YieldExpression', 'TaggedTemplateExpression', 'ImportExpression', 'ThisExpression'])
  const visit = (n, inArgs) => {
    if (!n || typeof n.type !== 'string') return true
    if (REFUSED.has(n.type)) return false
    if (n.type === 'Identifier') { reads.add(n.name); return true }
    if (n.type === 'Literal' || n.type === 'Super' || n.type === 'MetaProperty') return true
    if (n.type === 'CallExpression' || n.type === 'NewExpression') {
      if (inArgs) return false
      const callee = n.callee
      if (callee.type === 'MemberExpression') {
        const root = rootOf(callee)
        if (root.type !== 'Identifier' || reactive(root.name) || !keys(callee, true)) return false
      } else if (callee.type !== 'Identifier') return false
      return n.arguments.every((a) => visit(a, true))
    }
    if (n.type === 'MemberExpression') {
      const root = rootOf(n)
      if (root.type !== 'Identifier' || reactive(root.name)) return false
      return keys(n, inArgs)
    }
    if (n.type === 'Property') return (!n.computed || visit(n.key, inArgs)) && visit(n.value, inArgs)
    for (const key of Object.keys(n)) {
      if (key === 'type' || key === 'start' || key === 'end') continue
      const v = n[key]
      const kids = Array.isArray(v) ? v : [v]
      for (const k of kids) if (k && typeof k.type === 'string' && !visit(k, inArgs)) return false
    }
    return true
  }
  if (!visit(ast, false)) return null
  return reads.size ? `(${[...reads].join(', ')})` : 'undefined'
}

// ─── slots are snippets (FJS-D668) ────────────────────────────────────────────

/** A prop written on a component tag, with the content of its name as the
 *  fallback when the written value is nullish. Every target reads it. */
export const contentFallback = (value, snippet) => `(${value}) ?? ${snippet}`

/** The prop a slot name reaches. The default slot is `children`. */
export const slotProp = (name) => (!name || name === 'default' ? 'children' : name)

const SNIPPET_NAME = /^[A-Za-z_$][\w$]*$/

/**
 * `slot=` and `<slot>` are the HTML spelling of a snippet with no arguments,
 * rewritten to one here, before any target reads the tree, so every runtime
 * has one way content reaches a component (`FJS-D668`). A component that took
 * `header` as a snippet prop dropped `<h2 slot="header">` in silence, and one
 * built around `<slot name="header">` dropped `{#snippet header()}` the same
 * way: a page lost both its headings and both its forms (`FJS-1230`).
 *
 * At a call, each slot's content becomes `{#snippet name()}…{/snippet}` and
 * the unslotted content `{#snippet children()}`, routed by `routeSlots`. In a
 * component, `<slot name="x">fallback</slot>` becomes
 * `{#if x}{@render x()}{:else}fallback{/if}` and `<slot />` becomes
 * `{@render children?.()}`.
 *
 * Mutates `body`. Errors join the parse errors, by position.
 *
 * @returns {{ reads: Set<string>, renders: Set<string> }} the props this
 *   component's own `<slot>`s read, for `declareSlotProps` to declare where
 *   the script does not, and every name it renders content from
 */
export function lowerSlots(ctx, body) {
  const reads = new Set(), renders = new Set()
  const errors = (ctx.DOM._parseErrors ??= [])
  const refuse = (message, n) => errors.push({ message, pos: n?.start ?? null })
  const legal = (name, n, spelling) => {
    if (SNIPPET_NAME.test(name)) return true
    const camel = name.replace(/[^\w$]+(.)?/g, (_, c) => (c ? c.toUpperCase() : ''))
    refuse(`${spelling} names "${name}", which no snippet can be called. A slot is a ` +
      `snippet, so its name is a bare identifier — write '${camel}'.`, n)
    return false
  }

  const lowerList = (list) => {
    if (!Array.isArray(list)) return
    for (let i = 0; i < list.length; i++) list[i] = lowerNode(list[i])
  }
  const lowerInside = (n) => {
    for (const k of ['body', 'mainBlock', 'elseBlock', 'elsePart']) lowerList(n[k])
    if (Array.isArray(n.parts)) for (const p of n.parts) lowerList(p?.body)
    else if (n.parts && typeof n.parts === 'object') for (const v of Object.values(n.parts)) lowerList(v)
  }

  const lowerSlot = (n) => {
    const nameAttr = n.attributes?.find((a) => a.name === 'name')
    const prop = slotProp(n.elArg || nameAttr?.value?.replace(/^['"]|['"]$/g, ''))
    const tag = n.elArg ? `<slot:${n.elArg}>` : '<slot>'
    // A slot is a HOLE, and a hole carries nothing outward: there is no `let:`
    // to read a value with, so an attribute here would reach nobody (`FJS-304`).
    const passed = n.attributes?.filter((a) => a !== nameAttr) ?? []
    if (passed.length) {
      refuse(
        `${tag} takes no attributes, and "${passed[0].name}" would reach nobody — ` +
        `a slot passes the caller's content through, never a value back out. ` +
        `To hand something to the caller, render a snippet with an argument: ` +
        `\`export let ${prop} = null\` and \`{@render ${prop}?.(value)}\`.`, n)
    }
    if (!legal(prop, n, tag)) return { type: 'text', value: '' }
    reads.add(prop)
    const fallback = trimEmptyNodes(n.body ?? [])
      .filter((c) => c.type !== 'comment' || ctx.config?.preserveComments)
    lowerList(fallback)
    if (!fallback.length) return { type: 'systag', value: `@render ${prop}?.()`, slot: tag, start: n.start }
    // The branch and the content in it are both keyed by offset when a page
    // hydrates; under one offset the content's range hides the branch's.
    return {
      type: 'if',
      parts: [{ value: `#if ${prop}`, body: [{ type: 'systag', value: `@render ${prop}()`, slot: tag, start: n.start + 1 }] }],
      elsePart: fallback,
      start: n.start,
    }
  }

  const lowerCall = (n) => {
    const routing = routeSlots(n, ctx.config?.preserveComments)
    for (const { child, target } of routing.mixed) {
      const where = `a {#${child.type}} inside <${n.name}>`
      ctx.warning?.({
        message: target.mixed === 'names'
          ? `Warning: ${where} names more than one slot (${target.names.join(', ')}), so the ` +
            `whole block goes to the default slot and every 'slot=' inside it is ignored. ` +
            `A block belongs to one slot — split it, one per slot.`
          : `Warning: ${where} mixes slotted and unslotted content, so the whole block goes ` +
            `to the default slot and every 'slot=' inside it is ignored. Move the slotted ` +
            `elements out of the block, or slot the block's own wrapper instead.`,
      })
    }
    const given = new Map()
    for (const s of routing.snippets) {
      lowerList(s.body)
      given.set(s.name, s)
    }
    for (const [name, nodes] of routing.slots) {
      const prop = slotProp(name)
      const first = nodes[0] ?? n
      if (!legal(prop, first, `slot="${name}"`)) continue
      if (given.has(prop)) {
        refuse(
          `<${n.name}> is given "${prop}" twice — as {#snippet ${prop}()} and as ` +
          `${prop === 'children' ? 'its unslotted content' : `slot="${name}"`}, and one ` +
          `of them would be dropped. Keep one.`, first)
        continue
      }
      lowerList(nodes)
      given.set(prop, { type: 'snippet', name: prop, rawArgs: '', body: nodes, start: first.start ?? n.start })
    }
    if (n.body || given.size) n.body = [...given.values()]
  }

  const lowerNode = (n) => {
    if (!n || typeof n !== 'object') return n
    if (n.type === 'systag' && n.value?.startsWith('@render ')) renders.add(parseRenderTag(n.value).name)
    if (n.type === 'node' && n.name === 'slot') return lowerSlot(n)
    if (n.type === 'node' && (n.name === 'component' || /^[A-Z]/.test(n.name ?? ''))) {
      lowerCall(n)
      return n
    }
    lowerInside(n)
    return n
  }

  lowerList(body)
  return { reads, renders: new Set([...reads, ...renders]) }
}

/**
 * What a `<slot>` reads is a prop, so a component with `<slot name="header">`
 * and no `export let header` gets one, appended to the script where no offset
 * before it moves. A name the script already declares is left to the script.
 */
export function declareSlotProps(script, reads) {
  if (!reads.size) return script
  const declared = new Set()
  try {
    const ast = acorn.parse(script, { sourceType: 'module', ecmaVersion: 'latest' })
    for (const n of ast.body) {
      const d = n.type === 'ExportNamedDeclaration' ? n.declaration : n
      if (d?.type === 'VariableDeclaration') {
        for (const x of d.declarations) for (const name of patternBindingNames([x.id])) declared.add(name)
      } else if (d?.id?.name) declared.add(d.id.name)
      if (n.type === 'ImportDeclaration') for (const s of n.specifiers) declared.add(s.local.name)
    }
  } catch {
    return script        // reported by the script's own parse
  }
  const missing = [...reads].filter((name) => !declared.has(name))
  return missing.length ? `${script}\n${missing.map((name) => `export let ${name} = null`).join('\n')}\n` : script
}


/*
 * Which named slot a BLOCK child belongs to, or null.
 *
 * `slot=` is an attribute on an element, so `{#if c}<b slot="actions"/>{/if}`
 * put the whole block in the DEFAULT slot: the caller was read as having
 * written the component's content themselves, and a component that branches on
 * `$slots.default` — `<Form>` deciding whether to generate its fields — turned
 * itself off (`FJS-607`). Every branch of that block agrees on one slot, so the
 * block belongs to it.
 *
 * Conservative by construction. An unrecognized node makes it `null`, which is
 * today's behavior, so a block kind added later routes nowhere rather than
 * routing wrongly — the failure direction a walk over an enumeration should
 * have.
 *
 * @returns {{ name: string } | { mixed: 'unslotted' | 'names' } | null}
 */
export function blockSlotTarget(node, preserveComments) {
  const names = new Set()
  let unslotted = false

  const bodies = (n) => {
    const out = []
    // `{#if}` keeps its else in `elsePart`, not in `parts` — reading only
    // `parts` sees one branch of a two-branch block and calls it unanimous.
    for (const k of ['body', 'mainBlock', 'elseBlock', 'elsePart']) {
      if (Array.isArray(n[k])) out.push(n[k])
    }
    if (Array.isArray(n.parts)) {
      for (const p of n.parts) if (Array.isArray(p?.body)) out.push(p.body)
    } else if (n.parts && typeof n.parts === 'object') {
      // `{#await}` keys its branches by name.
      for (const v of Object.values(n.parts)) if (Array.isArray(v)) out.push(v)
    }
    return out
  }

  const visit = (n) => {
    if (!n || typeof n !== 'object') return
    if (n.type === 'comment') { if (preserveComments) unslotted = true; return }
    if (n.type === 'text' && !String(n.value ?? '').trim()) return
    if (n.type === 'node') {
      const a = n.attributes?.find((x) => x.name === 'slot')
      if (a) names.add(a.value?.replace(/^['"]|['"]$/g, '') || 'default')
      else unslotted = true
      return
    }
    const inner = bodies(n)
    if (!inner.length) { unslotted = true; return }
    for (const list of inner) for (const c of list) visit(c)
  }

  for (const list of bodies(node)) for (const c of list) visit(c)

  if (!names.size) return null
  if (unslotted) return { mixed: 'unslotted' }
  if (names.size > 1) return { mixed: 'names', names: [...names] }
  const [name] = names
  return name === 'default' ? null : { name }
}

/**
 * A copy of a block being routed to one slot, with `slot=` dropped from each
 * element `blockSlotTarget` read it from. It stops at an element, as that walk
 * does: a `slot=` inside a child component's own content routes THAT call.
 */
function withoutSlotAttrs(node) {
  if (!node || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(withoutSlotAttrs)
  if (node.type === 'node') {
    return node.attributes?.some((a) => a.name === 'slot')
      ? { ...node, attributes: node.attributes.filter((a) => a.name !== 'slot') }
      : node
  }
  const copy = { ...node }
  for (const k of ['body', 'mainBlock', 'elseBlock', 'elsePart']) {
    if (Array.isArray(node[k])) copy[k] = node[k].map(withoutSlotAttrs)
  }
  if (Array.isArray(node.parts)) {
    copy.parts = node.parts.map((p) => (Array.isArray(p?.body) ? { ...p, body: p.body.map(withoutSlotAttrs) } : p))
  } else if (node.parts && typeof node.parts === 'object') {
    copy.parts = { ...node.parts }
    for (const [k, v] of Object.entries(node.parts)) if (Array.isArray(v)) copy.parts[k] = v.map(withoutSlotAttrs)
  }
  return copy
}

/**
 * Which slot each child of a component call fills. Every target reads this
 * one answer: `makeComponent` builds a block per slot and `lowerComponent`
 * (`ir.js`) lowers one, so the DOM and the terminal cannot route the same
 * child to different holes.
 *
 * A child goes to the slot its `slot=` names, a block to the one slot every
 * branch of it names (`blockSlotTarget`), and anything else to `default`, in
 * document order. A `{#snippet}` child is a prop rather than content and comes
 * back apart.
 *
 * `node` is not touched: `lower` reads the tree before the DOM builder does,
 * so a routed child comes back as a copy without its `slot=`.
 *
 * A slot made only of comments is not content and is left out. Comments are
 * dropped from the output unless `preserveComments` is on, so such a slot
 * rendered nothing and still made `$slots.<name>` true — and `<Form>`, which
 * generates its fields when the caller wrote no controls, lost every field to
 * one HTML comment.
 *
 * @returns {{ slots: Map<string, object[]>, snippets: object[],
 *             mixed: { child: object, target: object }[] }}
 *   `slots` in first-seen order with `default` last, each list trimmed;
 *   `mixed` the blocks left in `default` because their branches disagree,
 *   for the caller to warn about.
 */
export function routeSlots(node, preserveComments) {
  const routed = new Map([['default', []]])
  const snippets = [], mixed = []
  const into = (name, child) => {
    if (!routed.has(name)) routed.set(name, [])
    routed.get(name).push(child)
  }
  for (const child of node.body ?? []) {
    if (child.type === 'snippet') { snippets.push(child); continue }
    const slotAttr = child.type === 'node' && child.attributes?.find((a) => a.name === 'slot')
    if (slotAttr) {
      into(slotAttr.value?.replace(/^['"]|['"]$/g, '') || 'default',
        { ...child, attributes: child.attributes.filter((a) => a.name !== 'slot') })
      continue
    }
    // An element or a call is routed by its own `slot=` only: one beneath it
    // names a slot of the call nearest that child, never of this one.
    const target = child.type !== 'text' && child.type !== 'comment' && child.type !== 'node'
      ? blockSlotTarget(child, preserveComments)
      : null
    if (target?.name) { into(target.name, withoutSlotAttrs(child)); continue }
    if (target?.mixed) mixed.push({ child, target })
    into('default', child)
  }

  const slots = new Map()
  const keep = (name) => {
    const trimmed = trimEmptyNodes(routed.get(name))
    if (trimmed.some((c) => c.type !== 'comment' || preserveComments)) slots.set(name, trimmed)
  }
  for (const name of routed.keys()) if (name !== 'default') keep(name)
  keep('default')
  return { slots, snippets, mixed }
}

/**
 * What `style:prop` reads, in its three spellings: bare reads the variable
 * named for the property (`style:font-size` reads `fontSize`), `{expr}` the
 * expression, and a quoted value with holes is a template (`template: true`,
 * `raw` the text to `parseText`). `bindProp` and `lowerAttributes` (`ir.js`)
 * both read it. Every `raw` goes through the accessors like any expression:
 * a bare name emitted as written is a ReferenceError when it names a signal.
 */
export function styleSource(attr, prop) {
  if (!attr.value) return { raw: toCamelCase(prop), template: false }
  if (attr.type === 'exp' || isOneHole(attr.value)) {
    return { raw: unwrapExp(attr.value), template: false }
  }
  return { raw: attr.value, template: true }
}

/** Whether a quoted value is one `{expr}` and nothing else: `{a}px {b}` opens and closes with a brace too. */
export const isOneHole = (value) => value.startsWith('{') && closingBrace(value, 1) === value.length - 1

/** What `class:name` reads: bare reads the variable of that name, otherwise
 *  the expression. `bindProp` and `lowerAttributes` (`ir.js`) both read it. */
export const classSource = (attr, name) => attr.value ? unwrapExp(attr.value) : name

/**
 * What each attribute on a component call is. Every target reads this one
 * answer, as it reads `routeSlots` for the children: `makeComponent` builds
 * the DOM call from it and `lowerComponent` (`ir.js`) lowers it, so the two
 * cannot pass a prop one way and the other differently.
 *
 * In attribute order, one entry per attribute that does anything:
 *
 * - `prop` — `name`, with `class` renamed `$class` (a reserved word), and the
 *   parsed `attr`, whose value each target lowers itself. An event prop
 *   written with modifiers (`onclick|preventDefault`) is named `onclick` and
 *   carries `event` and `modifiers`, which the target wraps the value in
 * - `spread` — `{...expr}`; `expr` is the source after the dots
 * - `bind` — `bind:name={target}`; `target` defaults to the prop's own name
 * - `bind-this` — `bind:this={target}`, the child's exported interface
 * - `island` — `client:*`, a hint to a server render, never a prop
 * - `refused` — `message` says why and what to write instead; a target
 *   reports it and passes nothing
 *
 * `this` is the dynamic `<component this>`'s target, read by its own path,
 * and has no entry. Nothing is refused by omission: an attribute that cannot
 * reach a child used to be dropped or passed under a name no child declares,
 * both silently.
 */
export function componentAttributes(node) {
  const out = []
  for (const attr of node.attributes ?? []) {
    const name = attr.name
    const refuse = (message) => out.push({ kind: 'refused', name, attr, message })
    if (attr.type === 'attach' || name === '@attach') {
      out.push({
        kind: 'refused', name: '{@attach}', attr,
        message: `{@attach} is not valid on <${node.name}>: an attachment runs on an element, and a ` +
          `component has none of its own. Put it on an element inside the component, or pass the ` +
          `function as a prop for the component to attach.`,
      })
    } else if (name === 'this') {
      continue
    } else if (name.startsWith('client:')) {
      out.push({ kind: 'island', name, attr })
    } else if (eventAttribute(name)?.modifiers.length || /^on[A-Z][\w-]*\|/.test(name)) {
      // A guard or a timer compiles into the value, so it survives the child
      // forwarding it to an element; a listener option has no listener here.
      const { directive, modifiers } = parseModifiers(name)
      const event = directive.slice(2)
      const options = modifiers.filter((m) => LISTENER_OPTIONS.has(m.name)).map((m) => m.name)
      if (options.length) {
        refuse(
          `<${node.name} ${name}> -- ${options.map((o) => `'${o}'`).join(', ')} is an addEventListener ` +
          `option, and a component has no listener of its own to set it on. Put it on the element ` +
          `inside the component, or handle it in the callback.`
        )
      } else {
        out.push({ kind: 'prop', name: directive, attr, event, modifiers })
      }
    } else if (name.startsWith('{...') && name.endsWith('}')) {
      out.push({ kind: 'spread', name, attr, expr: name.slice(4, -1) })
    } else if (name[0] === '{' || name.startsWith('*{') || name[0] === '#') {
      refuse(`<${node.name} ${name}> passes nothing: a component takes props, \`{...spread}\` and \`bind:\`. ` +
        `For a reference to the child, use \`bind:this={ref}\`.`)
    } else if (name === 'bind:this') {
      out.push({ kind: 'bind-this', name, attr, target: attr.value ? unwrapExp(attr.value) : null })
    } else if (name.startsWith('bind:')) {
      const raw = name.slice(5)
      out.push({
        kind: 'bind', name: raw === 'class' ? '$class' : raw, attr,
        target: attr.value ? unwrapExp(attr.value) : raw,
      })
    } else if (name.startsWith('let:')) {
      refuse(
        `<${node.name} ${name}> -- there is no \`let:\`: it would pass a prop literally named "${name}". ` +
        `To take a value from the component, write a snippet: \`{#snippet children(${name.slice(4)})}\`.`
      )
    } else if (name.startsWith('class:') || name.startsWith('part:') || name.startsWith('style:')) {
      // On an element `class:x={cond}` toggles a class; on a component it
      // would be a prop literally named "class:x" that no child reads.
      const prefix = name.split(':')[0]
      refuse(
        `<${node.name} ${name}> -- \`${prefix}:\` does not reach into a component, so the style would be dropped. ` +
        (prefix === 'style'
          ? `\`style="…"\` on the tag is an attribute the child forwards with \`{...$attributes}\`.`
          : `\`class="…"\` on the tag passes through as the component's \`{class}\`; styling a child's part is planned (IDEAS/child-part-styling.md).`)
      )
    } else {
      out.push({ kind: 'prop', name: name === 'class' ? '$class' : name, attr })
    }
  }
  return out
}

/**
 * The two halves of `bind:attr={target}` on an ELEMENT: a getter reading
 * `target` and a setter writing the control's value back into it, or null
 * with the refusal reported when `target` cannot be written. The DOM path
 * and the IR both read it, so a binding one target accepts the other does too.
 */
export function elementBindTarget(ctx, attr, varName) {
  if (templateBinds(ctx, varName)) {
    ctx.analysis.errors.push(
      `bind:${attr}={${varName}} — '${varName}' is bound by the block around it (an {#each} item, a snippet ` +
      `parameter, a {:then} value or a {@const}), and that is a copy nothing else reads. Bind the place it ` +
      `came from: \`{#each names as name, i}\` with \`bind:${attr}={names[i]}\`, or a field, \`bind:${attr}={${varName}.field}\`.`
    )
    return null
  }

  const varEntry = ctx.analysis?.vars?.[varName]

  // Rule 22 — bind: is only valid on export let props.
  if (varEntry?.isProp && varEntry.kind !== 'let') {
    const keyword = varEntry.kind
    const reason = keyword === 'const'
      ? 'immutable prop — component cannot reassign it'
      : 'non-reactive prop — snapshot at mount, ignores parent updates'
    ctx.analysis.errors.push(
      `bind:${attr}={${varName}} — cannot two-way bind \`export ${keyword} ${varName}\` (${reason}). Use \`export let\` for two-way binding.`
    )
    return null
  }

  // The same refusal for a LOCAL immutable binding. The setter below is
  // emitted as `name = $$v` whatever the target is, so a bare `const` or an
  // import compiled clean and threw `TypeError: Assignment to constant
  // variable` on the first keystroke — the one shape acorn cannot catch,
  // since assignment to a const is a runtime error and not a parse error
  // (Invariant 15's blind spot). Only a BARE IDENTIFIER is graded:
  // `bind:value={draft[key]}` is a legitimate write through the else branch.
  if (/^[A-Za-z_$][\w$]*$/.test(varName)) {
    const importedLocals = new Set(
      (ctx.analysis?.imports ?? []).flatMap((d) => (d.specifiers ?? []).map((sp) => sp.local?.name))
    )
    const immutable = varEntry?.kind === 'var'
      // `var` is Mesa's opt-out from reactivity (RULE 13), so this one throws
      // nothing: the write lands and no reader re-runs. What is missing is
      // the OTHER direction — the DOM is written once at mount and never
      // again — so `bind:` here means half of what it means one line away,
      // selected by a keyword the template cannot see. The refusal names the
      // road rather than only the rule: telling someone to declare it `let`
      // answers a question they did not ask, since re-rendering is the thing
      // the `var` was chosen to avoid.
      ? `\`var ${varName}\` is outside the reactive graph (RULE 13), so the DOM would be written once at mount and never again. For two-way, declare it \`let\`. To capture input WITHOUT re-rendering, keep the \`var\` and write it from a handler: \`oninput={e => { ${varName} = e.target.value }}\`.`
      : varEntry?.kind === 'const'
      ? (varEntry.isDerived
          // A derived const is the documented case for the writable derived
          // form: derive a default, let a control override it (VISION §4.5).
          ? `\`const ${varName}\` is derived and authoritative. Use the writable derived form so a control can override it: \`$: ${varName} = ...\``
          : `\`const ${varName}\` cannot be reassigned. Declare it \`let\`.`)
      : importedLocals.has(varName)
        ? `\`${varName}\` is an imported binding and cannot be reassigned. Copy it into a \`let\` first.`
        // A function declaration IS assignable, so this one does not throw —
        // it writes a binding no signal is behind and the control goes dead
        // in silence, which is the worse of the two.
        : ctx.script?.rootFunctions?.[varName]
          ? `\`${varName}\` is a function, not reactive state. Declare a \`let\` to bind to.`
          : null
    if (immutable) {
      ctx.analysis.errors.push(
        `bind:${attr}={${varName}} — cannot two-way bind: ${immutable}`
      )
    return null
    }
  }

  let getter, setter

  if (varEntry && varEntry.kind === 'let') {
    getter = `() => $$runtime.get($$sig_${varName})`
    setter = `$$set_${varName}`
  } else {
    const rw = ctx.accessors ? rewriteExpr(varName, ctx.accessors) : varName
    getter = `() => (${rw})`

    // The WRITE target has to be rewritten too, not just the read.
    //
    // `bind:value={draft[key]}` used to emit
    //     getter: () => ($$runtime.get($$sig_draft)[key])
    //     setter: ($$v) => { draft[key] = $$v }
    // — the getter resolved, the setter referred to a name that no longer
    // exists once `draft` became `$$sig_draft`, so every keystroke threw
    // `ReferenceError: draft is not defined`. Binding to any object property,
    // which is what a form bound to a draft record does, was broken.
    //
    // Only member expressions are rewritten. The rewritten form stays a legal
    // assignment target (`$$runtime.get($$sig_draft)[key] = $$v` is fine),
    // whereas a bare identifier could rewrite to a call expression, and
    // `$$runtime.get($$sig_x) = $$v` is a syntax error.
    //
    // A write into the object a `let` holds notifies nobody, and the author
    // has no place to put the `obj = obj` that fixes it, so the setter ends
    // with it: `bind:value={pick[id]}` left `disabled={!pick[id]}` stale.
    // A row or an `{@const}` holds a piece of that object, so its write
    // notifies the `let` it was read from: `bind:checked={todo.done}` left
    // `class:done` and every count over `todos` stale.
    const isMemberTarget = /[.[]/.test(varName)
    // `(u).n` is `u.n`, and its write notifies the same `let`.
    const root = isMemberTarget ? varName.match(/^[(\s]*([A-Za-z_$][\w$]*)/)?.[1] : null
    const to = root ? bindOwner(ctx, root) : null
    if (to?.refusal) {
      ctx.analysis.errors.push(`bind:${attr}={${varName}} — cannot two-way bind: ${to.refusal}`)
      return null
    }
    const notify = to?.owner
      ? ` $$runtime.set($$sig_${to.owner}, $$runtime.get($$sig_${to.owner}), true);`
      : ''
    setter = `($$v) => { ${isMemberTarget ? rw : varName} = $$v;${notify} }`
  }
  return { getter, setter }
}

/**
 * The setter a `bind:` or `bind:this` writes back through, or null once the
 * reason is reported: a component's entry from `componentAttributes`, or
 * `{ kind: 'bind-this', target }` for `bind:this` on an element. Both targets
 * ask, so a binding with no setter to call reports the same words and is
 * dropped the same way on each. `at` is the position suffix the caller's other
 * errors carry.
 */
export function bindSetter(ctx, a, at) {
  const setter = a.target && !templateBinds(ctx, a.target) ? ctx.setters?.[a.target] : null
  if (setter) return setter
  ctx.analysis?.errors.push(a.kind === 'bind-this'
    ? (a.target
        ? `bind:this={${a.target}} — '${a.target}' must be a top-level let variable`
        : 'bind:this requires a variable: bind:this={myRef}') + at
    : `bind:${a.attr.name.slice(5)}={${a.target}} — '${a.target}' must be a writable top-level ` +
      `\`let\` in this component to receive the child's changes.` + at)
  return null
}

// `mesa:boundary` parses as the name `mesa` with an `elArg`, and opens a block.
const isPlainElement = (n) => n.type === 'node' && !n.elArg && n.name !== 'mesa' && /^[a-z][\w-]*$/.test(n.name ?? '')

/** The snippets of a body and of the elements in it: what `pending` and
 *  `failed` declared outside a `<mesa:boundary>` are looked for among. */
export function scopeSnippets(body) {
  return (body ?? []).flatMap((n) =>
    n.type === 'snippet' ? [n] : isPlainElement(n) ? scopeSnippets(n.body) : [])
}

/**
 * A `{#snippet}` may not share its name with anything the script declares
 * (`FJS-D2400`). Expressions resolved the script's name and `{@render}` the
 * snippet's, so one of the two was always the one the author did not mean —
 * `{@attach track}` beside `{#snippet track()}` attached the snippet, which
 * attached itself, and the page never answered. A snippet written as a child
 * of a component is that component's slot, named for the child's prop, and
 * shadows nothing here.
 */
function checkSnippetNames(ctx) {
  const snippets = []
  ;(function walk(v, inComponent, scope) {
    if (!v || typeof v !== 'object') return
    if (Array.isArray(v)) {
      const own = scope ?? new Set()
      return v.forEach((c) => walk(c, inComponent, own))
    }
    if (v.type === 'snippet' && !inComponent && v.name) {
      snippets.push(v)
      // An element opens no JavaScript scope, so two of a name across sibling
      // elements are one `const` declared twice.
      if (scope?.has(v.name) && v.name !== 'pending' && v.name !== 'failed') {
        ctx.analysis.errors.push(
          `{#snippet ${v.name}()} is declared twice in one block; an element does not open a new ` +
          `one. Rename one of them.` + placeOf(ctx, v)
        )
      }
      scope?.add(v.name)
    }
    const component = v.type === 'node' && (v.name === 'component' || /^[A-Z]/.test(v.name ?? ''))
    for (const k of Object.keys(v)) {
      if (k === 'attributes') continue
      walk(v[k], component && k === 'body', isPlainElement(v) && k === 'body' ? scope : null)
    }
  })(ctx.DOM)
  if (!snippets.length) return

  const declared = scriptDeclarations(ctx)
  const seen = new Set()
  for (const s of snippets) {
    const theirs = declared.get(s.name)
    if (!theirs || seen.has(s.name)) continue
    seen.add(s.name)
    ctx.analysis.errors.push(
      `{#snippet ${s.name}()} and the script's \`${theirs}\` share one name, so an expression ` +
      `reaches one and {@render} the other. Rename one of them.` + placeOf(ctx, s)
    )
  }
}

/** Each name the instance and module scripts declare at top level, as the declaration is spelled. */
function scriptDeclarations(ctx) {
  const declared = new Map()
  const collect = (d, spell) => {
    if (!d) return
    if (d.type === 'Identifier') { if (!declared.has(d.name)) declared.set(d.name, spell(d.name)) }
    else if (d.type === 'ObjectPattern') d.properties.forEach((p) => collect(p.value ?? p.argument, spell))
    else if (d.type === 'ArrayPattern') d.elements.forEach((e) => collect(e, spell))
    else if (d.type === 'AssignmentPattern') collect(d.left, spell)
    else if (d.type === 'RestElement') collect(d.argument, spell)
  }
  for (const node of ctx.script?.ast?.body ?? []) {
    const exported = node.type === 'ExportNamedDeclaration'
    const decl = exported ? node.declaration : node
    if (!decl) continue
    if (decl.type === 'ImportDeclaration') {
      decl.specifiers.forEach((sp) => collect(sp.local, (n) => `import ${n}`))
    } else if (decl.type === 'VariableDeclaration') {
      decl.declarations.forEach((d) => collect(d.id, (n) => `${exported ? 'export ' : ''}${decl.kind} ${n}`))
    } else if (decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') {
      collect(decl.id, (n) => `${exported ? 'export ' : ''}${decl.type === 'ClassDeclaration' ? 'class' : 'function'} ${n}`)
    }
  }
  for (const n of moduleScopeNames(ctx)) {
    if (!declared.has(n)) declared.set(n, `${n}`)
  }
  return declared
}

/**
 * A PascalCase tag or a `{@render}` that names nothing in the file is a call
 * against an undeclared identifier: it compiled clean, threw a ReferenceError
 * in a browser, and failed a prerender with a hint written for a browser global
 * (`FJS-1495`) or a `$$snippet_<name>` the author never wrote -- the `?.` of
 * `{@render children?.()}` does not stop a ReferenceError (`FJS-4516`). The
 * binding set is generous on purpose -- a name mentioned as a word in either
 * script, or in the header of an each/snippet/await/`{@const}`, counts as bound
 * -- because a false refusal breaks a working component and a missed one only
 * falls back to the runtime error.
 */
function checkTemplateNamesBound(ctx, instanceSrc) {
  const headers = []
  const tags = []
  const renders = []
  ;(function walk(v) {
    if (!v || typeof v !== 'object') return
    if (Array.isArray(v)) return v.forEach(walk)
    if (v.type === 'node') {
      if (/^[A-Z]/.test(v.name ?? '')) tags.push(v)
    } else if (v.type === 'systag' && v.value?.startsWith('@render ')) {
      // Not a header: its own text would bind the name it is checked for.
      renders.push(v)
    } else if (['each', 'virtual-each', 'snippet', 'await', 'systag'].includes(v.type)) {
      headers.push(v.value, v.name, v.rawArgs, v.parts?.thenValue, v.parts?.catchValue)
      headers.push(v.thenValue, v.catchValue)
    }
    for (const k of Object.keys(v)) if (k !== 'attributes') walk(v[k])
  })(ctx.DOM)
  if (!tags.length && !renders.length) return

  const haystack = [
    instanceSrc,
    ...ctx.scriptModuleNodes.map((s) => s.content),
    ...headers,
  ].filter((s) => typeof s === 'string').join('\n')
  // Every word not read off a `.`, gathered in one pass: a RegExp built per tag
  // and run over the whole source read a page of forty components forty times,
  // and again for each repeat of a tag that was bound.
  const words = new Set()
  for (const m of haystack.matchAll(/[\w$]+/g)) {
    if (haystack[m.index - 1] !== '.') words.add(m[0])
  }
  const bound = (root) => /^[\w$]+$/.test(root)
    ? words.has(root)
    : new RegExp(`(^|[^\\w$.])${root.replace(/\$/g, '\\$')}(?![\\w$])`).test(haystack)
  const where = (n) => {
    const at = n.start != null ? ctx.posOf(n.start) : null
    return at ? ` — ${at}` : ''
  }
  const seen = new Set()
  for (const n of tags) {
    const root = n.name.split('.')[0]
    if (seen.has(n.name)) continue
    seen.add(n.name)
    if (bound(root)) continue
    ctx.analysis.errors.push(
      `<${n.name}> names nothing in this file. Bind it with \`import ${root} from './${root}.mesa'\` ` +
      `or let the app resolve it through \`autoImport\`.` + where(n)
    )
  }
  for (const n of renders) {
    const root = parseRenderTag(n.value).expr.match(/^[A-Za-z_$][\w$]*/)?.[0]
    if (!root || seen.has(`{@render ${root}}`)) continue
    seen.add(`{@render ${root}}`)
    if (bound(root)) continue
    ctx.analysis.errors.push(
      `{@render ${root}} names nothing in this file. Declare the prop with ` +
      `\`export let ${root} = null\` or write a \`{#snippet ${root}()}\`` +
      (root === 'children' ? ', or receive the content with `<slot />`.' : '.') + where(n)
    )
  }
}

// Browser names the compiler's own runtime (Bun) lacks, so a module block that
// reads one at import is not refused as unbound.
const BROWSER_GLOBALS = new Set([
  'window', 'self', 'document', 'location', 'history', 'navigator', 'screen', 'localStorage',
  'sessionStorage', 'indexedDB', 'caches', 'customElements', 'matchMedia', 'getComputedStyle',
  'requestAnimationFrame', 'cancelAnimationFrame', 'requestIdleCallback', 'cancelIdleCallback',
  'alert', 'confirm', 'prompt', 'open', 'close', 'scrollTo', 'scrollBy', 'devicePixelRatio',
  'innerWidth', 'innerHeight', 'addEventListener', 'removeEventListener', 'dispatchEvent',
  'Element', 'HTMLElement', 'Node', 'NodeList', 'Document', 'DocumentFragment', 'ShadowRoot',
  'Event', 'CustomEvent', 'EventTarget', 'KeyboardEvent', 'MouseEvent', 'PointerEvent', 'Image',
  'Audio', 'Option', 'FormData', 'File', 'FileReader', 'Blob', 'DOMParser', 'XMLSerializer',
  'MutationObserver', 'IntersectionObserver', 'ResizeObserver', 'PerformanceObserver',
  'BroadcastChannel', 'MessageChannel', 'Worker', 'SharedWorker', 'WebSocket', 'EventSource',
  'XMLHttpRequest', 'Notification', 'Storage', 'CSS', 'CSSStyleSheet', 'DOMException',
  'DOMRect', 'DOMMatrix', 'Range', 'Selection', 'AbortController', 'AbortSignal', 'Audio',
  'AudioContext', 'MediaRecorder', 'SpeechSynthesis', 'speechSynthesis', 'visualViewport',
  'trustedTypes', 'crypto', 'performance', 'structuredClone', 'queueMicrotask', 'fetch',
  'WebAssembly', 'OffscreenCanvas', 'ImageData', 'Path2D', 'Intl', 'Temporal',
])

/** Every name a pattern binds, added to `names`. */
function addPatternNames(p, names) {
  if (!p) return
  if (p.type === 'Identifier') names.add(p.name)
  else if (p.type === 'ObjectPattern') p.properties.forEach((x) => addPatternNames(x.value ?? x.argument, names))
  else if (p.type === 'ArrayPattern') p.elements.forEach((x) => addPatternNames(x, names))
  else if (p.type === 'AssignmentPattern') addPatternNames(p.left, names)
  else if (p.type === 'RestElement') addPatternNames(p.argument, names)
}

/**
 * A bare name a `<script module>` reads while the module loads, that nothing in
 * the file declares: the load throws a ReferenceError, the whole route module
 * fails to import, and the page is blank with a console line to say why. A
 * renamed export left `const resource = groups` behind and `vite build`
 * passed (`FJS-3926`). Only code that runs at import is read -- function and
 * class bodies run later -- and a name declared ANYWHERE in the block, or
 * imported by either script, counts as bound, because a false refusal breaks a
 * working file and a missed one falls back to the runtime error.
 */
function checkModuleScriptBound(ctx) {
  const node = ctx.scriptModuleNodes[0]
  if (!node?.content) return
  let ast
  try {
    ast = acorn.parse(node.content, { sourceType: 'module', ecmaVersion: 'latest' })
  } catch {
    return                    // a module script that will not parse is reported elsewhere
  }

  const bound = new Set(moduleScopeNames(ctx))
  const reads = []
  const declare = (n) => {
    if (!n || typeof n !== 'object') return
    if (Array.isArray(n)) return n.forEach(declare)
    if (typeof n.type !== 'string') return
    if (n.type === 'VariableDeclarator') addPatternNames(n.id, bound)
    else if (n.type === 'FunctionDeclaration' || n.type === 'FunctionExpression' || n.type === 'ClassDeclaration' || n.type === 'ClassExpression') {
      if (n.id) bound.add(n.id.name)
      n.params?.forEach((p) => addPatternNames(p, bound))
    } else if (n.type === 'ArrowFunctionExpression') n.params.forEach((p) => addPatternNames(p, bound))
    else if (n.type === 'CatchClause') addPatternNames(n.param, bound)
    for (const k of Object.keys(n)) if (k !== 'type') declare(n[k])
  }
  declare(ast)

  const visit = (n, parent, key) => {
    if (!n || typeof n !== 'object') return
    if (Array.isArray(n)) return n.forEach((x) => visit(x, parent, key))
    if (typeof n.type !== 'string') return
    switch (n.type) {
      case 'Identifier': return void reads.push(n)
      case 'FunctionDeclaration': case 'FunctionExpression': case 'ArrowFunctionExpression': return
      case 'ClassDeclaration': case 'ClassExpression':
        visit(n.superClass)
        return
      case 'MemberExpression':
        visit(n.object)
        if (n.computed) visit(n.property)
        return
      case 'Property':
        if (n.computed) visit(n.key)
        visit(n.value)
        return
      case 'VariableDeclarator':
        visit(n.init)
        return
      case 'ImportDeclaration': case 'ExportAllDeclaration': case 'MetaProperty':
      case 'LabeledStatement': case 'BreakStatement': case 'ContinueStatement': {
        if (n.type === 'LabeledStatement') visit(n.body)
        return
      }
      case 'ExportNamedDeclaration':
        if (n.declaration) visit(n.declaration)
        else if (!n.source) n.specifiers.forEach((s) => visit(s.local))
        return
      case 'ExportDefaultDeclaration':
        visit(n.declaration)
        return
      case 'UnaryExpression':
        if (n.operator === 'typeof' && n.argument.type === 'Identifier') return
        break
    }
    for (const k of Object.keys(n)) if (k !== 'type') visit(n[k], n, k)
  }
  visit(ast.body)

  const seen = new Set()
  for (const id of reads) {
    const name = id.name
    if (seen.has(name) || bound.has(name) || name in globalThis || BROWSER_GLOBALS.has(name)) continue
    seen.add(name)
    ctx.analysis.errors.push(
      `'${name}' is read when <script module> loads and nothing in this file declares it — ` +
      `the import throws a ReferenceError and the route renders blank. Declare or import it, ` +
      `or remove the line.` + placeOf(ctx, node)
    )
  }
}

/**
 * `<C/>` where `C` is state (`const C = on ? A : B`, a component prop), as the
 * `{#key C}<C/>{/key}` that swaps it: a call alone reads `C` once and keeps the
 * first component for good. Null for an import, whose name never changes, and
 * for a `client:*` child, which mounts on its trigger. Both the DOM walk and
 * the IR ask here, so every target swaps the same tags. The block is keyed one
 * past the tag, as `<mesa:element>`'s is, because the call keeps the tag's own.
 */
export function heldComponent(ctx, n) {
  const read = ctx.accessors?.[n.name]
  if (n.held || !/^[A-Z]/.test(n.name) || !read || read === n.name) return null
  if (n.attributes.some((a) => a.name?.startsWith('client:'))) return null
  return { type: 'key', value: `#key ${n.name}`, start: dynamicElementBlock(n.start), body: [{ ...n, held: true }] }
}

export function makeComponent(node, option = {}) {
  const ctx = this
  hydrationSite(ctx, 'site', node.start)
  // If the component name is a reactive variable (derived const, let signal, etc.),
  // the call must go through its accessor to get the current component function value.
  // e.g. `const Component = entry?.component` → accessor = '$$runtime.get(Component)'
  //       call site becomes: $$runtime.get(Component)(anchor, props)
  const rawName = option.self ? '$$selfComponent' : node.name
  const accessor = !option.self && ctx.accessors?.[rawName]
  const componentName = (accessor && accessor !== rawName) ? accessor : rawName
  const allProps = [],
    reactiveProps = [],
    twoWayProps = []          // bind:prop — child→parent, wired via bindProp
  const spreadProps = []    // {...expr} — merged via Object.assign
  let bindThisSetter = null

  const at = node.start != null ? ` — ${ctx.posOf(node.start)}` : ''
  for (const a of componentAttributes(node)) {
    switch (a.kind) {
      case 'refused':
        ctx.analysis.errors.push(a.message + at)
        break
      case 'spread': {
        const exp = ctx.accessors ? templateValue(ctx, a.expr) : a.expr
        ctx.detectDependency(a.expr)
        spreadProps.push(exp)
        break
      }
      case 'bind-this':
        bindThisSetter = bindSetter(ctx, a, at)
        break
      case 'bind': {
        const setter = bindSetter(ctx, a, at)
        if (!setter) break
        const readExpr = ctx.accessors ? rewriteExpr(a.target, ctx.accessors) : a.target
        ctx.detectDependency(a.target)
        // Parent → child goes through the ordinary prop path…
        allProps.push({ name: a.name, value: readExpr, isStatic: false, after: spreadProps.length })
        reactiveProps.push({ name: a.name, value: readExpr })
        // …and child → parent through bindProp.
        twoWayProps.push({ name: a.name, setter })
        break
      }
      case 'prop': {
        const ip = ctx.inspectProp(a.attr)
        if (a.modifiers) {
          ip.value = applyEventModifiers(ctx, a.modifiers, a.event, ip.value, { component: true }).handler
          ip.static = false
        }
        allProps.push({ name: a.name, value: ip.value, isStatic: ip.static, after: spreadProps.length })
        // Non-static props need a $push effect to stay live when deps change.
        if (!ip.static) reactiveProps.push({ name: a.name, value: ip.value })
        break
      }
    }
  }

  // ── Snippet children → same-name props ────────────────────────────────────
  //
  // Everything inside a component tag is a snippet by now — `slot=` content and
  // unslotted content were rewritten to one by `lowerSlots` — and each is passed
  // as the prop of its name (VISION §9.5). A snippet child that fell through to
  // a slot instead was hoisted inside the SLOT's scope and never called, so
  // `<Table>{#snippet row(r)}…{/snippet}</Table>` drew a head and no body.
  //
  // The definition is emitted in the calling scope (it closes over the parent's
  // reactive variables) under a unique name, so two components in one block can
  // each take a snippet called `row`. It is marked as content, which is how the
  // child tells content it does not render from a function prop it ignores.
  //
  // A prop written on the tag under the same name is the caller's override and
  // the content its fallback: a resource file passes its caller's `{actions}`
  // to `<Form>` beside its own `<Button slot="actions">`, and the caller's
  // replaces the row (`contentFallback`).
  const snippetDefs = []
  for (const s of (node.body ?? []).filter((c) => c.type === 'snippet')) {
    const varName = `$$snip${ctx.uniqIndex++}_${s.name}`
    snippetDefs.push(ctx.makeSnippet({ ...s, varName, content: true }))
    const written = allProps.find((p) => p.name === s.name)
    if (written) {
      written.value = contentFallback(written.value, varName)
      const live = reactiveProps.find((p) => p.name === s.name)
      if (live) live.value = written.value
      continue
    }
    // Static: a snippet definition is a stable function for the life of the
    // block, so it needs no push effect. What it renders stays reactive because
    // the block it builds reads the parent's signals.
    allProps.push({ name: s.name, value: varName, isStatic: true })
  }

  // Build props object expression (static init)
  //
  // A prop name is an attribute name, and plenty of those are not identifiers:
  // `aria-label`, `data-id`, `aria-describedby`. Emitting them bare produced
  // `{aria-label: '…'}` — a syntax error in generated code, with nothing said
  // at compile time.
  const key = (name) => (/^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name))
  const buildPropsObj = (props, spreads) =>
    componentPropsObject(props.map((p) => ({ text: `${key(p.name)}: ${p.value}`, after: p.after })), spreads)

  const hasReactive = reactiveProps.length > 0
  const hasSpreads  = spreadProps.length > 0
  const hasBindThis = !!bindThisSetter

  // ── client:* — island directive ───────────────────────────────────────────
  // RULE 26 stands by default: the directive is stripped and never reaches the
  // child as a prop. `{ islands: true }` opts a meta-framework into routing the
  // call through $$runtime.island(), which is what lets a *server* render wrap
  // the output in markers a client loader can find. Client output is unchanged
  // either way — island() calls the component directly there — so the flag
  // costs one indirection and no DOM.
  const clientAttr = node.attributes.find((a) => a.name?.startsWith('client:'))
  let island = null
  if (clientAttr && ctx.config?.islands) {
    island = {
      component: option.self ? (ctx.config?.name ?? 'self') : node.name,
      directive: clientAttr.name.slice('client:'.length),
    }
    if (island.directive === 'media' && clientAttr.value) {
      island.media = String(clientAttr.value).replace(/^["']|["']$/g, '')
    }
  }
  // Under the flag a `client:*` child is one subtree of the page's tree whose
  // bindings attach on its trigger (`FJS-D2174`); the server marks it like any
  // child, so only the client call differs.
  if (clientAttr && !island && ctx.config?.hydratable && !TARGETS[ctx.config.target]) {
    const directive = clientAttr.name.slice('client:'.length)
    const meta = { component: node.name, directive }
    if (directive === 'media' && clientAttr.value) meta.media = String(clientAttr.value).replace(/^["']|["']$/g, '')
    const lazy = !option.self && ctx.lazyIslands?.get(node.name)
    const load = lazy
      ? `() => import(${JSON.stringify(lazy.specifier)}).then((m) => m[${JSON.stringify(lazy.member)}])`
      : `() => ${componentName}`
    island = { hyd: true, meta, load }
  }

  const placedAt = ctx.locOf(node.start)

  // makeBind(anchorName) — called by insertComponent with the template anchor var
  const makeBind = (anchorName) => xNode(
    'component',
    { anchorName, componentName, allProps, reactiveProps, spreadProps, twoWayProps,
      snippetDefs, bindThisSetter, hasReactive, hasSpreads,
      hasBindThis, island, placedAt },
    (w, n) => {
      // Snippet props are defined first: the call that receives them is on the
      // next line, in the same scope.
      for (const def of n.snippetDefs) w.add(def)

      if (n.placedAt) w.writeLine(`${n.anchorName}.${PLACED_PROP} = ${JSON.stringify(n.placedAt)};`)

      // Each prop on its own memo: the push re-runs when any prop moves, and
      // inline there `{fmt('k')}` re-ran on a sibling's trigger, and a callback
      // prop arrived as a new function and rewrote the child's prop each time.
      const props = n.hasReactive || n.hasSpreads ? n.allProps.map((p) => {
        if (CHEAP_PROP.test(p.value)) return p
        const memo = `$$prop${ctx._propMemos = (ctx._propMemos ?? 0) + 1}`
        if (p.isStatic) {
          w.writeLine(`const ${memo} = ${p.value};`)
          return { ...p, value: memo }
        }
        w.writeLine(`const ${memo} = $$runtime.trackDerived(() => (${p.value}));`)
        return { ...p, value: `$$runtime.get(${memo})` }
      }) : n.allProps
      const propsObj = buildPropsObj(props, n.hasSpreads ? n.spreadProps : [])

      // Call: ComponentFn(anchor, props)
      // As an island: $$runtime.island(anchor, ComponentFn, props, meta)
      const open  = n.island?.hyd ? `$$runtime.hydIsland(${n.anchorName}, ${n.island.load}, `
        : n.island ? `$$runtime.island(${n.anchorName}, ${n.componentName}, ` : `${n.componentName}(${n.anchorName}, `
      const close = n.island?.hyd ? `, ${JSON.stringify(n.island.meta)});`
        : n.island ? `, ${JSON.stringify(n.island)});` : ');'
      w.writeLine(`${open}${propsObj}${close}`)

      // Register anchor so pushProps, bindProp and bind:this can find the
      // child's registry. bind:this needs it too — the exported interface is
      // built from the same registration.
      if (n.hasReactive || n.hasSpreads || n.twoWayProps.length || n.hasBindThis) {
        w.writeLine(`$$runtime.registerComponentAnchor(${n.anchorName});`)
      }

      // bind:prop — subscribe to the child's prop signal and write back out.
      // A deferred client:* child has no registry until its trigger fires, so
      // its binds and pushes go through calls that wait on the anchor.
      const bind = n.island?.hyd ? 'islandBind' : 'bindProp'
      const push = n.island?.hyd ? 'islandPush' : 'pushProps'
      for (const b of n.twoWayProps) {
        w.writeLine(`$$runtime.${bind}(${n.anchorName}, '${b.name}', (v) => ${b.setter}(v));`)
      }

      // bind:this — the child's exported interface (props + `export function`
      // methods), never the anchor node. It used to hand over the anchor, which
      // is a comment: `ref.focus()` on a component was a TypeError and
      // `ref.count` was undefined, both silently (`FJS-087`).
      if (n.hasBindThis) {
        w.writeLine(n.island?.hyd
          ? `$$runtime.islandThis(${n.anchorName}, ${n.bindThisSetter});`
          : `${n.bindThisSetter}($$runtime.componentApi(${n.anchorName}));`)
      }

      // Reactive prop sync: push new values whenever deps change.
      //
      // The WHOLE props object, not just the reactive half. A prop the child
      // declared has a signal of its own and a static value written twice is a
      // no-op; an attribute the child did NOT declare has no signal, arrives as
      // `$attributes`, and is rebuilt wholesale on the other side — so a push
      // carrying only the reactive keys loses every static one, and a key can
      // never LEAVE a spread.
      if (n.hasReactive || n.hasSpreads) {
        const pushObj = buildPropsObj(props, n.hasSpreads ? n.spreadProps : [])
        w.writeLine(`$$runtime.createEffect(() => { $$runtime.${push}(${n.anchorName}, ${pushObj}); });`)
      }
    }
  )

  return { makeBind, reference: null }
}

/** The object a component is called with. A prop's `after` is how many
 *  spreads were written before it, so the later of the two wins, as on an
 *  element; one without it comes last. */
export function componentPropsObject(props, spreads) {
  const literal = (list) => `{${list.map((p) => p.text).join(', ')}}`
  if (!spreads.length) return literal(props)
  const parts = ['{}']
  for (let i = 0; i <= spreads.length; i++) {
    const own = props.filter((p) => (p.after ?? spreads.length) === i)
    if (own.length) parts.push(literal(own))
    if (i < spreads.length) parts.push(`$$runtime.componentSpread(${spreads[i]})`)
  }
  return `Object.assign(${parts.join(', ')})`
}

// A prop value re-read for nothing but a signal or a name: no memo earns its keep.
export const CHEAP_PROP = /^\s*(?:[\w$]+|\$\$runtime\.get\([\w$]+\)|'[^'\\]*'|-?\d[\d.]*)\s*$/

/** The names written after the spread `from`: a later attribute's and a later
 *  spread's keys win over it, on every update as on the first. `class` adds
 *  rather than replaces, so it is nobody's. */
function writtenAfter(ctx, attributes, from) {
  const names = []
  for (const p of attributes.slice(attributes.indexOf(from) + 1)) {
    const { name } = p
    if (name.startsWith('{...')) {
      const src = name.slice(4, -1)
      const exp = ctx.accessors ? templateValue(ctx, src, {}) : src
      names.push(`...Object.keys((${exp}) ?? {}).filter((k) => k !== 'class')`)
      continue
    }
    // A directive, an event or a static attribute, which the template holds
    if (/[:{@]/.test(name) || name === 'class' || eventAttribute(name)) continue
    if (p.type === 'exp' || p.value?.includes?.('{')) names.push(`'${name}'`)
  }
  return names.join(', ')
}

export function bindProp(prop, node, element) {
  const ctx = this
  const name = prop.name

  // {@attach expr} — element-level lifecycle function
  // The expression is evaluated in a reactive effect — reruns when deps change.
  // The attachment function receives the DOM node and may return a cleanup fn.
  if (prop.type === 'attach' || name === '@attach') {
    const rawExp = prop.value
    // Setters, as for a component prop: an attachment's options very often
    // carry a callback that writes state, and without them the target was
    // rewritten as a READ that does not parse (FJS-1958). No watched calls: a
    // re-run is a teardown and a setup, and a dndzone set up again cancels the
    // drag in flight (FJS-2616).
    const exp = ctx.accessors ? templateWrite(ctx, rawExp, null, ctx.accessors) : rawExp
    this.detectDependency(rawExp)
    return {
      bind: xNode('attach', { el: element.bindName(), exp }, (w, n) => {
        w.writeLine(`$$runtime.attach(${n.el}, () => (${n.exp}));`)
      })
    }
  }

  // bind:group={arr} — checkbox/radio group binding.
  // For checkboxes: arr is an array signal; the element's value is added/removed on change.
  // For radios: arr is a scalar signal; set to the element's value on change.
  // The element's `value` static attribute is read at compile time for the check expression.
  if (name === 'bind:group') {
    const varName = prop.value ? unwrapExp(prop.value) : null
    if (!varName) {
      ctx.analysis.errors.push('bind:group requires a variable: bind:group={myArr}')
      return null
    }
    const setter = templateBinds(ctx, varName) ? null : ctx.setters?.[varName]
    const getter = ctx.accessors?.[varName]
    if (!setter || !getter) {
      ctx.analysis.errors.push(`bind:group={${varName}} — '${varName}' must be a top-level let variable`)
      return null
    }
    // Read the value from the sibling attribute. A quoted value with holes
    // (`value="item-{id}"`) is a template, as it is on the attribute itself.
    const valAttr = node.attributes.find((a) => a.name === 'value')
    const groupValue = () => {
      if (!valAttr) return `${element.bindName()}.value`
      if (valAttr.type === 'exp') return unwrapExp(valAttr.raw)
      const text = valAttr.value ?? ''
      return text.includes('{') ? parseText(text).result : JSON.stringify(htmlEntitiesToText(text))
    }
    const valExp = groupValue()
    const rewrittenVal = ctx.accessors ? rewriteExpr(valExp, ctx.accessors) : valExp
    return {
      bind: xNode('bindGroup', { el: element.bindName(), getter, setter, valExp: rewrittenVal }, (w, n) => {
        w.writeLine(`$$runtime.bindGroup(${n.el}, () => ${n.getter}, ${n.setter}, () => (${n.valExp}));`)
      })
    }
  }

  // bind:this={varName} — capture the raw DOM element reference into a reactive var
  if (name === 'bind:this') {
    const setter = bindSetter(ctx, { kind: 'bind-this', target: prop.value ? unwrapExp(prop.value) : null }, '')
    if (!setter) return null
    return {
      bind: xNode('bindThis', { el: element.bindName(), getter: ctx.accessors[unwrapExp(prop.value)], setter }, (w, n) => {
        w.writeLine(`$$runtime.bindThis(${n.el}, () => ${n.getter}, ${n.setter});`)
      })
    }
  }

  // bind:attr  or  :attr  — two-way binding on a DOM element
  if (name.startsWith('bind:') || name[0] === ':') {
    const { directive, modifiers } = parseModifiers(name)
    const attr = directive.startsWith('bind:') ? directive.slice(5) : directive.slice(1)
    const varName = prop.value ? unwrapExp(prop.value) : attr
    const target = elementBindTarget(ctx, attr, varName)
    if (!target) return null
    const { getter, setter } = target

    // bind:value|mask({"pattern"}) or bind:value|mask({reactiveExpr})
    const maskMod = attr === 'value' && modifiers.find(m => m.name === 'mask')
    if (maskMod) {
      if (!maskMod.arg) {
        ctx.analysis.errors.push(
          `bind:value|mask requires a pattern argument — e.g. bind:value|mask({"99/99/9999"})={value}`
        )
        return null
      }
      // {expr} wrapping — strip braces to get inner expression
      const isWrapped = maskMod.arg.startsWith('{') && maskMod.arg.endsWith('}')
      const innerExpr = isWrapped ? maskMod.arg.slice(1, -1).trim() : maskMod.arg
      const maskExpr  = isWrapped ? rewriteExpr(innerExpr, ctx.accessors) : maskMod.arg

      // An expression that reads a signal is read again when it changes.
      const innerIsReactive = isWrapped && maskExpr !== innerExpr

      if (innerIsReactive) {
        return {
          bind: xNode('bindMask-reactive', { el: element.bindName(), getter, setter, maskExpr }, (w, n) => {
            w.writeLine(`$$runtime.createEffect(() => { $$runtime.bindMask(${n.el}, ${n.getter}, ${n.setter}, ${n.maskExpr}); });`)
          })
        }
      }
      return {
        bind: xNode('bindMask', { el: element.bindName(), getter, setter, maskExpr }, (w, n) => {
          w.writeLine(`$$runtime.bindMask(${n.el}, ${n.getter}, ${n.setter}, ${n.maskExpr});`)
        })
      }
    }

    // On an ELEMENT, `bind:` means the DOM WRITES BACK, and the DOM writes back
    // for form values and nothing else (`FJS-D136`). Everything else reaching
    // this path lands in the generic branch of `bindInput`, which is
    // `el[name] = v` with a read-back of `el[name]` — and for any attribute
    // whose DOM property is spelled differently that writes a JS expando the
    // DOM never reads, in both directions. `class` was the measured case
    // (`FJS-478`); `for`, `readonly`, `maxlength`, `minlength`, `tabindex`,
    // `colspan`, `rowspan` and `contenteditable` are the same shape. A
    // one-way `attr={expr}` is what those want, and it already works.
    //
    // COMPONENTS do not come through here — `bind:x` on a component is an
    // ordinary two-way prop, wired with `bindProp`.
    if (!DOM_TWO_WAY.has(attr)) {
      throw new Error(attr === 'class'
        ? `'bind:class' on an element does not work and never has — 'class' is not a DOM property, ` +
          `so the value is written to an expando the DOM never reads. Use '{class}', which merges ` +
          `the parent's class into the element's own. There is no way to observe a child's class set.`
        : `'bind:${attr}' is not a two-way binding — an element writes back only for a form value ` +
          `(${[...DOM_TWO_WAY].join(', ')}), and nothing changes '${attr}' but you. ` +
          `Write '${attr}={expr}' instead. On a COMPONENT, 'bind:${attr}' is a two-way prop and is unaffected.`
      )
    }

    return {
      bind: xNode('bindInput', { el: element.bindName(), getter, setter, attr }, (w, n) => {
        w.writeLine(`$$runtime.bindInput(${n.el}, '${n.attr}', ${n.getter}, ${n.setter});`)
      })
    }
  }

  // onevent|mod1|mod2(arg)  (modifiers optional)
  const on = eventAttribute(name)
  if (on) {
    const { event, modifiers } = on
    const rawHand = prop.value ? unwrapExp(prop.value) : '() => {}'
    // Scan raw handler for $$emit / $$props / $$attributes / $context / $.transition usage.
    ctx.detectDependency(rawHand)
    let handler = ctx.accessors ? rewriteExpr(rawHand, ctx.accessors, ctx.setters, ctx.proxyFireFns) : rawHand

    const mods = applyEventModifiers(ctx, modifiers, event, liveEventHandler(rawHand, handler))
    handler = mods.handler
    const { optsStr, hasListenerOpts } = mods

    // Delegate bubbling events with no special options to a single root listener.
    const canDelegate = !hasListenerOpts && !mods.hasWrappers && delegates(event)

    if (canDelegate) {
      ctx.delegatedEvents.add(event)
      // A delegated handler is a PROPERTY on the element, so a second
      // `onclick` on one element overwrote the first and it fired never —
      // silently, and only on this path: the non-delegated branch below calls
      // `addEvent`, which appends, so the same markup behaved differently
      // depending on whether the event had a modifier on it. The merge is only
      // emitted for the second and later handler, so the ordinary single-handler
      // output is unchanged.
      const seen = (element._delegatedOn ??= new Set())
      const duplicate = seen.has(event)
      seen.add(event)
      return {
        bind: xNode('bindEventDelegated', { el: element.bindName(), event, handler, duplicate }, (w, n) => {
          w.writeLine(n.duplicate
            ? `${n.el}.__${n.event} = $$runtime.mergeEvents(${n.el}.__${n.event}, ${n.handler});`
            : `${n.el}.__${n.event} = ${n.handler};`)
        })
      }
    }

    return {
      bind: xNode('bindEvent', { el: element.bindName(), event, handler, optsStr }, (w, n) => {
        w.writeLine(`$$runtime.addEvent(${n.el}, '${n.event}', ${n.handler}${n.optsStr});`)
      })
    }
  }

  // class:name={expr}
  if (name.startsWith('class:')) {
    const className = name.slice(6)
    const rawExp = classSource(prop, className)
    const verdict = {}
    const exp = ctx.accessors ? templateRead(ctx, rawExp, verdict) : rawExp
    this.detectDependency(rawExp)
    return {
      bind: xNode('bindClass', { el: element.bindName(), className, exp, live: ruledLive(verdict) }, (w, n) => {
        if (n.live === false) w.writeLine(`$$runtime.set_class(${n.el}, '${n.className}', ${n.exp});`)
        else w.writeLine(`$$runtime.bindClass(${n.el}, () => !!(${n.exp}), '${n.className}');`)
      })
    }
  }

  // style:prop={expr}
  if (name.startsWith('style:')) {
    const styleProp = name.slice(6)
    const src = styleSource(prop, styleProp)
    let exp
    const verdict = {}
    if (src.template) {
      const pe = parseText(src.raw)
      exp = ctx.accessors ? rewriteTextResult(pe, ctx.accessors, { rewritePart: templatePart(ctx, verdict) }) : pe.result
      this.detectDependency(pe)
    } else {
      exp = ctx.accessors ? templateRead(ctx, src.raw, verdict) : src.raw
      this.detectDependency(src.raw)
    }

    // `last`: a `style:` wins over a `style=` or a spread wherever it is written.
    return {
      last: true,
      bind: xNode('bindStyle', { el: element.bindName(), styleProp, exp, live: ruledLive(verdict) }, (w, n) => {
        if (n.live === false) w.writeLine(`$$runtime.set_style(${n.el}, '${n.styleProp}', ${n.exp});`)
        else w.writeLine(`$$runtime.bindStyle(${n.el}, '${n.styleProp}', () => (${n.exp}));`)
      })
    }
  }

  // Dynamic attribute — expression or template-literal value
  if (prop.value && (prop.value.includes('{') || prop.type === 'exp')) {
    let exp
    const verdict = {}
    if (prop.type === 'exp') {
      const rawExp = unwrapExp(prop.raw)
      exp = ctx.accessors ? templateValue(ctx, rawExp, verdict) : rawExp
      this.detectDependency(rawExp)
    } else {
      const pe = parseText(prop.value)
      this.detectDependency(pe)
      exp = ctx.accessors ? rewriteTextResult(pe, ctx.accessors, { rewritePart: templatePart(ctx, verdict) }) : pe.result
    }
    const live = ruledLive(verdict)
    // `class` merges into the element's existing classes; every other attribute
    // replaces. Routing it through bindAttribute overwrote the whole `class`,
    // so `<button class="btn primary" {class}>` rendered with no classes at all
    // unless a class prop happened to be passed — and with only the consumer's
    // when one was. Kept out of the bindAttribute grouping pass on purpose:
    // that pass rewrites those calls into set_attribute.
    //
    // This covers EVERY dynamic class, not just the {class} passthrough. A
    // scoped component puts its scope class in the template — that is what
    // RULE 55's `.card.mHASH` selectors match — and `set_attribute(el,'class',…)`
    // replaced it, so an element whose class contained an interpolation
    // (`<div class="card {theme}">`, which is what any variant API looks like)
    // silently lost every one of its own component's styles. The static classes
    // are folded into the expression, so the only thing the template contributes
    // here is the scope class; merging is exactly right.
    if (name === 'class') {
      // The static classes beside it, so a parent passing one of them and then
      // dropping it does not take the element's own.
      const own = node.attributes
        .filter((a) => a.name === 'class' && a.type !== 'exp' && a.value && !a.value.includes('{'))
        .map((a) => a.value).join(' ')
      return {
        bind: xNode('bindClassPassthrough', { el: element.bindName(), exp, live, own }, (w, n) => {
          if (n.live === false) w.writeLine(`$$runtime.set_classes(${n.el}, ${n.exp});`)
          else w.writeLine(`$$runtime.bindClassPassthrough(${n.el}, () => (${n.exp})${n.own ? `, ${JSON.stringify(n.own)}` : ''});`)
        })
      }
    }

    return {
      bind: xNode('bindAttribute', { el: element.bindName(), name, exp, live, srcStart: prop.start }, (w, n) => {
        // As the text binding does: a constant over several lines would stay a
        // bindAttribute, which the flagged client counts as a read nobody keyed.
        if (n.live === false && n.exp.includes('\n')) w.writeLine(`$$runtime.set_attribute(${n.el}, '${n.name}', ${mark(n.srcStart)}${n.exp});`)
        else w.writeLine(`${verdictTag(n.live)}$$runtime.bindAttribute(${n.el}, '${n.name}', () => (${mark(n.srcStart)}${n.exp}));`)
      })
    }
  }

  // A literal `style` reaches the element through CSSOM, never the template
  // string. Under a CSP with no 'unsafe-inline', Firefox refuses a style the
  // template's innerHTML parsed and blanks it, while Chromium applies the clone,
  // so the page broke in one browser only (FJS-D1464). `first`: a `style:` or a
  // spread on the same element must land after it, not be wiped by it.
  if (prop.name === 'style' && prop.value) {
    return {
      first: true,
      bind: xNode('staticStyle', { el: element.bindName(), value: htmlEntitiesToText(prop.value) }, (w, n) => {
        w.writeLine(`$$runtime.set_attribute(${n.el}, 'style', ${JSON.stringify(n.value)});`)
      })
    }
  }

  // Static attribute — goes straight into template HTML.
  element.attributes.push({ name: prop.name, value: prop.value })
  return null
}

export function inspectProp(prop) {
  const ctx = this
  let { name, value, type } = prop
  // A valueless attribute on a component is the BOOLEAN form — `<Table striped>`
  // means striped={true}, exactly as `<input disabled>` means disabled. The
  // shorthand that passes a variable of the same name is the braced `{striped}`,
  // which the parser has already turned into a type:'exp' prop by the time it
  // gets here.
  //
  // This used to emit the attribute NAME as an expression, so `<Table striped>`
  // compiled to `striped: striped` — a reference to a variable the caller never
  // declared. Two failures, both silent at compile time: a ReferenceError on
  // mount, or — when a local of that name happens to exist — the prop quietly
  // taking that local's value instead of true.
  //
  // The test is `undefined`, not falsy. parseAttributes already distinguishes
  // the two forms — a valueless attribute is `{ value: undefined, type:
  // 'attribute' }` while `prop=""` is `{ value: '', type: 'text' }` — and a
  // falsy test threw that distinction away, so an EXPLICIT empty string became
  // boolean true. `<Select placeholder="">`, which is how every kit component
  // documents "suppress this", rendered a placeholder whose text was the word
  // `true`. Silent: the compiler was happy and the component was passed a
  // perfectly valid prop of the wrong type.
  if (value === undefined) return { name, value: 'true', static: true, mod: {} }
  if (type === 'exp') {
    const rawExp = unwrapExp(prop.raw)
    this.detectDependency(rawExp)
    // `ctx.setters` is what turns an assignment inside the expression into a
    // signal WRITE. A component prop is very often a handler —
    // `onclick={() => open = false}` — and without it the assignment target was
    // rewritten as a READ: `() => $$runtime.get($$sig_open) = false`, which does
    // not parse. Nothing reported it: the compiler was happy, the module
    // loaded, and the click threw `Invalid left-hand side in assignment`, so a
    // dialog's Cancel button did nothing. `onclick` on an ELEMENT has always
    // passed setters here — this is the same call, on the component path.
    const verdict = {}
    const exp = ctx.accessors ? templateWrite(ctx, rawExp, verdict) : rawExp
    return { name, value: exp, static: ruledLive(verdict) === false, mod: {} }
  }
  if (prop.value.includes('{')) {
    const pe = this.parseText(prop.value)
    this.detectDependency(pe)
    const verdict = {}
    const result = ctx.accessors ? rewriteTextResult(pe, ctx.accessors, { rewritePart: templatePart(ctx, verdict) }) : pe.result
    return { name, value: result, static: ruledLive(verdict) === false, mod: {} }
  }
  return { name, value: `\`${Q(htmlEntitiesToText(value))}\``, static: true, mod: {} }
}

// ─── 8. EMITTER ───────────────────────────────────────────────────────────────
//
// Converts analyzeScript() results into xNode IR.
//
// The central contract with @frontierjs/mesa-runtime:
//
//   export let qty = 1    →  createSignal + makeExternalProperty
//   let count = 0         →  createSignal   ctx.accessors.count = '$$sig_count()'
//   const double = c * 2  →  createMemo     ctx.accessors.double = 'double()'
//   const MAX = 100       →  plain const    ctx.accessors.MAX unchanged
//   var snap = count      →  untrack read   no entry in accessors
//   const x = await fn(d) →  asyncDerived + makeAsyncState
//   $: dep, handler       →  createEffect with untrack wrapper
//   $: obj.path           →  watchProxy + watchPath + createEffect subscription
//   $_name: dep, handler  →  same as above, debugName stored for tooling
//
// NOT allowed (compiler errors):
//   $: { block }          →  use $: dep, () => { block }
//   $: expression         →  use $: dep, () => expression
//   $watch: / $effect:    →  removed; use $: or $_name:
//   $anyname:             →  reserved; only $: and $_name: are valid
//
// ctx.accessors is built here and then consumed by:
//   - rewriteTextResult (template text nodes)
//   - rewriteExpr (attribute/class/style/event expressions, #if conditions, #each arrays)
//   - inspectProp (component prop values)
//   - rewriteAssignments (script function bodies re-emitted at the end)

// Walk the parsed DOM body to check if $class is referenced in any attribute
// (either via auto-expanded bind:class/class shorthand, or explicit class={$class})
function _domUsesClass(body) {
  if (!body) return false
  for (const node of body) {
    if (node.type === 'node') {
      const attrs = node.attributes || []
      for (const attr of attrs) {
        if (attr.$classAuto) return true
        if (attr.value === '{$class}' || attr.value === '$class') return true
      }
      if (_domUsesClass(node.body)) return true
    } else if (node.type === 'if' || node.type === 'each' || node.type === 'key') {
      const parts = node.parts || [node]
      for (const p of parts) if (_domUsesClass(p.body)) return true
      if (_domUsesClass(node.elsePart)) return true
      if (_domUsesClass(node.elseBlock)) return true
    } else if (node.type === 'snippet') {
      if (_domUsesClass(node.body)) return true
    }
  }
  return false
}


// ─── External reactivity diagnostic ──────────────────────────────────────────
// A template read of an imported signal is only reactive if the name appears in
// the `externalSignals` map the consuming build passes. That map is
// hand-maintained and lives in a different package from the signals it
// describes, and a miss fails silently: the expression reads nothing reactive,
// so it is hoisted out of the render block and the signal object — always
// truthy — is rendered once and never updated.
//
// See docs/EXTERNAL_REACTIVITY.md for the full failure matrix.
//
// This pass reports the high-confidence cases only: an identifier imported from
// a module that HAS an externalSignals entry, but which the entry doesn't cover.
// If the module isn't described at all we say nothing, because we genuinely
// can't tell a signal from a constant.

/**
 * What a `{@…}` tag reads, as expression sources: a `{@const}`'s value, an
 * `{@html}`'s expression and each argument a `{@render}` passes. An import
 * read in one of these and nowhere else in the file is otherwise given no
 * proxy, and no path read in one is hinted (`FJS-4792`).
 */
function _tagExpressions(tag) {
  if (tag.startsWith('@const '))  return [parseConstTag(tag).value].filter(Boolean)
  if (tag.startsWith('@html '))   return [tag.slice('@html '.length).trim()].filter(Boolean)
  if (tag.startsWith('@render ')) return parseRenderTag(tag).args.map((a) => a.replace(/^\s*\.\.\./, '').trim()).filter(Boolean)
  return []
}

/**
 * Pull expression source strings out of the template AST. `headers: false`
 * leaves out block headers (`#if`, `#each`, `#key`, `#await`): each is read
 * inside the block's own effect and is never hoisted.
 */
function _collectTemplateExpressions(body, out = [], headers = true) {
  if (!body || typeof body !== 'object') return out
  const nodes = Array.isArray(body) ? body : [body]
  for (const node of nodes) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) continue

    if (node.type === 'text' && typeof node.value === 'string') {
      for (const hole of mustaches(node.value)) {
        const inner = hole.trim()
        if (inner && !/^[#/:@]/.test(inner)) out.push(inner)
      }
    }
    if (node.type === 'systag' && typeof node.value === 'string') out.push(..._tagExpressions(node.value))

    for (const attr of Array.isArray(node.attributes) ? node.attributes : []) {
      if (/^\{\s*\.\.\./.test(attr?.name)) { out.push(...attributeNameReads(attr)); continue }
      if (!attr || typeof attr.value !== 'string') continue
      const interpolated = (attr.type === 'text' || attr.type === 'word') && attr.value.includes('{')
      if (attr.type !== 'exp' && !interpolated) continue

      // Skip attributes whose value is expected to BE a function rather than a
      // value to render: event handlers and directives. `onclick={toggleTheme}`
      // reads an imported function as a value, which is correct and common —
      // warning on it would make the diagnostic noisy enough to turn off.
      const an = attr.name ?? ''
      if (/^on[A-Za-z]/.test(an) || /^(use|attach|transition|in|out|animate|bind):/.test(an)) continue

      // `title="is {s.n}"` reads each `{…}` it interpolates. One that does not
      // parse is reported where the attribute is emitted, with its place.
      if (interpolated) {
        try { for (const p of parseText(attr.value).parts) if (p.type === 'exp') out.push(p.value) } catch {}
        continue
      }

      const inner = attr.value.replace(/^\{|\}$/g, '').trim()
      if (inner) out.push(inner)
    }

    // Block headers: "#if expr", "#each expr as x", "#key expr", ":else if expr".
    // `parts` is not always an array — some node types carry an object here, so
    // this must be guarded rather than spread.
    for (const part of Array.isArray(node.parts) ? node.parts : []) {
      if (!part || typeof part !== 'object') continue
      if (typeof part.value === 'string') {
        const m = part.value.match(/^[#:/](?:if|else if|key|await)\s+([\s\S]+)$/)
        if (m && headers) out.push(m[1].trim())
      }
      _collectTemplateExpressions(part.body, out, headers)
    }
    // {#await} keeps its branches by name rather than in a list.
    if (node.type === 'await')
      for (const k of ['main', 'then', 'catch']) _collectTemplateExpressions(node.parts?.[k], out, headers)
    if (headers && typeof node.value === 'string' && (node.type === 'each' || node.type === 'key' || node.type === 'await')) {
      const m = node.value.match(/^[#:/](?:each|key|await)\s+([\s\S]+?)(?:\s+as\s+[\s\S]+)?$/)
      if (m) out.push(m[1].trim())
    }

    _collectTemplateExpressions(node.body,      out, headers)
    _collectTemplateExpressions(node.mainBlock, out, headers)
    _collectTemplateExpressions(node.elsePart,  out, headers)
    _collectTemplateExpressions(node.elseBlock, out, headers)
  }
  return out
}

/**
 * Free identifiers read as VALUES in an expression.
 * Skips callee position (`fn(x)` — being called, not read), member property
 * names, and object keys.
 *
 * Returns Map<rootName, { member, paths }> where `member` is the first property
 * accessed (or null for a bare read) and `paths` is the set of full dotted
 * paths read off that root — `page.params.id` yields 'page.params.id'.
 * Computed access (`a[b]`) stops the path, since the key isn't static.
 */
function _valueReads(exprSrc) {
  let ast
  try { ast = acorn.parseExpressionAt(exprSrc, 0, { ecmaVersion: 'latest' }) }
  catch { return new Map() }

  const reads = new Map()

  // Walk up from an identifier through non-computed member access to build the
  // full static path: `page.params.id` → 'page.params.id'.
  const pathFrom = (idNode, chain) => {
    let path = idNode.name
    let depth = -1
    for (let i = chain.length - 1; i >= 0; i--) {
      const { parent, key } = chain[i]
      if (!parent || parent.type !== 'MemberExpression' || key !== 'object') break
      if (parent.computed || parent.property?.type !== 'Identifier') break
      path += '.' + parent.property.name
      depth = i
    }

    // If the member expression we ended on is itself being called, its last
    // name is the method and the read is what it is called on:
    // `page.pathname.startsWith('/x')` reads `page.pathname`. A method on the
    // root itself, `cfg.fmt('x')`, reads no path.
    if (depth >= 0) {
      const outer = chain[depth - 1]
      if (outer?.parent?.type === 'CallExpression' && outer.key === 'callee') {
        const on = path.slice(0, path.lastIndexOf('.'))
        return on === idNode.name ? null : on
      }
    }
    return path
  }

  const walk = (n, parent, key, chain) => {
    if (!n || typeof n !== 'object') return
    if (Array.isArray(n)) { n.forEach(c => walk(c, parent, key, chain)); return }
    if (typeof n.type !== 'string') return

    if (n.type === 'Identifier') {
      const isCallee   = parent?.type === 'CallExpression' && key === 'callee'
      const isProperty = parent?.type === 'MemberExpression' && key === 'property' && !parent.computed
      const isKey      = parent?.type === 'Property' && key === 'key' && !parent.computed
      if (!isCallee && !isProperty && !isKey) {
        const member = parent?.type === 'MemberExpression' && key === 'object' && !parent.computed
          ? parent.property?.name ?? null
          : null
        const entry = reads.get(n.name) ?? { member: null, paths: new Set() }
        if (entry.member === null && member) entry.member = member
        const path = pathFrom(n, [...chain, { parent, key }])
        if (path !== null) entry.paths.add(path)
        reads.set(n.name, entry)
      }
      return
    }
    for (const k of Object.keys(n)) {
      if (k === 'start' || k === 'end' || k === 'loc' || k === 'raw') continue
      walk(n[k], n, k, [...chain, { parent, key }])
    }
  }
  walk(ast, null, null, [])
  return reads
}

/**
 * Member reads off the result of a call to a bare name — `media(q).matches` —
 * as `[{ callee, member }]`. A member that is itself called (`fmt(x).trim()`)
 * is a method invocation and is left out, like `_valueReads`'s callee skip.
 */
function _callResultReads(exprSrc) {
  let ast
  try { ast = acorn.parseExpressionAt(exprSrc, 0, { ecmaVersion: 'latest' }) }
  catch { return [] }

  const found = []
  const walk = (n, parent, key) => {
    if (!n || typeof n !== 'object') return
    if (Array.isArray(n)) { n.forEach(c => walk(c, parent, key)); return }
    if (typeof n.type !== 'string') return
    if (n.type === 'MemberExpression' && !n.computed && n.property?.type === 'Identifier' &&
        n.object?.type === 'CallExpression' && n.object.callee?.type === 'Identifier' &&
        !(parent?.type === 'CallExpression' && key === 'callee')) {
      found.push({ callee: n.object.callee.name, member: n.property.name })
    }
    for (const k of Object.keys(n)) {
      if (k === 'start' || k === 'end' || k === 'loc' || k === 'raw') continue
      walk(n[k], n, k)
    }
  }
  walk(ast, null, null)
  return found
}

/**
 * Warn about template reads of imported names that externalSignals doesn't
 * cover, for modules it otherwise describes — and record every read of an
 * imported object that no `$:` here covers, warned or not, on
 * `analysis.armedElsewhere` (`FJS-1340`).
 *
 * The record is for whoever asks why a value does not move: a dev build hands
 * it to devtools with the component. It does not depend on the confidence
 * level, since the question is the same for a component the default level
 * stays quiet about.
 */
// A derived `const` is lazy: its initializer runs when something reads it. One
// whose initializer calls something, read nowhere but a teardown callback, is
// a side effect that never happens — `const off = svc.on('*', f)` read only
// in `onDestroy` registered its listener at teardown, and `const tick =
// setInterval(f)` started its timer there (`FJS-1062`). A value read by an
// ordinary function is left alone: lazy is right for it.
function _checkUnreadDerived(ctx) {
  const { vars } = ctx.analysis
  const body = ctx.script?.ast?.body ?? []
  const callsEagerly = (n) => {
    if (!n || typeof n !== 'object') return false
    if (/^(FunctionExpression|ArrowFunctionExpression|ClassExpression|ClassBody)$/.test(n.type)) return false
    if (/^(CallExpression|NewExpression|TaggedTemplateExpression)$/.test(n.type)) return true
    return Object.keys(n).some((k) => {
      if (k === 'start' || k === 'end' || k === 'type') return false
      const c = n[k]
      return Array.isArray(c) ? c.some(callsEagerly) : c?.type ? callsEagerly(c) : false
    })
  }
  const exported = new Set()
  for (const node of body)
    if (node.type === 'ExportNamedDeclaration' && node.declaration?.type === 'VariableDeclaration')
      for (const d of node.declaration.declarations) if (d.id.type === 'Identifier') exported.add(d.id.name)
  // The markup as text rather than the collected expressions, which miss
  // `style:left="{x}%"` and `{@const}` — a word match over-counts reads, and
  // over-counting only costs a warning not given. A comment is matched in the
  // same pass: one that says "<style>" was taken for the block's opening tag,
  // and everything up to the real `</style>` (a snippet that read the value)
  // was cut as stylesheet.
  // A bare `style:background-color` reads `backgroundColor`, which it does not spell.
  const markup = (ctx.source ?? '').replace(/<!--[\s\S]*?-->|<(script|style)\b[\s\S]*?<\/\1>/g, '')
    .replace(/\sstyle:([\w-]+)(?=[\s/>])/g, (whole, prop) => `${whole} ${toCamelCase(prop)}`)
  const fromSource = (init) => init.replace(/\$\$items_\w+/g, (t) => vars[t]?.takesFrom ?? t)
  const beyondTeardown = (fn, call) => !_callsHook(call, ['onDestroy', 'onCleanup'])

  for (const v of Object.values(vars ?? {})) {
    if (v.kind !== 'const' || !v.isDerived || v.isProp || v.isAsync || v.isContextConsume) continue
    if (!v.initNode || exported.has(v.name) || !callsEagerly(v.initNode)) continue
    // The `$.mounted` gate is emitted as an eager Promise the template awaits by
    // name, so it runs with no reader — and RULE 37a makes `const` its only form.
    if (v.name === ctx.analysis.mountedVar) continue
    // A destructuring pattern's synthetic var is read through the names it
    // binds; the author wrote those and never wrote the temp.
    const synthetic = v.name.startsWith('$$pattern_')
    const names = synthetic
      ? Object.values(vars).filter((b) => b !== v && !b.takesFrom && new RegExp(`${v.name.replace(/\$/g, '\\$')}(?![\\w$])`).test(fromSource(b.initRaw ?? ''))).map((b) => b.name)
      : [v.name]
    const shown = synthetic ? names.join(', ') : v.name
    if (!names.length) continue
    const readIn = (name, test) => {
      const word = new RegExp(`(^|[^\\w$.]|\\.\\.\\.)${name.replace(/\$/g, '\\$')}(?![\\w$])`)
      if (word.test(markup)) return 'markup'
      const readElsewhere = body.some((node) => {
        const decl = node.type === 'ExportNamedDeclaration' ? node.declaration : node
        if (decl?.type === 'VariableDeclaration')
          return decl.declarations.some((d) => d.init !== v.initNode && readsName(d, name, test))
        return readsName(node, name, test)
      })
      return readElsewhere ? 'body' : ''
    }
    if (names.some((n) => readIn(n, beyondTeardown))) continue
    const inTeardown = names.some((n) => body.some((node) => node !== v.initNode && readsName(node, n, () => true) &&
      !(node.type === 'VariableDeclaration' && node.declarations.some((d) => d.init === v.initNode))))
    // A named list, so a gate counts it without reading the wording (`FJS-D2520`).
    const msg =
      `'${shown}' never runs: a 'const' that reads reactive state is computed when it is read, and ` +
      (inTeardown ? `'${shown}' ${names.length > 1 ? 'are' : 'is'} read only in teardown, so its initializer runs there if at all. `
                  : `nothing reads '${shown}'. `) +
      (synthetic ? `For work that starts at mount, write 'var' where it says 'const'` : `For work that starts at mount, write 'var ${v.name} = …'`) +
      (inTeardown ? '.' : `; for a value nobody needs, delete it.`)
    ctx.analysis.warnings.push(msg)
    ;(ctx.analysis.reactivityWarnings ??= []).push(msg)
  }
}

// ─── Writes during a computation (FJS-D1367) ────────────────────────────────

const _FN_NODE = /^(FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/

// The signals `node` reads and writes while it runs. A function inside it runs
// later, outside the computation, so its body is not walked. Each write carries
// the names the conditions above it read: a write under a test of its own
// target settles, an unguarded one does not. `reads` maps a name to its first
// read's offset, since a read after the write sees the block's own value.
function _computeAccess(node, signals) {
  let reads = new Map()
  const writes = []
  const locals = new Set()
  const declare = (p) => {
    if (!p) return
    if (p.type === 'Identifier') locals.add(p.name)
    else if (p.type === 'AssignmentPattern') declare(p.left)
    else if (p.type === 'RestElement') declare(p.argument)
    else if (p.type === 'ObjectPattern') p.properties.forEach((q) => declare(q.value ?? q.argument))
    else if (p.type === 'ArrayPattern') p.elements.forEach(declare)
  }
  const target = (p, guards, end) => {
    if (!p) return
    if (p.type === 'Identifier') { if (signals.has(p.name)) writes.push({ name: p.name, start: p.start, end, guards }) }
    else if (p.type === 'AssignmentPattern') { target(p.left, guards, end); walk(p.right, guards) }
    else if (p.type === 'RestElement') target(p.argument, guards, end)
    else if (p.type === 'ObjectPattern') p.properties.forEach((q) => { if (q.computed) walk(q.key, guards); target(q.value ?? q.argument, guards, end) })
    else if (p.type === 'ArrayPattern') p.elements.forEach((e) => target(e, guards, end))
    else walk(p, guards)
  }
  const read = (name, at) => { if (!(reads.get(name) <= at)) reads.set(name, at) }
  const readsIn = (n, guards) => {
    const outer = reads
    reads = new Map()
    walk(n, guards)
    const got = reads
    reads = outer
    got.forEach((at, name) => read(name, at))
    return new Set([...guards, ...got.keys()])
  }
  const walk = (n, guards) => {
    if (!n || typeof n !== 'object') return
    if (Array.isArray(n)) { n.forEach((x) => walk(x, guards)); return }
    if (_FN_NODE.test(n.type)) return
    switch (n.type) {
      case 'Identifier': if (signals.has(n.name)) read(n.name, n.start); return
      case 'MemberExpression': walk(n.object, guards); if (n.computed) walk(n.property, guards); return
      case 'Property': if (n.computed) walk(n.key, guards); walk(n.value, guards); return
      case 'AssignmentExpression': if (n.operator !== '=') walk(n.left, guards); target(n.left, guards, n.end); walk(n.right, guards); return
      case 'UpdateExpression': walk(n.argument, guards); target(n.argument, guards, n.end); return
      case 'VariableDeclarator': declare(n.id); walk(n.init, guards); return
      case 'CatchClause': declare(n.param); walk(n.body, guards); return
      case 'IfStatement':
      case 'ConditionalExpression': {
        const g = readsIn(n.test, guards)
        walk(n.consequent, g); walk(n.alternate, g); return
      }
      case 'LogicalExpression': walk(n.right, readsIn(n.left, guards)); return
      case 'SwitchStatement': {
        const g = readsIn(n.discriminant, guards)
        for (const c of n.cases) { walk(c.test, g); walk(c.consequent, g) }
        return
      }
      case 'LabeledStatement': walk(n.body, guards); return
      case 'BreakStatement':
      case 'ContinueStatement': return
    }
    for (const k of Object.keys(n)) {
      if (k === 'type' || k === 'start' || k === 'end') continue
      const c = n[k]
      if (c && typeof c === 'object') walk(c, guards)
    }
  }
  return {
    walk: (n) => walk(n, new Set()),
    readsIn: (n) => readsIn(n, new Set()),
    declare,
    result: () => ({
      reads: new Map([...reads].filter(([x]) => !locals.has(x))),
      writes: writes.filter((w) => !locals.has(w.name))
    })
  }
}

// A memo recomputes when something reads it, so a write from its initializer
// lands whenever a reader happens to ask, and stops when nothing does. The
// compiler sees only the initializer's own text; a write from a function the
// initializer calls is the runtime's dev throw (`set`).
function _checkDerivedWrites(ctx) {
  const vars = Object.values(ctx.analysis.vars ?? {})
  const signals = new Set(vars.filter((v) => v.kind === 'let').map((v) => v.name))
  if (!signals.size) return
  const seen = new Set()
  for (const v of vars) {
    if (v.kind !== 'const' || !v.isDerived || v.isProp || !v.initNode) continue
    const access = _computeAccess(v.initNode, signals)
    access.walk(v.initNode)
    for (const w of access.result().writes) {
      if (seen.has(w.start)) continue
      seen.add(w.start)
      const at = ctx.script?.posOf?.(w.start)
      ctx.analysis.errors.push(
        `'${v.name}' is a derived 'const', and its initializer writes '${w.name}'. A derived value ` +
        `recomputes only when something reads it, so the write would land at no time you chose. ` +
        `Make '${w.name}' its own 'const', or write it in a '$:' or an event handler.` +
        (at ? ` — ${at}` : ''))
    }
  }
}

// A `$:` that writes a signal it reads computes that signal from itself, and
// its own write never wakes it again, so the value moves once per outside
// change rather than settling. A write under a test of its own target is the
// settled form (`$: { if (x === undefined) x = seed }`) and is left alone.
function _checkEffectSelfWrites(ctx) {
  const vars = ctx.analysis.vars ?? {}
  const signals = new Set(Object.values(vars).filter((v) => v.kind === 'let').map((v) => v.name))
  if (!signals.size) return
  const isWatch = (e) => e.type === 'SequenceExpression' &&
    _FN_NODE.test(e.expressions[e.expressions.length - 1].type)
  const report = (watched, handler, start) => {
    const access = _computeAccess(handler, signals)
    const deps = watched ? access.readsIn(watched) : null
    if (handler.params) handler.params.forEach(access.declare)
    access.walk(handler.params ? handler.body : handler)
    const { reads, writes } = access.result()
    const readFirst = (w) => deps ? deps.has(w.name) : reads.get(w.name) < w.end
    const named = new Set()
    for (const w of writes) {
      if (!readFirst(w) || w.guards.has(w.name) || named.has(w.name)) continue
      named.add(w.name)
      const at = ctx.script?.posOf?.(w.start ?? start)
      const msg =
        `This '$:' writes '${w.name}', which it also ${watched ? 'watches' : 'reads'}. Its own write ` +
        `does not wake it, so '${w.name}' moves once per outside change instead of settling. ` +
        `Test '${w.name}' before writing it ('if (${w.name} === undefined) ${w.name} = …'), ` +
        `compute the value as a 'const', or take a previous value from a watch ` +
        `('$: x, (now, was) => …').` + (at ? ` — ${at}` : '')
      ctx.analysis.warnings.push(msg)
      ;(ctx.analysis.reactivityWarnings ??= []).push(msg)
    }
  }
  for (const node of ctx.script?.ast?.body ?? []) {
    if (node.type !== 'LabeledStatement' || !/^\$(_.+)?$/.test(node.label.name)) continue
    const body = node.body
    if (body.type === 'BlockStatement' && body.body.length &&
        body.body.every((s) => s.type === 'ExpressionStatement' && isWatch(s.expression))) {
      for (const s of body.body) {
        const ex = s.expression.expressions
        report(ex.slice(0, -1), ex[ex.length - 1], s.start)
      }
      continue
    }
    if (body.type === 'ExpressionStatement' && isWatch(body.expression)) {
      const ex = body.expression.expressions
      report(ex.slice(0, -1), ex[ex.length - 1], node.start)
      continue
    }
    // `$: x = …` that declares `x` is a writable derived, not an effect.
    const ex = body.type === 'ExpressionStatement' ? body.expression : null
    if (ex?.type === 'AssignmentExpression' && vars[ex.left?.name]?.nodeStart === node.start) continue
    report(null, body, node.start)
  }
}

// A derived `const` is emitted as a getter call, so `d = 3` becomes `d() = 3`
// and fails as a syntax error inside compiled output (`FJS-1109`). A function
// declaring its own `d` shadows it and is skipped.
function _checkDerivedAssigned(ctx) {
  const derived = new Set(Object.values(ctx.analysis.vars ?? {})
    .filter((v) => v.kind === 'const' && v.isDerived && !v.isProp).map((v) => v.name))
  if (!derived.size) return
  // The names a node declares for everything under it.
  const declaredBy = (n) => {
    if (/^(FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/.test(n.type)) return functionNames(n)
    if (n.type === 'BlockStatement') return scopeNames(n.body)
    if (n.type === 'SwitchStatement') return scopeNames(n.cases.flatMap((c) => c.consequent))
    if (n.type === 'ForStatement') return scopeNames([n.init])
    if (n.type === 'ForOfStatement' || n.type === 'ForInStatement') return scopeNames([n.left])
    if (n.type === 'CatchClause' && n.param) return new Set(patternBindingNames([n.param]))
    return null
  }
  const found = new Map()
  const walk = (n, shadowed) => {
    if (!n || typeof n !== 'object') return
    const own = declaredBy(n)
    if (own?.size) shadowed = new Set([...shadowed, ...own])
    const target = n.type === 'AssignmentExpression' ? n.left : n.type === 'UpdateExpression' ? n.argument : null
    if (target?.type === 'Identifier' && derived.has(target.name) && !shadowed.has(target.name))
      if (!found.has(target.name)) found.set(target.name, target.start)
    for (const k of Object.keys(n)) {
      if (k === 'start' || k === 'end' || k === 'type') continue
      const c = n[k]
      if (Array.isArray(c)) c.forEach((x) => walk(x, shadowed))
      else if (c?.type) walk(c, shadowed)
    }
  }
  walk(ctx.script?.ast, new Set())
  for (const [name, offset] of found) {
    const at = ctx.script?.posOf?.(offset)
    ctx.analysis.errors.push(
      `'${name}' is a derived 'const' — it is computed from the state it reads, and cannot be ` +
      `assigned. Assign the state it reads, or declare it 'let ${name}' for a writable value.` +
      (at ? ` — ${at}` : ''))
  }
}

// ─── a bind: into a field of a prop ─────────────────────────────────────────

/**
 * `bind:value={line.quantity}` on a prop writes into the object the PARENT
 * owns. This component redraws, because the binding's setter reassigns
 * `line`; the parent's `lines` was never replaced, so a total it derives from
 * that array stays stale with no error (FJS-4752). The parent cannot be seen
 * from here, so every such bind warns — none in the corpus was written on purpose.
 */
function _checkPropFieldBind(ctx) {
  if (!ctx.DOM) return
  const props = new Set(Object.values(ctx.analysis.vars ?? {}).filter((v) => v.isProp).map((v) => v.name))
  if (!props.size) return
  const warned = new Set()
  const visit = (body) => {
    for (const node of Array.isArray(body) ? body : body ? [body] : []) {
      if (!node || typeof node !== 'object') continue
      for (const a of Array.isArray(node.attributes) ? node.attributes : []) {
        if (!/^bind:/.test(a?.name ?? '') || a.name === 'bind:this' || typeof a.value !== 'string') continue
        const expr = a.value.replace(/^\{|\}$/g, '').trim()
        const root = expr.match(/^([A-Za-z_$][\w$]*)\s*(?:\?\.|\.|\[)/)?.[1]
        if (!root || !props.has(root) || warned.has(root)) continue
        warned.add(root)
        const at = a.start != null ? ctx.posOf?.(a.start) : null
        const hint =
          `MUTATION_NOT_RENDERED: ${a.name}={${expr}} writes a field of the prop '${root}' in place. This ` +
          `component redraws, but the one that passed '${root}' is not told, so anything it derives from ` +
          `that object (a total, a filtered list) stays stale. Watch it deeply where it is owned ('$: ' ` +
          `plus the parent's name for it), or bind a local copy and hand the change up with a callback ` +
          `prop (RULE 43).` + (at ? ` — ${at}` : '')
        ctx.analysis.warnings.push(hint)
        ;(ctx.analysis.reactivityHints ??= []).push(hint)
      }
      for (const part of Array.isArray(node.parts) ? node.parts : []) visit(part?.body)
      visit(node.body); visit(node.mainBlock); visit(node.elsePart); visit(node.elseBlock)
    }
  }
  visit(ctx.DOM.body)
}

function _checkExternalReactivity(ctx, imports) {
  if (!ctx.DOM) return
  // externalSignals drives the signal tier; the path-watch tier works without it.
  const declared = ctx.config?.externalSignals ?? null

  // localName → { source, importedName, isNamespace }
  const bindings = new Map()
  for (const imp of imports) {
    const source = imp.source?.value
    if (!source) continue
    for (const spec of imp.specifiers ?? []) {
      bindings.set(spec.local.name, {
        source,
        importedName: spec.imported?.name ?? spec.local.name,
        isNamespace:  spec.type === 'ImportNamespaceSpecifier',
      })
    }
  }
  if (!bindings.size) return

  // Paths a `$:` in this file watches. A watch on a prefix counts as covering
  // everything under it: `$: page` covers `page.params.id`, and
  // `$: page.params` covers it too. Deliberately lenient — a deeper read under
  // a watched prefix is a surgical-granularity question, not a wiring bug.
  //
  // Every `$:` form, read off the list the emitter registers proxies from. The
  // bare `$: path` lines alone missed a handler's deps, so `$: s.count, () => f()`
  // beside `{s.count}` was warned about as unwatched (`FJS-1065`'s drift).
  const { vars, watchPaths = [], watchHandlers = [], watchGroups = [] } = ctx.analysis
  const watched = dottedWatchDeps(watchPaths, watchHandlers, watchGroups,
    (n) => !vars?.[n] && bindings.has(n)).map((w) => w.replace(/\?\./g, '.'))
  const isWatched = (path) =>
    watched.some(w => path === w || path.startsWith(w + '.') || w.startsWith(path + '.'))

  const strict = ctx.config?.externalReactivityHints === 'strict'

  // Where a read is made. The template, and every top-level `const` — the
  // place a reader expects a derivation, so `const d = store.n * 2` beside no
  // watch is the same silence as `{store.n}`. A `const` holding a function
  // reads when it is called, and `var` is the stated snapshot (§6). A `$: x =`
  // derivation is the same site: its re-run is driven by the watches, so over
  // an unwatched import it holds its first value — Svelte's spelling of a
  // reactive read, and the one that shows nothing wrong until a navigation.
  const sites = _collectTemplateExpressions(ctx.DOM.body).map((expr) => ({ expr, where: 'template' }))
  for (const v of Object.values(vars ?? {})) {
    if (!(v.kind === 'const' || v.isWritableDerived) || v.isProp || !v.initRaw) continue
    // The temp a `var { a } = f(x)` is bound to is `const` only in the emitted
    // code; the author wrote `var`, the stated snapshot.
    if (v.snapshot) continue
    if (/^(Arrow)?FunctionExpression$|^ClassExpression$/.test(v.initNode?.type ?? '')) continue
    sites.push({ expr: v.initRaw, where: v.isWritableDerived ? `$: ${v.name} =` : `const ${v.name}` })
  }
  const armedElsewhere = (ctx.analysis.armedElsewhere ??= [])

  const seen = new Set()
  for (const { expr, where } of sites) {
    for (const [name, read] of _valueReads(expr)) {
      const member = read.member
      const b = bindings.get(name)
      if (!b) continue

      // ── Path-watch tier ───────────────────────────────────────────────────
      // Imported object read via member access in a template. Reactive only if
      // a `$:` declaration covers the path (§4.1). Two confidence levels:
      //
      //   default — this file already watches SOMETHING on this import, so the
      //             intent is clearly reactive and an uncovered path is an
      //             oversight.
      //   strict  — any uncovered member read. Noisy against plain imported
      //             config objects, so opt-in via
      //             `externalReactivityHints: 'strict'`. Useful while migrating
      //             external state from signals to plain objects.
      if (member) {
        // Skip names externalSignals already covers — those are signals, and
        // the accessor rewrite makes them reactive without any `$:`. Without
        // this the path tier double-reports every `{page.path}` in an app that
        // still uses the signal architecture.
        const isDeclaredSignal = declared?.[b.source]?.includes(b.importedName)
        const anyWatchOnThisRoot = watched.some(w => w === name || w.startsWith(name + '.'))
        if (!isDeclaredSignal && !b.source.endsWith('.mesa')) {
          for (const path of read.paths) {
            if (path === name) continue           // bare read, handled below
            if (isWatched(path)) continue
            if (!armedElsewhere.some((r) => r.path === path && r.where === where))
              armedElsewhere.push({ path, where, from: b.source, watchedHere: anyWatchOnThisRoot })
            if (!(anyWatchOnThisRoot || strict)) continue
            if (seen.has(`p:${path}`)) continue
            seen.add(`p:${path}`)
            const at = where === 'template' ? 'in the template' : `by '${where}'`
            const hint =
              `'${path}' is read ${at} but no '$: ${path}' watch covers it. ` +
              `An imported path follows a write only while some mounted component declares ` +
              `a '$:' covering it (FJS-D2391); until one does it stays at its first value when ` +
              `'${name}' mutates. Add '$: ${path}' to the script block` +
              // A value fixed for the component's life needs no watch: a leaf
              // route's `const id = page.params.id` (a param change remounts it),
              // or a template read off an imported data module, which was told
              // only to watch a path nothing ever writes (`FJS-4178`). `var` is
              // the stated snapshot (`FJS-D381`); a `$: x =` asked to be live.
              (where.startsWith('const ') ? `, or read it once in a \`var\` if it never changes while this component lives.`
                : where === 'template' ? `, or read it once into a \`var\` and render that if it never changes while this component lives.`
                : `.`)
            ctx.analysis.warnings.push(hint)
            // Named apart from the other warnings because it is true only of
            // code that re-renders in a browser: a static build that publishes
            // no script for this component holds it back (`FJS-D629`), and
            // telling it from the rest by its wording breaks on a reword.
            ;(ctx.analysis.reactivityHints ??= []).push(hint)
          }
        }
      }

      const list = declared?.[b.source]
      if (!list) continue          // module not described — can't tell

      if (b.isNamespace) {
        // `import * as j` → `{j.connected}` is never rewritten, even when
        // `connected` is declared.
        if (member && list.includes(member) && !seen.has(`ns:${name}.${member}`)) {
          seen.add(`ns:${name}.${member}`)
          ctx.analysis.warnings.push(
            `'${name}.${member}' will not be reactive: namespace imports are not rewritten. ` +
            `Import it directly — import { ${member} } from '${b.source}'.`
          )
        }
        continue
      }

      if (!list.includes(b.importedName) && !seen.has(name)) {
        seen.add(name)
        const msg =
          `'${name}' is read in the template but is not declared in externalSignals ` +
          `for '${b.source}'. If it is a signal it will not be reactive — the expression ` +
          `is hoisted as static and the signal object renders as permanently truthy. ` +
          `Add '${b.importedName}' to the externalSignals entry, or ignore this if it is ` +
          `a plain value.`
        ctx.analysis.warnings.push(msg)
        ;(ctx.analysis.reactivityWarnings ??= []).push(msg)
      }
    }
  }

  // ── Call-result tier ────────────────────────────────────────────────────
  // `{media(q).matches}` — a member read off an imported call's result. Only a
  // local `const` holding the call is tracked; written inline with nothing
  // reactive local to the expression, the whole read hoists static and renders
  // once (`FJS-3096`). Strict only: a factory and a plain function are
  // indistinguishable here, as with the path tier.
  //
  // Reactive here is what `_renderGroup` keeps in an effect: a name the
  // template binds — an `#each` item or index, a snippet parameter, an
  // `{@const}` — is emitted as an accessor call, and a `const` holding a call's
  // result is opaque when reached through a member. Counting neither warned on
  // `{#each rows as o}{priceOf(o).money}{/each}`, which renders live.
  if (!strict) return
  const opaque = new Set(ctx.analysis.opaqueValues ?? [])
  const reactiveLocal = ([n, read]) => {
    const v = vars?.[n]
    if (!v) return !bindings.has(n) && !(n in globalThis) && !/^(window|document|location|history|localStorage|sessionStorage)$/.test(n)
    return v.kind !== 'const' || v.isDerived || v.isProp || v.isWritableDerived || (opaque.has(n) && read.member != null)
  }
  for (const expr of _collectTemplateExpressions(ctx.DOM.body, [], false)) {
    const calls = _callResultReads(expr)
    if (!calls.length || [..._valueReads(expr)].some(reactiveLocal)) continue
    for (const { callee, member } of calls) {
      const b = bindings.get(callee)
      if (!b || b.isNamespace || b.source.endsWith('.mesa') || vars?.[callee]) continue
      if (seen.has(`c:${callee}.${member}`)) continue
      seen.add(`c:${callee}.${member}`)
      const hint =
        `'${callee}(...).${member}' is read in the template off an imported call's result, ` +
        `which compiles to a static value and will not update if that result is a signal. ` +
        `Hold the call in a \`const\` — const x = ${callee}(...) — and read '{x.${member}}'.`
      ctx.analysis.warnings.push(hint)
      ;(ctx.analysis.reactivityHints ??= []).push(hint)
    }
  }
}

/**
 * Is every top-level statement in this block a bare read?
 *
 * Bare reads are identifiers, member access, literals, and sequences of those.
 * Anything that can have an effect — a call, assignment, update, throw, await,
 * declaration, control flow — makes the block meaningful.
 */
function _isInertBlock(blockNode) {
  if (blockNode.body.length === 0) return true

  const isPureRead = (e) => {
    if (!e) return false
    switch (e.type) {
      case 'Identifier':
      case 'Literal':
      case 'ThisExpression':
        return true
      case 'MemberExpression':
        return isPureRead(e.object) && (e.computed ? isPureRead(e.property) : true)
      case 'ChainExpression':
        return isPureRead(e.expression)
      case 'SequenceExpression':
        return e.expressions.every(isPureRead)
      case 'ParenthesizedExpression':
        return isPureRead(e.expression)
      default:
        return false
    }
  }

  return blockNode.body.every(
    (stmt) => stmt.type === 'ExpressionStatement' && isPureRead(stmt.expression)
  )
}

/**
 * Where each deferred prop default is applied: after the prop's own statement,
 * or after the last statement its expression reaches when that one is below it
 * (RULE 1b). A function declaration hoists, so only what its body reads counts,
 * and a prop whose default is not deferred is already set in the head.
 */
function planDeferredPropDefaults(ctx, deferredPropDefaults) {
  const { vars } = ctx.analysis
  const declaredBy = new Map() // name → the top-level statements that bind it
  for (const stmt of ctx.script.ast.body) {
    const decl = stmt.type === 'ExportNamedDeclaration' ? stmt.declaration : stmt
    const names = new Set()
    if (decl?.type === 'VariableDeclaration') paramBindings({ params: decl.declarations.map((d) => d.id) }, names)
    else if (decl?.type === 'FunctionDeclaration' || decl?.type === 'ClassDeclaration') names.add(decl.id?.name)
    else if (decl?.type === 'LabeledStatement') names.add(decl.body?.expression?.left?.name)
    for (const n of names) declaredBy.set(n, [...(declaredBy.get(n) ?? []), { stmt, hoisted: decl.type === 'FunctionDeclaration' }])
  }
  return Object.keys(deferredPropDefaults).map((name) => {
    const reached = new Set()
    let at = 0
    const walk = (n) => {
      if (reached.has(n) || !declaredBy.has(n)) return
      reached.add(n)
      if (vars[n]?.isProp && !deferredPropDefaults[n]) return
      for (const { stmt, hoisted } of declaredBy.get(n)) {
        if (!hoisted) at = Math.max(at, stmt.start)
        collectRefs(stmt).forEach(walk)
      }
    }
    walk(name)
    return { name, at, reach: reached.size }
  }).sort((a, b) => a.at - b.at || a.reach - b.reach)
}

/** Phase of emitScript: Props whose defaults read reactive vars. */
function emitDeferredPropDefaults(ctx, deferredPropDefaults, names) {
  const { module: mod } = ctx
  // ── 5b. Deferred prop defaults ────────────────────────────────────────────
  // Props whose defaults reference reactive vars are set here, once the
  // vars/memos they read have been emitted. Wrapped in untrack so reading the
  // default expression doesn't create a subscription on the prop's own signal.
  names.forEach((name) => {
    const { sigR, sigW, varName, initRaw, initNode } = deferredPropDefaults[name]
    const defaultExpr = rewriteExpr(rewriteAssignments(initRaw, initNode, ctx), ctx.accessors)
    const value = `$$runtime.untrack(() => (${defaultExpr}))`
    const write = varName
      ? `${varName} = ${value}`
      : sigW ? `${sigW}(${value})` : `$$runtime.set(${sigR}, ${value})`
    mod.code.push(
      xNode.raw(`if ($$option.props?.${name} === undefined) ${write};`)
    )
    if (!varName) mod.code.push(xNode.raw(`$$runtime.propDefault('${name}', () => (${defaultExpr}));`))
    else emitVarWatchProxy(ctx, ctx.analysis.vars[name], mod.code)
  })
}

/** Phase of emitScript: `$context.key = expr`. */
function emitContextProvides(ctx) {
  const { module: mod } = ctx
  // ── 5c. Context provides ─────────────────────────────────────────────────
  // $context.key = expr  — emitted after all vars so reactive expressions resolve.
  // Each provide wraps the expression in a getter so consumers auto-subscribe
  // when they call it inside a reactive scope.
  ctx.analysis.contextProvides.forEach(({ key, initRaw, initNode }) => {
    // rewriteAssignments FIRST — see the derived-const and $: emitters. Providing
    // a mutator through context (`$context.toggle = (id) => { open = … }`) is the
    // normal way a compound component shares its state, and it emitted an invalid
    // assignment target until this was added.
    const rewritten = rewriteExpr(
      initNode ? rewriteAssignments(initRaw, initNode, ctx) : initRaw,
      ctx.accessors
    )
    // If the rewritten expression is a signal read (ends with ()), expose it
    // directly as the getter. Otherwise wrap in a memo so it's reactive.
    const isSigRead = /^\$\$sig_\w+\(\)$/.test(rewritten.trim())
    if (isSigRead) {
      // Plain signal — extract the getter function (strip the ())
      const sigFn = rewritten.trim().slice(0, -2)
      mod.code.push(xNode.raw(`$$ctxProvide('${key}', ${sigFn});`))
    } else {
      // Derived expression — wrap in a memo so descendants stay reactive
      const memo = `$$ctxMemo_${key}`
      mod.code.push(xNode.raw(`const ${memo} = $$runtime.createMemo(() => (${rewritten}));`))
      mod.code.push(xNode.raw(`$$ctxProvide('${key}', ${memo});`))
    }
  })
}

// A dev build names the `$:` line, which the runtime's cycle cap reports.
function _effectOpts(ctx, start) {
  const at = ctx.config?.dev && start != null ? ctx.script?.posOf?.(start) : null
  return at ? `{ user: true, loc: ${JSON.stringify(at)} }` : '{ user: true }'
}

/** Phase of emitScript: `$:` auto-tracked effects. */
function emitEffects(ctx) {
  const { module: mod } = ctx
  // ── 6. $: effects — auto-tracked expression and block side effects ──────────
  // $: expr       — re-runs when any reactive variable read inside it changes
  // $: { block }  — same, multi-statement form
  // Dependencies are tracked automatically at runtime via the reactive graph.
  ctx.analysis.effects.forEach((ef) => {
    // rewriteAssignments FIRST, exactly as the script-statement and watch-handler
    // emitters do. Skipping it here meant `$: { count = count + 1 }` compiled to
    // `$$runtime.get($$sig_count) = …` — an invalid assignment target that the
    // compiler accepted without complaint and that threw "Invalid left-hand side
    // in assignment" the moment the effect ran. Any write to a top-level `let`
    // inside a `$: { }` block was affected; member writes (`obj.n = …`) went
    // through the proxy and were never broken, which is why this survived.
    const src = ef.node ? rewriteAssignments(ef.raw, ef.node, ctx) : ef.raw
    const rewritten = rewriteExpr(src, ctx.accessors)
    const opts = _effectOpts(ctx, ef.node?.start)
    // A `$:` re-runs on the names and paths written in it and nothing its body
    // reads besides (`FJS-D2373`): `$: { total += delta }` on `delta` only, an
    // assignment target being a write (`FJS-D2379`).
    const scope = ef.node && scriptRuleScope(ctx)
    if (scope) {
      const reads = [...triggersOf(ef.node, scope).triggers.values()].map((t) => rewriteExpr(pathRead(t.path), ctx.accessors) + '; ').join('')
      const body = ef.type === 'expression' ? `{ ${rewritten}; }` : rewritten
      mod.code.push(xNode.raw(`$$runtime.createEffect(() => { ${reads}$$runtime.untrack(() => ${body}); }, ${opts});`))
    } else if (ef.type === 'expression') {
      mod.code.push(xNode.raw(`$$runtime.createEffect(() => { ${rewritten}; }, ${opts});`))
    } else {
      // block — raw already includes the { }
      mod.code.push(xNode.raw(`$$runtime.createEffect(() => ${rewritten}, ${opts});`))
    }
  })
}

/**
 * What one dep of a watch compiles to:
 *   subscribe — what an effect reads so it is woken
 *   source    — the same read as something `$$runtime.get()` takes, for a group
 *   value     — what the handler receives
 *
 * For a local signal these are one read. For a path on a proxied import the
 * watch signal is a bare notification carrying `undefined`, so the value is
 * read off the proxy separately.
 */
function watchDepInfo(ctx, read, id, requireWatchSig) {
  const memo = (prefix, code) => {
    const name = `$$${prefix}_${id}`
    ctx.module.code.push(xNode.raw(`const ${name} = $$runtime.createMemo(() => ${code});`))
    return { subscribe: `${name}()`, source: name, value: `${name}()` }
  }
  if (typeof read !== 'string') {
    // An expression is computed as a derived `const` over it would be, so the
    // handler hears its value and an equal one wakes nothing.
    const rewrite = (src) => rewriteExpr(src, ctx.accessors)
    const ruled = ruleBinding(ctx, read.src, rewrite, { scope: scriptRuleScope(ctx), warn: false })
    return memo('dep', `(${ruled ? ruled.code : rewrite(read.src)})`)
  }
  const { root, dotPath } = splitWatchPath(read)
  const acc = ctx.accessors[root]
  if (isProxyAccessor(acc, root)) {
    // $$runtime.get(), not a call: a watch signal is a read function when the
    // root is a proxied import or a local const/var (watchPath), and a tracked
    // object when the root is a local `let` (track).
    //
    // A `let`'s or prop's proxy memo is read untracked: subscribed, a
    // reassignment, which also fires the path signal, ran the handler
    // twice. The path past it stays tracked, since a getter over a
    // signal there — a handle passed as a prop — is written by nothing
    // the path signal hears (`FJS-4770`).
    const source = requireWatchSig(watchSigName(read), read)
    const value = acc.endsWith('()')
      ? `$$runtime.untrack(${acc.slice(0, -2)})${read.slice(root.length)}`
      : rewriteExpr(read, ctx.accessors)
    return { subscribe: source && `$$runtime.get(${source})`, source, value }
  }
  // A path into a derived `const`: the handler is about that field, not the
  // whole object, and a change that leaves the field alone is not one.
  if (acc && dotPath) return memo('field', `${acc}${read.slice(root.length).replace(/\??\./g, '?.')}`)
  if (acc) return { subscribe: acc, source: acc.match(/^\$\$runtime\.get\((\S+)\)$/)?.[1] ?? `() => ${acc}`, value: acc }
  return { subscribe: null, source: null, value: read }
}

// One dep is its value, several an array of them, as Solid's `on()` hands them over.
const watchValue = (depInfo) =>
  depInfo.length === 1 ? depInfo[0].value : `[${depInfo.map((d) => d.value).join(', ')}]`

/** Phase of emitScript: `$: deps, handler` watches. */
function emitWatchHandlers(ctx, requireWatchSig) {
  const { module: mod } = ctx
  const { watchHandlers } = ctx.analysis
  // ── 7. $: watch + handler ─────────────────────────────────────────────────
  // Pattern: read each dep to subscribe, then run the handler untracked so
  // the handler body itself doesn't accidentally add extra subscriptions.
  watchHandlers.forEach((wh, whIdx) => {
    const depInfo = wh.reads.map((read, i) => watchDepInfo(ctx, read, `wh${whIdx}_${i}`, requireWatchSig))

    const depReads = depInfo.map((d) => d.subscribe).filter(Boolean).join('; ')

    const rewrittenHandler = rewriteExpr(wh.handlerRaw, ctx.accessors, ctx.setters, ctx.proxyFireFns)
    const depPart = depReads ? `${depReads}; ` : ''

    const valueExpr = watchValue(depInfo)

    const prevVar  = `$$prev_wh${whIdx}`
    const firstVar = `$$first_wh${whIdx}`

    // Deferred: the handler does NOT run on mount, only on change.
    //
    // "when X changes, do Y" reads as change-triggered, and firing on mount is
    // both surprising and usually wrong — `$: userId, () => { count = 0 }`
    // resetting on first render is a no-op at best. The eager case is already
    // owned by $$onMount, and the "initialize then keep in sync" shape is
    // usually a `const` memo wearing an effect's clothes.
    //
    // Deferring is only possible because the deps are explicit: the effect
    // still reads them on the first run to subscribe, and withholds only the
    // handler. An auto-tracked `$: { }` block cannot do this — it discovers its
    // dependencies BY running, so skipping the body would subscribe to nothing.
    //
    // It also makes `prev` well defined: the first invocation is the first
    // change, so there is always a real previous value rather than undefined.
    const debugComment = wh.debugName ? `/* $_${wh.debugName} */ ` : ''
    mod.code.push(xNode.raw(`let ${prevVar}; let ${firstVar} = true;`))
    mod.code.push(
      xNode.raw(
        `${debugComment}$$runtime.createEffect(() => { ${depPart}` +
        `const $$v = ${valueExpr}; ` +
        `if (${firstVar}) { ${firstVar} = false; ${prevVar} = $$v; return; } ` +
        `const $$p = ${prevVar}; ${prevVar} = $$v; ` +
        `return $$runtime.untrack(() => (${rewrittenHandler})($$v, $$p)); }, ${_effectOpts(ctx, wh.nodeStart)});`
      )
    )
  })
}

/** Phase of emitScript: `$: fn(), handler` post-call hooks. */
function emitPostCallHooks(ctx) {
  const { module: mod } = ctx
  const { postCallHooks } = ctx.analysis
  // ── 7b-post. $: fn(), handler — post-execution hooks ─────────────────────
  // Wraps a locally-declared function so the handler runs after every call.
  ;(postCallHooks ?? []).forEach((hook, i, all) => {
    const { fnName, handlerRaw, isAsync } = hook
    const nth = all.slice(0, i).filter((h) => h.fnName === fnName).length
    const origVar = `__orig_${fnName}${nth ? `$${nth}` : ''}`

    // The hook works by REPLACING the binding — `fn = (...args) => { … }` — so
    // the name has to be assignable. A `const` (very often a destructured one,
    // `const { get: row } = r.record(id)`) compiled fine and threw
    // `Assignment to constant variable` on mount, before anything rendered.
    // Say so at compile time instead.
    const target = ctx.analysis?.vars?.[fnName]
    if (target && (target.kind === 'const' || target.isImport)) {
      ctx.analysis.errors.push(
        `$: ${fnName}(), handler — '${fnName}' is a ${target.isImport ? 'import' : 'const'} and cannot be ` +
        `wrapped. A post-call hook replaces the binding, so it needs a \`function\` ` +
        `declaration or a \`let\`. To react to a VALUE instead, watch it: \`$: ${fnName}(), …\` ` +
        `becomes \`$: someValue, () => { … }\`.`
      )
      return
    }

    const rewrittenHandler = rewriteExpr(handlerRaw, ctx.accessors, ctx.setters, ctx.proxyFireFns)
    // A `let` is a signal, read and written through its own pair.
    const setter = ctx.setters[fnName]
    const take = `const ${origVar} = ${setter ? `$$runtime.untrack(() => ${ctx.accessors[fnName]})` : fnName}; `
    const give = (wrapper) => setter ? `${setter}(${wrapper});` : `${fnName} = ${wrapper};`

    if (isAsync) {
      mod.code.push(xNode.raw(
        take +
        // The function answers what it always did; an async one is waited for here only.
        give(`(...__args) => { const __r = ${origVar}(...__args); const __h = ${rewrittenHandler}; ` +
        `if (typeof __r?.then === 'function') __r.then(() => __h(), () => {}); else __h(); return __r; }`)
      ))
    } else {
      mod.code.push(xNode.raw(
        take + give(`(...__args) => { const __r = ${origVar}(...__args); (${rewrittenHandler})(); return __r; }`)
      ))
    }
  })
}

/** Phase of emitScript: `$: { }` ordered watch groups. */
function emitWatchGroups(ctx, requireWatchSig) {
  const { module: mod } = ctx
  const { watchGroups } = ctx.analysis
  // ── 7b. $: { } ordered watch groups ─────────────────────────────────────────
  // Each group emits a single $$runtime.orderedGroup([...entries]) call.
  // Each entry is { deps: [readFn, ...], handler: fn, value: readFn when the handler takes one }.
  // The runtime runs entries in declared order, once per flush, batched.
  watchGroups.forEach((group, gIdx) => {
    const debugComment = group.debugName ? `/* $_${group.debugName} */ ` : ''

    const entryStrings = group.entries.map((entry, eIdx) => {
      const depInfo = entry.reads.map((read, i) => watchDepInfo(ctx, read, `wg${gIdx}_${eIdx}_${i}`, requireWatchSig))
      const depReads = depInfo.map((d) => d.source).filter(Boolean)

      const rewrittenHandler = rewriteExpr(entry.handlerRaw, ctx.accessors, ctx.setters, ctx.proxyFireFns)
      const depsArray = `[${depReads.join(', ')}]`
      const value = entry.takesValue ? `, value: () => ${watchValue(depInfo)}` : ''
      return `{ deps: ${depsArray}, handler: ${rewrittenHandler}${value} }`
    })

    mod.code.push(
      xNode.raw(
        `${debugComment}$$runtime.orderedGroup([${entryStrings.join(', ')}]);`
      )
    )
  })
}

/** Phase of emitScript: implicit `$class` prop the template uses. */
function declareImplicitClass(ctx) {
  const { vars } = ctx.analysis

  // ── $class auto-declare ───────────────────────────────────────────────────
  // If the template uses $class (via bind:class, class shorthand, or explicit
  // class={$class}) but the script doesn't declare it, inject an implicit
  // `export let $class = ''` prop so the child needs no boilerplate.
  if (!vars['$class']) {
    const needsClass = _domUsesClass(ctx.DOM.body)
    if (needsClass) {
      vars['$class'] = {
        name: '$class', kind: 'let', isProp: true, isExport: true,
        deps: [], isDerived: false, isAsync: false, isWritableDerived: false,
        init: "''", initNode: null
      }
    }
  }
}

// One specifier as a key: equal in both scripts, it is one import written twice.
const importedAs = (node, s) => JSON.stringify([node.source.value, s.type, s.imported?.name ?? s.imported?.value, s.local.name])

/** An import statement with only `specifiers` left, or '' when none are. */
function importOf(node, specifiers, raw) {
  if (!specifiers.length) return ''
  const text = (s) => raw.slice(s.start, s.end)
  const named = specifiers.filter((s) => s.type === 'ImportSpecifier').map(text)
  const rest = specifiers.filter((s) => s.type !== 'ImportSpecifier').map(text)
  return `import ${[...rest, ...(named.length ? [`{ ${named.join(', ')} }`] : [])].join(', ')} from ${raw.slice(node.source.start, node.end)}`
}

/** Phase of emitScript: import passthrough. */
function emitImports(ctx) {
  const { module: mod, script } = ctx
  const { imports } = ctx.analysis
  const raw = script.source

  // ── 1. Imports (passthrough) ──────────────────────────────────────────────
  const lazy = new Set([...(ctx.lazyIslands?.values() ?? [])].map((l) => l.decl))
  const inModule = moduleScriptAst(ctx)
  const taken = inModule ? moduleNames(inModule) : new Set()
  const same = new Set((inModule?.body ?? []).filter((n) => n.type === 'ImportDeclaration').flatMap((n) => n.specifiers.map((s) => importedAs(n, s))))
  imports.forEach((node) => {
    if (lazy.has(node)) return
    // Both scripts land at the top of one module, where a name is declared once.
    const clash = node.specifiers.filter((s) => taken.has(s.local.name))
    for (const s of clash) if (!same.has(importedAs(node, s))) ctx.analysis.errors.push(
      `'${s.local.name}' is imported in <script> and declared in <script module>, and both land in one module. Rename one of them.` +
      ((at) => (at ? ` — ${at}` : ''))(ctx.script.posOf?.(s.start)))
    const src = clash.length ? importOf(node, node.specifiers.filter((s) => !clash.includes(s)), raw) : raw.slice(node.start, node.end)
    if (!src) return
    // Ensure a trailing semicolon so execCompiled and hoistTemplates can
    // reliably detect and strip/skip import lines.
    mod.top.push(xNode.raw(src.trimEnd().endsWith(';') ? src : src + ';'))
  })
}

/** Phase of emitScript: accessors for imports named in `config.externalSignals`. */
function emitExternalSignals(ctx) {
  const { imports } = ctx.analysis

  // ── 1.5. External signal accessors ───────────────────────────────────────
  // For named imports from modules listed in config.externalSignals, register
  // each signal name as an accessor expression: `name` → `name.get()`
  //
  // This makes the Mesa compiler treat externally-managed signals (e.g.
  // Sierra router signals) exactly like local derived signals — any template
  // expression using them is rewritten to call .get(), which registers with
  // the reactive _listener and makes the template re-evaluate on changes.
  //
  // config.externalSignals: Record<modulePath, string[]>
  // e.g. { 'sierra/router': ['activeRoute', 'params', 'pendingRoute'] }
  //
  // Signal objects must expose a .get() method that:
  //   1. Returns the current value
  //   2. Registers with Mesa's reactive _listener when called inside an effect
  //      OR calls _listener / notifies subscribers some other way.
  //
  // Sierra signals from router/signals.js use their own pub/sub — .get() does
  // NOT register with Mesa's _listener directly. The bridge is handled by
  // wrapping them in mesa-plugin before compileSource is called (the plugin
  // replaces them with Mesa track() objects) OR by relying on the fact that
  // these expressions live inside Mesa's render()/createEffect() wrappers
  // which re-run on signal notification via the subscribe() bridge.
  if (ctx.config?.externalSignals) {
    for (const imp of imports) {
      const modulePath = imp.source.value
      const signalNames = ctx.config.externalSignals[modulePath]
      if (!signalNames) continue
      for (const spec of imp.specifiers) {
        const localName    = spec.local.name
        const importedName = spec.imported?.name ?? spec.local.name
        if (signalNames.includes(importedName)) {
          // Only register if not already claimed by a watch proxy or local var
          if (ctx.accessors[localName] === undefined) {
            ctx.accessors[localName] = `${localName}.get()`
          }
        }
      }
    }
  }
}

/** Phase of emitScript: which roots and paths need a watch proxy. */
function planWatchProxies(ctx) {
  const { vars, watchPaths, watchHandlers, watchGroups, imports } = ctx.analysis

  // ── 2. Watch proxies ──────────────────────────────────────────────────────
  // Two cases:
  //   a) Imported store  — root is an import, proxy is static, one-time setup
  //   b) Local let       — root is a reactive signal, proxy must follow the
  //                        signal; when the signal is replaced the new object
  //                        must be re-proxied and all path signals re-fired.
  //
  // Template reads of `user` → `$$proxy_user` in both cases.

  const importedNames = new Set(imports.flatMap((imp) =>
    imp.specifiers.map((s) => s.local.name)
  ))

  // Paths that need a proxy + watchPath signal. Every `$:` form depends on the
  // same registration — without it a dep compiles to a plain read of an inert
  // object and the handler never fires — so the list is `dottedWatchDeps`, which
  // the analyzer's reactive-root seed reads too.
  const groupDeps = watchGroups.flatMap((g) => g.entries.flatMap((e) => e.deps))
  const dottedDeps = dottedWatchDeps(watchPaths, watchHandlers, watchGroups,
    (name) => !vars[name] && importedNames.has(name))
  const proxyRoots = watchRootsOf(dottedDeps)

  // A BARE dep whose root is already a proxy root is the other half. It adds no
  // root — that is the deep-watch opt-in above — but the emitter reads it as
  // `$$watch_<root>`, the whole-object signal, and only the bare `$: a` form
  // ever declared one. `$: a.x` beside `$: a, () => f()` therefore emitted a
  // reference to `$$watch_a` that nothing declares: the module parses, so
  // Invariant 15's parse check cannot see it, and what is raised is a
  // ReferenceError from inside createEffect on mount (`FJS-599`).
  const watchedPaths = [
    ...dottedDeps,
    ...[...watchHandlers.flatMap((wh) => wh.deps), ...groupDeps]
      .filter((d) => !d.includes('.') && proxyRoots.has(d)),
  ]

  // Split into local-let roots and import roots. A prop is a signal the
  // component owns exactly as a local `let` is, so its root is proxied the same
  // way, after its signal; left to the import set, `$: verse.verseId` on
  // `export let verse` emitted `watchProxy(verse)` in the head, above anything
  // named `verse`, and threw a ReferenceError at mount (`FJS-1469`).
  const localProxyRoots = new Set(
    [...proxyRoots].filter((r) => vars[r]?.kind === 'let' || (vars[r]?.isProp && vars[r]?.kind === 'const'))
  )

  // ── A deep watch on something that cannot be deep ────────────────────────
  //
  // The bare `$: a` form is the deep-watch opt-in — the paragraph above says
  // so, and it is what changes `a`'s accessor from `$$runtime.get($$sig_a)` to
  // `$$proxy_a`. On an object that is exactly right: reads go through the proxy
  // and a mutation three levels down notifies. On a PRIMITIVE there is nothing
  // to proxy, so `$$proxy_a` is an ordinary local holding a snapshot, every
  // read in the component compiles to a plain variable read, and the render
  // effect subscribes to nothing.
  //
  // The result is a component that stops updating for that name with no error,
  // no warning and no console output: the value is right, the screen is stale.
  // Measured on `example`'s discount box, where `let discountInput = ''` with
  // `$: (discountInput)` beside it left the Apply button permanently disabled
  // while the box filled underneath it — which reads as a broken handler
  // (`FJS-505`).
  //
  // Refused rather than repaired, because the declaration is not merely broken
  // here — it is REDUNDANT. A local `let` is already a signal, so a whole-value
  // watch on one adds nothing a primitive can use; the only thing it can add is
  // deep-mutation tracking, and a primitive has no depth. There is nothing to
  // lose by refusing and a silent failure to gain by allowing.
  //
  // Conservative on purpose: only an initializer that is VISIBLY a primitive
  // refuses. `let x = fetchCount()` returning a number has the same hole and is
  // not decidable here, and guessing would refuse `let rows = []`.
  const primitiveInit = (v) => {
    const n = v?.initNode
    if (!n) return !v?._syntheticInit                      // `let x` — undefined; a pattern's name is not
    if (n.type === 'Literal')          return !n.regex && (n.value === null || typeof n.value !== 'object')
    if (n.type === 'TemplateLiteral')  return true
    if (n.type === 'Identifier')       return n.name === 'undefined' || n.name === 'NaN'
    if (n.type === 'UnaryExpression')  return n.argument?.type === 'Literal' && typeof n.argument.value === 'number'
    return false
  }
  for (const p of watchPaths) {
    const root = p.path.replace(/\?\.|\./g, '.').split('.')[0]
    if (root !== p.path.replace(/\?\./g, '.')) continue   // dotted — a real deep watch
    // A prop's fallback says nothing about what the parent passes.
    if (!localProxyRoots.has(root) || vars[root]?.isProp || !primitiveInit(vars[root])) continue
    ctx.analysis.errors.push(
      `'$: ${root}' watches a value that has no depth. '${root}' is a local \`let\`, which is ` +
      `already reactive on its own — the bare form is the DEEP-watch opt-in, and on a ` +
      `${vars[root]?.initRaw === undefined ? 'variable with no initializer' : `value like \`${vars[root].initRaw}\``} ` +
      `there is nothing to watch inside. Left in, it switches '${root}' off: every read of it ` +
      `compiles to a plain variable and the component stops re-rendering when it changes. ` +
      `Delete the line — an assignment to '${root}' already notifies. ` +
      `To RUN something when it changes, write '$: ${root}, () => { ... }'.`
    )
  }
  // importProxyRoots = everything that's not a local let AND not a local const/var
  // Local const/var variables (e.g. `const c = { connected }`) must be excluded here
  // because their proxy needs to be emitted AFTER the variable is declared in mod.code,
  // not in mod.head where the variable doesn't exist yet (TDZ crash).
  const localVarRoots = new Set(
    [...proxyRoots].filter((r) => vars[r] && (!vars[r].isProp || vars[r].kind === 'var'))
  )
  const importProxyRoots = new Set(
    [...proxyRoots].filter((r) => !localProxyRoots.has(r) && !localVarRoots.has(r))
  )

  // An imported path this file does not watch is still read through the proxy:
  // a `$:` in another mounted component arms it for every reader (`FJS-D2391`).
  // Handles and external signals carry their own reactivity, a component import
  // is no store, and `plainOnly` leaves a class instance or a function alone.
  const scope = templateScope(ctx)
  // Only a root some read is armed through: the accessor rewrites every use of
  // the name, so a proxy for an import used only as a function or a method's
  // receiver (`toasts.push(t)`) would be bytes that track nothing.
  const armed = new Set()
  const take = (node, sc) => { for (const t of triggersOf(node, sc).triggers.values()) if (t.via === 'import') armed.add(t.root) }
  if (scope && ctx.script?.ast) take(ctx.script.ast, scriptRuleScope(ctx))
  // `const { a } = store` reads `store.a`, which its own text never spells.
  if (scope) for (const v of Object.values(vars)) if (v._syntheticInit && v.kind === 'const' && !v.snapshot) take(scope.initOf(v), scriptRuleScope(ctx))
  if (scope && ctx.DOM) for (const raw of [..._collectTemplateExpressions(ctx.DOM.body), ..._boundValues(ctx.DOM.body)]) { const n = parseExpression(raw); if (n) take(n, scope) }
  const memberRoot = (r) => armed.has(r)
  const readProxyRoots = new Set([...(scope?.readable ?? [])]
    .filter((r) => scope.kindOf(r) === 'import' && !proxyRoots.has(r) && !scope.handles.has(r) && memberRoot(r)))

  return { importedNames, watchedPaths, localProxyRoots, localVarRoots, importProxyRoots, readProxyRoots }
}

/** Phase of emitScript: static proxies over imported stores. */
function emitImportedWatchProxies(ctx, { importProxyRoots, readProxyRoots }) {
  const { module: mod } = ctx

  // Imported store proxies — static, set up once
  const flaggedServer = ctx.config?.hydratable && TARGETS[ctx.config.target]?.mode === 'string'
  importProxyRoots.forEach((root) => {
    mod.head.push(xNode.raw(`const $$proxy_${root} = $$runtime.watchProxy(${root});`))
    if (flaggedServer) mod.head.push(xNode.raw(`$$host.watched(${root});`))
    ctx.accessors[root] = `$$proxy_${root}`
  })
  readProxyRoots.forEach((root) => {
    mod.head.push(xNode.raw(`const $$proxy_${root} = $$runtime.watchProxy(${root}, 1);`))
    ctx.accessors[root] = `$$proxy_${root}`
  })
  ctx.watchedStores = flaggedServer ? [...importProxyRoots] : []
}

/** Phase of emitScript: warn on a path watch a whole-object watch subsumes. */
function warnRedundantWatchPaths(ctx) {
  const { watchPaths } = ctx.analysis

  // Warn about redundant path watches: if $: obj is declared alongside $: obj.prop,
  // the property watch is completely subsumed and can be removed.
  // Group declared paths by root and check for root+child conflicts.
  const declaredByRoot = {}  // root → Set of dotPaths
  watchPaths.forEach((p) => {
    const norm = p.path.replace(/\?\./g, '.')
    const dotIdx = norm.indexOf('.')
    const root    = dotIdx >= 0 ? norm.slice(0, dotIdx) : norm
    const dotPath = dotIdx >= 0 ? norm.slice(dotIdx + 1) : ''
    if (!declaredByRoot[root]) declaredByRoot[root] = new Set()
    declaredByRoot[root].add(dotPath)
  })
  for (const [root, paths] of Object.entries(declaredByRoot)) {
    if (paths.has('')) {
      // Whole-object watch declared. Any specific dotPath is redundant.
      const redundant = [...paths].filter(p => p !== '')
      redundant.forEach(dotPath => {
        ctx.analysis.warnings.push(
          `'$: ${root}.${dotPath}' is redundant because '$: ${root}' already watches the entire object. ` +
          `Remove '$: ${root}.${dotPath}'.`
        )
      })
    }
  }
}

/** Phase of emitScript: one `watchPath` signal per watched path on an imported store. */
function emitWatchPathSignals(ctx, { importProxyRoots, watchedPaths }) {
  const { module: mod } = ctx

  // Every `$$watch_*` this component declares, in the one spelling both
  // emitters build by hand. A reference to a name absent from this set is a
  // module that PARSES and throws a ReferenceError from inside createEffect on
  // mount, which no parse check can see (`FJS-599`) — so a dep that resolved to
  // one is reported at compile time instead of being written out.
  const declaredWatchSigs = new Set(watchedPaths.map(watchSigName))
  const requireWatchSig = (sigVar, dep) => {
    if (declaredWatchSigs.has(sigVar)) return sigVar
    ctx.analysis.errors.push(
      `'$: ${dep}' resolves to a watch signal this component does not declare (${sigVar}). ` +
      `This is a compiler bug — please report it with the component that produced it.`
    )
    return null
  }

  // One watchPath signal per unique (root, dotPath) pair.
  const watchSigVars = []
  const seenPaths = new Set()

  watchedPaths.forEach((rawPath) => {
    const { root, dotPath } = splitWatchPath(rawPath)
    const key = `${root}::${dotPath}`
    if (seenPaths.has(key)) return
    seenPaths.add(key)

    const sigVar = watchSigName(rawPath)

    if (importProxyRoots.has(root)) {
      // Static proxy — watchPath against the import directly.
      // For whole-object watches (dotPath === '') also capture the write function
      // so self-assignment `root = root` can be rewritten to force a refresh.
      if (dotPath === '') {
        const fireVar = `$$fire_${root}`
        mod.head.push(xNode.raw(`const [${sigVar}, ${fireVar}] = $$runtime.watchPath(${root}, '${dotPath}', '${root}');`))
        ctx.proxyFireFns = ctx.proxyFireFns || {}
        ctx.proxyFireFns[root] = fireVar
      } else {
        mod.head.push(xNode.raw(`const [${sigVar}] = $$runtime.watchPath(${root}, '${dotPath}', '${root}');`))
      }
      watchSigVars.push(sigVar)
    }
    // Local let roots handled below after signal emission (step 5 runs first for locals,
    // but we collect the path metadata here so step 5 can emit the re-proxy logic).
  })

  if (watchSigVars.length) {
    mod.head.push(
      xNode.raw(
        `$$runtime.createEffect(() => { ${watchSigVars.map((s) => `${s}();`).join(' ')} });`
      )
    )
  }

  return { requireWatchSig, watchSigVars }
}

/** Phase of emitScript: path metadata for local `let` and `const` roots. */
function collectLocalProxyPaths(ctx, { watchedPaths, localProxyRoots, localVarRoots }) {
  // For local let roots: register path metadata so step 5 can emit re-proxy logic
  // after the signal is created.
  const localProxyPaths = {}   // root → [{ dotPath, sigVar }]
  watchedPaths.forEach((rawPath) => {
    const { root, dotPath } = splitWatchPath(rawPath)
    if (!localProxyRoots.has(root)) return
    const key = `${root}::${dotPath}`
    if (!localProxyPaths[root]) localProxyPaths[root] = []
    if (!localProxyPaths[root].find((e) => e.key === key)) {
      const sigVar = watchSigName(rawPath)
      localProxyPaths[root].push({ key, dotPath, sigVar })
    }
  })

  // For local const/var roots: collect paths so we can emit proxy setup
  // in mod.code after the variable declaration (avoids TDZ crash).
  const localVarProxyPaths = {}  // root → [{ dotPath, sigVar, fireVar }]
  watchedPaths.forEach((rawPath) => {
    const { root, dotPath } = splitWatchPath(rawPath)
    if (!localVarRoots.has(root)) return
    const key = `${root}::${dotPath}`
    if (!localVarProxyPaths[root]) localVarProxyPaths[root] = []
    if (!localVarProxyPaths[root].find((e) => e.key === key)) {
      const sigVar  = watchSigName(rawPath)
      const fireVar = dotPath ? null : `$$fire_${root}`
      localVarProxyPaths[root].push({ key, dotPath, sigVar, fireVar })
    }
  })

  // Expose localProxyPaths on ctx so step 5 can consume it
  ctx.localProxyPaths = localProxyPaths
  // Expose localVarProxyPaths on ctx so step 5 can emit proxy setup after const/var decls
  ctx.localVarProxyPaths = localVarProxyPaths
}

/** A signal-backed root with `$:` path watches — a local `let` or a prop. */
function emitLocalWatchProxy(ctx, v, sigR, out) {
  // Option B — local let with $: path watches.
  // Create standalone signals per path (keyed to variable, not object).
  // localWatchProxy calls readFn() on property access (subscribing the
  // current effect) and fireFn() on mutation (notifying subscribers).
  // When the signal is replaced, re-proxy the new object with the SAME
  // signal pairs so existing subscriptions stay live.
  const paths = ctx.localProxyPaths?.[v.name]
  if (!paths?.length) return
  // Standalone signal per watched path — always-notify equality
  const pathDecls = paths.map(({ sigVar, dotPath }) =>
    `const ${sigVar} = $$runtime.track(undefined, void 0, void 0, true);\nconst $fire_${v.name}_${sigVar} = () => $$runtime.set(${sigVar}, undefined);`
  ).join('\n')
  out.push(xNode.raw(pathDecls))

  // signalMap: dotPath → [readFn, fireFn]
  const signalMapEntries = paths.map(({ sigVar, dotPath }) =>
    `'${dotPath}': [${sigVar}, $fire_${v.name}_${sigVar}]`
  ).join(', ')

  // A memo, not a `let` an effect reassigns: a read of the bare name — a prop
  // pushed to a child, `{draft}` — touches no path signal, so under a `let`
  // it subscribed to nothing and kept the object from before a reassignment.
  // The child then wrote that stale object back through `bind:` (`FJS-2093`).
  out.push(xNode.raw(
    `const $$proxy_${v.name} = $$runtime.createMemo(() => $$runtime.localWatchProxy($$runtime.get(${sigR}), { ${signalMapEntries} }));`
  ))
  ctx.accessors[v.name] = `$$proxy_${v.name}()`

  // Register the whole-object fire fn so rewriteAssignments can rewrite
  // self-assignments (`connectedArr = connectedArr`) inside watch+handler
  // bodies and regular functions the same way.
  const wholePath = paths.find(({ dotPath }) => dotPath === '')
  if (wholePath) {
    ctx.proxyFireFns = ctx.proxyFireFns || {}
    ctx.proxyFireFns[v.name] = `$fire_${v.name}_${wholePath.sigVar}`
  }

  // A reassignment is a change at every watched path. A watch group holds the
  // path signal alone and reads no proxy, so it hears it only from here. Made
  // after the script's own statements, and quiet the first time: a prop's
  // default or a top-level reassignment is not a change, and firing for one ran
  // each handler at mount.
  const fireCalls = paths.map(({ sigVar }) =>
    `$fire_${v.name}_${sigVar}();`
  ).join(' ')
  ;(ctx.proxyRefires ??= []).push(xNode.raw(
    `let $$first_${v.name} = true;\n$$runtime.createEffect(() => { $$proxy_${v.name}(); if ($$first_${v.name}) { $$first_${v.name} = false; return; } ${fireCalls} });`
  ))
}

/** The `$:` path watches on a name that holds no signal: a static `const`, or an `export var` prop. */
function emitVarWatchProxy(ctx, v, out) {
  const varPaths = ctx.localVarProxyPaths && Object.hasOwn(ctx.localVarProxyPaths, v.name) ? ctx.localVarProxyPaths[v.name] : null
  if (varPaths?.length) {
    out.push(xNode.raw(`const $$proxy_${v.name} = $$runtime.watchProxy(${v.name});`))
    ctx.accessors[v.name] = `$$proxy_${v.name}`
    varPaths.forEach(({ sigVar, fireVar, dotPath }) => {
      if (fireVar) {
        out.push(xNode.raw(`const [${sigVar}, ${fireVar}] = $$runtime.watchPath(${v.name}, '${dotPath}', '${v.name}');`))
      } else {
        out.push(xNode.raw(`const [${sigVar}] = $$runtime.watchPath(${v.name}, '${dotPath}', '${v.name}');`))
      }
    })
    const sigVars = varPaths.map(({ sigVar }) => sigVar)
    out.push(xNode.raw(
      `$$runtime.createEffect(() => { ${sigVars.map(s => `${s}();`).join(' ')} });`
    ))
  }
}

/** Phase of emitScript: props: `export let`, `export const`, `export var`. */
function emitProps(ctx) {
  const { vars } = ctx.analysis
  const { module: mod } = ctx

  // ── 3. Props (export let) — reactive, two-way bindable ────────────────────
  // Props are declared in mod.head so they're available for dependency sorting.
  // However, if a prop's default expression references reactive vars (signals,
  // memos) those don't exist yet at mod.head time — they're emitted in mod.code.
  // Solution: declare the signal with the parent value (or undefined) in head,
  // then apply the default lazily in code via untrack() after all vars exist.
  const props = Object.values(vars).filter((v) => v.isProp && v.kind === 'let')
  // Collect deferred defaults keyed by var name — emitted in step 5 after topoSort
  // A prop's fallback is emitted into the head, which runs before any of the
  // script's own declarations, plain `const` and `let` included. A fallback
  // that names one of them therefore
  // reads a binding in its temporal dead zone, and the component throws
  // `ReferenceError` at mount naming neither the prop nor the file — so it is
  // applied in step 5b instead, once every declaration exists.
  // A class is one of them, an `export` written further down is another, and a
  // function the fallback calls reads what its own body names.
  const functions = new Map(), classes = new Set()
  for (const stmt of ctx.script.ast.body) {
    const node = stmt.declaration ?? stmt
    if (node.type === 'FunctionDeclaration') functions.set(node.id?.name, node)
    if (node.type === 'ClassDeclaration') classes.add(node.id?.name)
  }
  const readsUnready = (node, v, seen) => {
    const called = calledNames(node)
    return [...collectRefs(node)].some((r) => {
      if (ctx.analysis.reactiveNames?.includes(r) || classes.has(r)) return true
      if (vars[r]) return !vars[r].isProp || (v.kind !== 'var' && r !== v.name && !ctx.accessors[r])
      if (!called.has(r) || !functions.has(r) || seen.has(r)) return false
      return readsUnready(functions.get(r), v, seen.add(r))
    })
  }
  const defaultNeedsDeferring = (v) => !!v.initRaw && !!v.initNode && readsUnready(v.initNode, v, new Set())

  const deferredPropDefaults = {}

  props.forEach((v) => {
    const sigR = `$$sig_${v.name}`,
      sigW = `$$set_${v.name}`

    const hasReactiveDeps = defaultNeedsDeferring(v)

    if (!hasReactiveDeps) {
      // Simple default — safe to inline in head.
      const defaultExpr = v.initRaw ? rewriteExpr(v.initRaw, ctx.accessors) : 'undefined'
      mod.head.push(
        xNode.raw(
          `const ${sigR} = $$runtime.track($$option.props?.${v.name} !== undefined ? $$option.props.${v.name} : ${wrapSequence(defaultExpr, v.initNode)});\nconst ${sigW} = (v) => $$runtime.set(${sigR}, v);`
        )
      )
    } else {
      // Reactive default — declare signal with parent value (or undefined) in head.
      // The deferred default is pushed in step 5 after all vars/memos are emitted.
      mod.head.push(
        xNode.raw(
          `const ${sigR} = $$runtime.track($$option.props?.${v.name});\nconst ${sigW} = (v) => $$runtime.set(${sigR}, v);`
        )
      )
      deferredPropDefaults[v.name] = { sigR, sigW, initRaw: v.initRaw, initNode: v.initNode }
    }

    // Register with the component instance so $push/$apply work end-to-end.
    // The fallback is what a later `undefined` from the parent resolves to; a
    // default that reads the script's own declarations is registered in step 5b.
    const fallback = v.initRaw && !hasReactiveDeps
      ? `, () => (${rewriteExpr(v.initRaw, ctx.accessors)})`
      : ''
    // `.pushed` is what the parent sent at mount. Without it the parent's first
    // push, made right after this script ran, wrote the same value back over
    // whatever the script had assigned to the prop.
    mod.head.push(xNode.raw(`$$runtime.makeExternalProperty('${v.name}', ${sigR}, ${sigW}${fallback}).pushed = $$option.props?.${v.name};`))
    if (ctx.config?.dev) {
      mod.head.push(xNode.raw(`$$runtime.__dev?.r(${sigR}, '${v.name}', 'prop');`))
    }
    ctx.accessors[v.name] = `$$runtime.get(${sigR})`
    ctx.setters[v.name] = sigW
    emitLocalWatchProxy(ctx, v, sigR, mod.head)
  })

  // export const props — what `export let` compiles to, minus the setter
  // (FJS-D209). The signal is what makes a later value from the parent reach the
  // child: a plain const froze the prop at mount, so a parent that re-rendered
  // showed a stale child with nothing reporting it. Immutable describes the
  // CHILD — a write here is refused at compile time, and through `bind:this` at
  // runtime, because `componentApi` hands the parent `prop.set`.
  const constProps = Object.values(vars).filter((v) => v.isProp && v.kind === 'const')
  constProps.forEach((v) => {
    const sigR = `$$sig_${v.name}`
    // A deferred fallback is written straight into the signal rather than
    // through a `$$set_` binding: FJS-D209 is that the child has no setter,
    // and one declared here for the compiler's own use is one the child can
    // spell. `export let` reuses its setter and needs no second mechanism.
    if (defaultNeedsDeferring(v)) {
      mod.head.push(
        xNode.raw(
          `const ${sigR} = $$runtime.track($$option.props?.${v.name});`
        )
      )
      deferredPropDefaults[v.name] = { sigR, sigW: null, initRaw: v.initRaw, initNode: v.initNode }
    } else {
    const defaultExpr = v.initRaw ? rewriteExpr(v.initRaw, ctx.accessors) : 'undefined'
    mod.head.push(
      xNode.raw(
        `const ${sigR} = $$runtime.track($$option.props?.${v.name} !== undefined ? $$option.props.${v.name} : ${wrapSequence(defaultExpr, v.initNode)});`
      )
    )
    }
    const fallback = v.initRaw && !defaultNeedsDeferring(v)
      ? `, () => (${rewriteExpr(v.initRaw, ctx.accessors)})`
      : ''
    mod.head.push(
      xNode.raw(
        `$$runtime.makeExternalProperty('${v.name}', ${sigR}, () => { throw new Error("[Mesa] '${v.name}' is declared \`export const\` — a read-only prop (RULE 56)."); }${fallback}).readOnly = true;`
      )
    )
    if (ctx.config?.dev) {
      mod.head.push(xNode.raw(`$$runtime.__dev?.r(${sigR}, '${v.name}', 'prop');`))
    }
    ctx.accessors[v.name] = `$$runtime.get(${sigR})`
    emitLocalWatchProxy(ctx, v, sigR, mod.head)
  })
  declareReadonlyProps(ctx.accessors, constProps.map((v) => v.name))

  // export var props — snapshot at mount, frozen thereafter, no signal.
  Object.values(vars)
    .filter((v) => v.isProp && v.kind === 'var')
    .forEach((v) => {
      if (defaultNeedsDeferring(v)) {
        // Snapshot still means snapshot: step 5b runs before any effect, so the
        // value taken is the one the declarations were initialized with.
        mod.head.push(
          xNode.raw(`let ${v.name} = $$option.props?.${v.name};`)
        )
        deferredPropDefaults[v.name] = { varName: v.name, initRaw: v.initRaw, initNode: v.initNode }
      } else {
      mod.head.push(
        xNode.raw(
          `let ${v.name} = $$option.props?.${v.name} !== undefined ? $$option.props.${
            v.name
          } : (${v.initRaw ?? 'undefined'});`
        )
      )
      emitVarWatchProxy(ctx, v, mod.head)
      }
    })

  return deferredPropDefaults
}

/** Phase of emitScript: the `$$async` container and per-function call state. */
function emitAsyncContainer(ctx) {
  const { vars } = ctx.analysis
  const { module: mod } = ctx

  // ── 4. $$async container ───────────────────────────────────────────────────
  const asyncVars = Object.values(vars).filter((v) => v.isAsync)
  const asyncFns = ctx.analysis.asyncFns || new Map()
  if (asyncVars.length || asyncFns.size) {
    mod.code.push(xNode.raw(`const $$async = {};`))
    // `$.async` is a plain property read like `$.props`, so it is reachable
    // from a template expression, which the script-side rewrite never sees.
    // Assigned here rather than with the rest of `$` because `$$async` is
    // declared in this block, which the head has already run past.
    if (ctx.inuse.$mesa) mod.code.push(xNode.raw(`$.async = $$async;`))
    if (ctx.inuse.$sugar_async) mod.code.push(xNode.raw(`const $async = $$async;`))
    // A function's state exists before the function can be called, so it is
    // declared here rather than beside the declaration, which is hoisted.
    for (const [name, { handled }] of asyncFns) {
      mod.code.push(xNode.raw(`const $$async_${name} = $$runtime.makeCallState(${handled ? 'true' : ''});`))
      mod.code.push(xNode.raw(`$$async.${name} = $$async_${name};`))
    }
  }

  return asyncFns
}

/** Phase of emitScript: declarations sorted into emit order. */
function sortDeclarations(ctx) {
  const { vars } = ctx.analysis
  const ast = ctx.script.ast

  // ── 5. Variables (topologically sorted, props already emitted) ────────────
  //
  // Class declarations are sorted here WITH the variables. A `class` binding
  // does not hoist, so a declaration left with the trailing statements — after
  // every declaration, whatever the source said — makes `const c = new C()`
  // throw `Cannot access 'C' before initialization` on the first mount, with
  // nothing said at compile time (`FJS-846`). What a class depends on is only
  // what is evaluated when the declaration RUNS: the superclass, computed keys
  // and the static half. A method body is deferred and orders nothing.
  const nonPropVars = Object.values(vars).filter((v) => !v.isProp)
  const classDecls = ast.body
    .filter((n) => n.type === 'ClassDeclaration' && n.id?.name)
    .map((n) => ({ name: n.id.name, deps: [...classDeclTimeRefs(n)], classNode: n }))
  const classNames = new Set(classDecls.map((c) => c.name))
  const emittedClassStarts = new Set(classDecls.map((c) => c.classNode.start))

  // Ordering-only edges. `v.deps` carries the REACTIVE names a memo subscribes
  // to and is read as such further down, so a class name may not be added to
  // it — the extra map is handed to the sort and goes no further.
  const classEdges = new Map()
  if (classNames.size) {
    for (const c of classDecls) classEdges.set(c.name, c.deps)
    for (const v of nonPropVars) {
      const refs = v.initNode ? collectRefs(v.initNode) : new Set()
      const named = [...refs].filter((r) => classNames.has(r))
      // A function reads the class when it is called, so declaring it needs none.
      if (named.length && isFunctionNode(v.initNode)) v.classRefs = named
      else if (named.length) classEdges.set(v.name, named)
    }
  }

  const sorted = topoSort([...nonPropVars, ...classDecls], classEdges)

  // A class and a declaration that need each other cannot both come first, so
  // the sort picks one and the loser throws at mount. Say which two.
  if (classNames.size) {
    const declared = new Set(sorted.map((e) => e.name))
    const seen = new Set()
    for (const entry of sorted) {
      for (const dep of classEdges.get(entry.name) || []) {
        if (declared.has(dep) && !seen.has(dep)) {
          ctx.analysis.errors.push(
            `'${entry.name}' is evaluated before '${dep}', which it needs — a class declaration ` +
            `and a declaration that uses it depend on each other, and one of them has to run first. ` +
            `Move what '${dep}' needs out of the declaration, or into a function body, where it is ` +
            `read when it is called rather than when the component mounts.`
          )
        }
      }
      seen.add(entry.name)
    }
  }

  return { sorted, classEdges, emittedClassStarts }
}

/**
 * Every awaited const `name` reads, directly or through derived values, in
 * discovery order. The walk stops at an awaited const: its own upstream is
 * its own list, and a load gated on it is gated on that too.
 */
function asyncUpstream(vars, name) {
  const found = new Set(), seen = new Set([name])
  const walk = (n) => {
    for (const dep of vars[n]?.deps ?? []) {
      if (seen.has(dep)) continue
      seen.add(dep)
      if (vars[dep]?.isAsync) found.add(dep)
      else walk(dep)
    }
  }
  walk(name)
  return [...found]
}

/** Phase of emitScript: each declaration buffered as its own bucket of code. */
function emitDeclarations(ctx, sorted) {
  // A class goes last: its method bodies may name any variable here, and a name
  // is rewritten by the accessor its declaration registers. Where the class is
  // PLACED is `emitStatements`'s, by source position.
  sorted = [...sorted.filter((v) => !v.classNode), ...sorted.filter((v) => v.classNode)]
  const { vars } = ctx.analysis
  const { module: mod, script } = ctx
  const raw = script.source

  // Each declaration's code is BUFFERED rather than pushed, so it can be placed
  // at the position the author wrote it (`FJS-846`). The loop itself still runs
  // in topological order and is otherwise untouched: accessor registration,
  // proxy setup and `deferredPropDefaults` all happen in exactly the order they
  // did. What moves is where the emitted lines land.
  const declBuckets = new Map()
  const _realCode = mod.code
  sorted.forEach((v) => {
    const _bucket = []
    mod.code = _bucket
    // The body below is NOT re-indented under this `try`. Re-indenting two
    // hundred lines to wrap them would bury the change that matters in a diff
    // nobody can read.
    try {
    if (v.classNode) {
      const src = raw.slice(v.classNode.start, v.classNode.end)
      mod.code.push(xNode.raw(
        rewriteExpr(rewriteAssignments(src, v.classNode, ctx), ctx.accessors)
      ))
      return
    }
    const init = v.initRaw ?? 'undefined'

    if (v.kind === 'var') {
      // Non-reactive sampler — read reactive values at init time without subscribing.
      // Special case: var name = $context.key — snapshot the context value at mount.
      if (v.isContextConsume) {
        mod.code.push(xNode.raw(
          `let ${v.name} = $$runtime.untrack(() => { const $$g = $$ctxRead('${v.contextKey}'); return $$g ? $$g() : undefined; });`
        ))
        // Not reactive — no accessor entry
      } else {
        // rewriteAssignments first, as the derived-const branch does: `var tick =
        // setInterval(() => { now = Date.now() })` otherwise wrote to a getter
        // call, and the module failed to parse (`FJS-1062`, whose warning is
        // what sends a reader here).
        const rewrittenInit = rewriteExpr(
          v.initNode ? rewriteAssignments(init, v.initNode, ctx) : init,
          ctx.accessors
        )
        mod.code.push(xNode.raw(`let ${v.name} = $$runtime.untrack(() => (${rewrittenInit}));`))
      }
      // var stays as a plain variable — no accessor entry needed.
    } else if (v.name === ctx.analysis.mountedVar) {
      // $$mounted(fn) return value — plain const Promise, never reactive.
      // Apply assignment rewrite so `user = x` inside the async fn becomes `$$set_user(x)`.
      const rewritten = rewriteExpr(rewriteAssignments(init, v.initNode, ctx), ctx.accessors)
      mod.code.push(xNode.raw(`const ${v.name} = ${rewritten};`))
      // No accessor — this is a Promise, not a signal. mountedBlock reads it directly.
    } else if (v.kind === 'const' && v.isContextConsume) {
      // const name = $context.key — read-only derived from context.
      //
      // The LOOKUP is hoisted out of the derived on purpose. `contextRead`
      // walks a stack that only exists while a component is being constructed
      // (between push_component and pop_component). A derived recomputes later,
      // from an effect, when that stack is empty — so a lookup inside the body
      // resolved on the first read and returned null on every one after it, and
      // the value went `undefined` the moment the provider changed. Reactivity
      // is unaffected: it comes from CALLING the getter inside the derived, and
      // the key a component resolves to cannot change for its lifetime.
      mod.code.push(xNode.raw(
        `const $$ctxg_${v.name} = $$ctxRead('${v.contextKey}');\n` +
        `const ${v.name} = $$runtime.trackDerived(() => ($$ctxg_${v.name} ? $$ctxg_${v.name}() : undefined));`
      ))
      if (ctx.config?.dev) mod.code.push(xNode.raw(`$$runtime.__dev?.r(${v.name}, '${v.name}', 'derived-context');`))
      ctx.accessors[v.name] = `$$runtime.get(${v.name})`
    } else if (v.kind === 'const' && v.isAsync) {
      // Every awaited const is one `asyncDerived`, with or without deps, so a
      // load nothing re-runs still has abort, latest-wins and `refresh`; a
      // second emit for it had none of them (`FJS-D2062`).
      const sigR = `$$sig_${v.name}`,
        sigW = `$$set_${v.name}`
      mod.code.push(xNode.raw(`const ${sigR} = $$runtime.track(undefined);\nconst ${sigW} = (v) => $$runtime.set(${sigR}, v);`))
      ctx.accessors[v.name] = `$$runtime.get(${sigR})`
      const stateVar = `$$async_${v.name}`
      const upstream = asyncUpstream(vars, v.name).map((dep) => `$$async_${dep}`)
      // A load nothing shows failing carries its name, which the runtime prints when it rejects.
      const stateArgs = ctx.analysis.unshownAsync?.has(v.name)
        ? `[${upstream.join(', ')}], '${v.name}'${ctx.analysis.dependentShownAsync?.has(v.name) ? ', true' : ''}`
        : upstream.length ? `[${upstream.join(', ')}]` : ''
      mod.code.push(xNode.raw(`const ${stateVar} = $$runtime.makeAsyncState(${stateArgs});`))
      mod.code.push(xNode.raw(`$$async.${v.name} = ${stateVar};`))
      // Dep array: signal function references (strip trailing () to get the fn).
      // A derived const with no nameable dep (a local call) passes `[]` and is
      // tracked at runtime; `null` is a load with nothing to watch, which an
      // effect would re-run on any signal its loader happens to read.
      // A path on an import nothing here watches, and an external signal, are
      // in no `deps`: with `null` in their place the load never ran again.
      const argNode = v.initNode?.type === 'AwaitExpression' ? v.initNode.argument : v.initNode
      const argScope = argNode && scriptRuleScope(ctx)
      const paths = !argScope || (v.isDerived && !v.deps.length) ? []
        : [...triggersOf(argNode, argScope).triggers.values()].filter((t) => t.via === 'import' || argScope.kindOf(t.root) === 'signal')
      const watched = v.isDerived || paths.length > 0
      const depFns = [...v.deps
        .map((dep) => {
          const acc = ctx.accessors[dep]
          if (!acc) return `() => ${dep}`
          // memo/computed: acc ends with '()' → strip to get the fn reference
          if (acc.endsWith('()')) return acc.slice(0, -2)
          // signal getter: e.g. '$$runtime.get($$sig_x)' → wrap in arrow fn
          return `() => ${acc}`
        }), ...paths.map((t) => `() => ${rewriteExpr(pathRead(t.path), ctx.accessors)}`)]
        .join(', ')
      // Use the await argument (not the full await expr) so rewriteExpr can parse it.
      const argRaw =
        v.initNode?.type === 'AwaitExpression'
          ? raw.slice(v.initNode.argument.start, v.initNode.argument.end)
          : init
      const rewrittenArg = rewriteExpr(argNode ? rewriteAssignments(argRaw, argNode, ctx) : argRaw, ctx.accessors)
      // Under the flag the server records the value and the client starts from
      // it. A load whose deps are tracked only by running it is left to run.
      const flagged = ctx.config?.hydratable && v.initNode && (!v.isDerived || v.deps.length)
      const key = flagged ? `'$${bindingKey(v.initNode.start)}'` : null
      const serverFlagged = flagged && TARGETS[ctx.config.target]?.mode === 'string'
      const seed = flagged && !TARGETS[ctx.config.target]
        ? `, $$runtime.hydAsync(__anchor, ${key}, ${JSON.stringify({ file: ctx.config.filename ? String(ctx.config.filename).split('/').pop() : 'component', ...(ctx.config.dev ? { dev: true } : {}) })})`
        : ''
      mod.code.push(
        xNode.raw(
          `$$runtime.asyncDerived(() => ${stateVar}, async ($$signal) => (${rewrittenArg}), ${watched ? `[${depFns}]` : 'null'}, ${sigW}, '${v.name}'${seed});`
        )
      )
      if (serverFlagged) mod.code.push(xNode.raw(`$$host.asyncState(__anchor, ${key}, ${stateVar}, () => $$runtime.get(${sigR}));`))
      if (ctx.config?.dev) mod.code.push(xNode.raw(`$$runtime.__dev?.r(${sigR}, '${v.name}', '${watched ? 'async-derived' : 'async'}');`))
    } else if (v.kind === 'const' && v.isDerived) {
      // Derived const — createMemo so it recomputes lazily when any dep changes.
      // rewriteAssignments FIRST, for the same reason the $: emitter below does
      // it: a const holding a function that writes to a top-level `let` —
      // `const bump = () => { n = n + 1 }`, the most ordinary handler there is —
      // otherwise compiled to `$$runtime.get($$sig_n) = …`. That is not valid
      // JavaScript, so the module threw on load, and analysis.errors was empty.
      // initNode is absent for a synthesized declarator (a destructured pattern
      // expanded into flat vars), and rewriteAssignments needs a real node to
      // take its source offset from.
      // The binding's own name inside the initializer is the memo handle, so a
      // callback reaching back at it reads through the memo like every other
      // read does (`FJS-1064`). A read outside a callback was refused above.
      // It re-derives on the triggers written in it, never on what a call's
      // body reads (`FJS-D2372`), spelled as a template binding is. A name the
      // initializer reads only once it is done does not exist yet to be tracked.
      const src = v.initNode ? rewriteAssignments(init, v.initNode, ctx) : init
      const acc = { ...ctx.accessors, [v.name]: `$$runtime.get(${v.name})`, ...patternAccessors(ctx, v) }
      const scope = scriptRuleScope(ctx)
      const ruled = scope && ruleBinding(ctx, src, (s) => rewriteExpr(s, acc), { scope, shadow: [v.name, ...(v.patternNames ?? []), ...(v.lateDeps ?? [])], warn: false })
      const rewrittenInit = ruled ? ruled.code : rewriteExpr(src, acc)
      mod.code.push(xNode.raw(`const ${v.name} = $$runtime.trackDerived(() => (${rewrittenInit}));`))
      if (ctx.config?.dev) mod.code.push(xNode.raw(`($$runtime.__devDerived ?? $$runtime.__dev?.r)?.(${v.name}, '${v.name}', 'derived');`))
      ctx.accessors[v.name] = `$$runtime.get(${v.name})`
    } else if (v.kind === 'const') {
      // Static const — no reactive wrapper, emitted as-is.
      if (v.ruleStatic) {
        const once = rewriteExpr(v.initNode ? rewriteAssignments(init, v.initNode, ctx) : init, { ...ctx.accessors, ...patternAccessors(ctx, v) })
        mod.code.push(xNode.raw(`const ${v.name} = $$runtime.untrack(() => (${once}));`))
      } else {
        const own = patternAccessors(ctx, v)
        mod.code.push(xNode.raw(`const ${v.name} = ${own ? rewriteExpr(init, { ...ctx.accessors, ...own }) : wrapSequence(init, v.initNode)};`))
      }
      if (ctx.config?.dev && v.destructured) {
        mod.code.push(xNode.raw(
          `$$runtime.warnDestructuredAccessors(${v.name}, ${JSON.stringify(v.destructured.keys)}, ${JSON.stringify(v.destructured.site)});`
        ))
      }
      // No accessor entry — template references the plain name directly.

      // If this const has $: path watches, emit the proxy setup HERE (after the
      // declaration) to avoid TDZ crash. These are simple static proxies — no
      // re-proxy effect needed since const can't be reassigned.
      emitVarWatchProxy(ctx, v, mod.code)
    } else if (v.kind === 'let') {
      const sigR = `$$sig_${v.name}`,
        sigW = `$$set_${v.name}`

      if (v.isContextConsume) {
        // let name = $context.key — writable derived seeded from context.
        // Re-derives when the provider's signal changes, but can be locally
        // overridden. The lookup is hoisted for the reason in the const branch.
        mod.code.push(xNode.raw(
          `const $$ctxg_${v.name} = $$ctxRead('${v.contextKey}');\n` +
          `const ${sigR} = $$runtime.trackDerived(() => ($$ctxg_${v.name} ? $$ctxg_${v.name}() : undefined));\nconst ${sigW} = (v) => $$runtime.set(${sigR}, v);`
        ))
        if (ctx.config?.dev) mod.code.push(xNode.raw(`$$runtime.__dev?.r(${sigR}, '${v.name}', 'let-context');`))
      } else if (v.isWritableDerived) {
        // $: myVar = expr — writable derived signal.
        // Re-derives when deps change, but can be overridden manually.
        // Uses createWritableSignal so that set() is not a no-op.
        // It re-derives on the names and paths written in its initializer and
        // nothing a helper's body reads (`FJS-D2373`), as a `$: expr` does. A
        // pattern's per-name members carry no node and read their holder.
        const rewrittenInit = rewriteExpr(v.initNode ? rewriteAssignments(init, v.initNode, ctx) : init, ctx.accessors)
        const scope = v.initNode && scriptRuleScope(ctx)
        const derive = scope
          ? `() => { ${[...triggersOf(v.initNode, scope).triggers.values()].map((t) => rewriteExpr(pathRead(t.path), ctx.accessors) + '; ').join('')}return $$runtime.untrack(() => (${rewrittenInit})); }`
          : `() => (${rewrittenInit})`
        mod.code.push(
          xNode.raw(`const [${sigR}, ${sigW}] = $$runtime.createWritableSignal(${derive});`)
        )
        if (ctx.config?.dev) mod.code.push(xNode.raw(`$$runtime.__dev?.r(${sigR}, '${v.name}', 'writable-derived');`))
      } else {
        // Plain let — snapshot at init, independent thereafter. A function in it
        // may write another `let`, as one held by a const may.
        // Its own name is registered first: a callback it hands out may read it.
        ctx.accessors[v.name] = `$$runtime.get(${sigR})`
        ctx.setters[v.name] = sigW
        const rewrittenInit = rewriteExpr(v.initNode ? rewriteAssignments(init, v.initNode, ctx) : init, ctx.accessors)
        mod.code.push(xNode.raw(`const ${sigR} = $$runtime.track(${wrapSequence(rewrittenInit, v.initNode)});\nconst ${sigW} = (v) => $$runtime.set(${sigR}, v);`))
        if (ctx.config?.dev) mod.code.push(xNode.raw(`$$runtime.__dev?.r(${sigR}, '${v.name}', 'let');`))
      }

      ctx.accessors[v.name] = `$$runtime.get(${sigR})`
      ctx.setters[v.name] = sigW

      emitLocalWatchProxy(ctx, v, sigR, mod.code)
    }
    } finally {
      // Both in the `finally`: the class branch RETURNS out of the try, so a
      // `set` after it never ran and every class emitted nothing at all.
      mod.code = _realCode
      declBuckets.set(v, _bucket)
    }
  })

  return declBuckets
}

/** Phase of emitScript: declarations placed at source position, then the remaining statements. */
function emitStatements(ctx, { sorted, classEdges, emittedClassStarts, declBuckets, asyncFns, deferredPropDefaults }) {
  const { module: mod, script } = ctx
  const raw = script.source
  const ast = script.ast

  /**
   * Flush a declaration's buffered code, and whatever it needs, first.
   *
   * The walk below is source order; this is the constraint on top of it. A
   * declaration comes out where the author put it unless something already
   * emitted needs it earlier, in which case the recursion pulls it up — which
   * is the same answer the topological sort gave, applied only where it is
   * actually required rather than to the whole script.
   */
  const _byName = new Map(sorted.map((v) => [v.name, v]))
  const _flushed = new Set()
  const _walked = new Set()
  // An arrow reads its names when it is called, so one that is only declared
  // pulls none of them up. A declaration that uses it may call it at once, and
  // then everything it reads has to exist.
  const flushDecl = (v, called = !isFunctionNode(v?.initNode)) => {
    if (!v || (called ? _walked : _flushed).has(v)) return
    if (called) _walked.add(v)  // before recursing: a cycle is already reported above
    for (const dep of (classEdges.get(v.name) || [])) flushDecl(_byName.get(dep))
    if (called) for (const dep of [...(v.classRefs || []), ...(v.deps || []), ...(v.fnRefs || [])]) flushDecl(_byName.get(dep), true)
    if (_flushed.has(v)) return
    _flushed.add(v)
    for (const n of declBuckets.get(v) || []) mod.code.push(n)
  }
  // Anything with no statement of its own in `ast.body` — a synthetic
  // declaration the compiler built — has no source position to be placed at,
  // so it goes first, in the order the sort gave it.
  const _declaredStarts = new Set(ast.body.map((n) => n.start))
  for (const v of sorted) {
    if (v.classNode ? !_declaredStarts.has(v.classNode.start) : !_declaredStarts.has(v.nodeStart)) {
      flushDecl(v)
    }
  }
  const _declsAt = new Map()
  for (const v of sorted) {
    const at = v.classNode ? v.classNode.start : v.nodeStart
    if (at == null || !_declaredStarts.has(at)) continue
    if (!_declsAt.has(at)) _declsAt.set(at, [])
    _declsAt.get(at).push(v)
  }

  // Function declarations, class declarations, bare expression statements, etc.
  // These are emitted verbatim with assignment rewrites applied so that any
  // `count = x` inside a function body reaches the signal setter.
  //
  // VariableDeclaration nodes are normally skipped here because signals/memos
  // were already emitted in step 5. Exception: nodes that contain destructuring
  // patterns (passthroughDeclStarts) — those were never registered in vars and
  const contextProvideStarts = new Set(
    (ctx.analysis.contextProvides || []).map(p => p.nodeStart)
  )

  // must be emitted verbatim with their init expressions rewritten through
  // ctx.accessors so reactive variables are read through their signal getters.
  const { passthroughDeclStarts } = ctx.analysis
  const defaultPlan = planDeferredPropDefaults(ctx, deferredPropDefaults)
  const flushDefaults = (before) => {
    while (defaultPlan.length && defaultPlan[0].at < before) {
      emitDeferredPropDefaults(ctx, deferredPropDefaults, [defaultPlan.shift().name])
    }
  }
  for (const astNode of ast.body) {
    flushDefaults(astNode.start)
    // The declarations this statement's position owns, and whatever they
    // need. Placed here rather than all together above so that a statement
    // the author wrote FIRST runs first (`FJS-846`).
    for (const _v of _declsAt.get(astNode.start) || []) flushDecl(_v)
    // `export function f() {}` is emitted as `function f() {}` — the keyword has
    // no meaning inside the component function, and skipping the whole statement
    // deleted the declaration along with it (`FJS-087`). What `export` buys is the
    // registerExports() call below, not a different emission.
    const node =
      astNode.type === 'ExportNamedDeclaration' &&
      astNode.declaration?.type === 'FunctionDeclaration'
        ? astNode.declaration
        : astNode
    if (node.type === 'ImportDeclaration') continue // already emitted
    if (node.type === 'ExportNamedDeclaration') continue // props handled above
    if (emittedClassStarts.has(node.start)) continue // emitted with the declarations
    // $: forms were handled above; a plain JavaScript label is ordinary code
    if (node.type === 'LabeledStatement' && node.label.name.startsWith('$')) continue
    // $context.x = expr — converted to $$ctxProvide() calls above, skip raw emit
    if (contextProvideStarts.has(node.start)) continue

    if (node.type === 'VariableDeclaration') {
      // Only emit if this node contains at least one pattern declarator.
      // Regular identifier declarators were already emitted as signals/memos.
      if (!passthroughDeclStarts.has(node.start)) continue

      // Only what `expandPattern` left behind is emitted: a name it registered
      // already has its own declaration, and repeating it is a module that does
      // not parse. Its key stays in the pattern, under a name nothing reads,
      // because a rest element is what the OTHER keys leave.
      const { vars } = ctx.analysis
      const taken = (id) => id?.type === 'Identifier' && vars[id.name]?.nodeStart === node.start
      const parts = []
      for (const d of node.declarations) {
        if (d.id.type === 'Identifier') continue
        const patches = []
        const read = (n) => patches.push({ start: n.start, end: n.end, replacement: rewriteExpr(raw.slice(n.start, n.end), ctx.accessors) })
        const walk = (p, shorthand) => {
          const id = p?.type === 'AssignmentPattern' ? p.left : p
          if (!p) return
          if (taken(id)) {
            patches.push({ start: p.start, end: p.end, replacement: `${shorthand ? `${id.name}: ` : ''}$$taken_${id.name}` })
          } else if (p.type === 'ObjectPattern') {
            for (const prop of p.properties) {
              if (prop.type !== 'Property') continue
              if (prop.computed) read(prop.key)
              walk(prop.value, prop.shorthand)
            }
          } else if (p.type === 'ArrayPattern') {
            for (const el of p.elements) walk(el)
          } else if (p.type === 'AssignmentPattern') {
            read(p.right)
            walk(p.left)
          }
        }
        walk(d.id)
        // An init `patternSource` bound to a temporary is read from it, so the
        // expression runs once (`FJS-2138`); any other goes through the
        // accessors so a reactive variable is read correctly.
        if (d.init) {
          const temp = `$$pattern_${d.init.start}`
          const initSrc = vars[temp] ? temp : raw.slice(d.init.start, d.init.end)
          patches.push({ start: d.init.start, end: d.init.end, replacement: rewriteExpr(initSrc, ctx.accessors) })
        }
        patches.sort((a, b) => b.start - a.start)
        let src = raw.slice(d.start, d.end)
        for (const p of patches) {
          src = src.slice(0, p.start - d.start) + p.replacement + src.slice(p.end - d.start)
        }
        parts.push(src)
      }
      if (parts.length) mod.code.push(xNode.raw(`${node.kind} ${parts.join(', ')};`))
      continue
    }

    const nodeSrc = raw.slice(node.start, node.end)

    // $$inspect(expr1, expr2, ...) or $$inspect(...).with(fn) — top-level call.
    // Transform into a reactive createEffect that reads each arg through its
    // accessor (tracking deps) and passes label + getter array to $$runtime.inspect.
    const _innerInspect = (n) => {
      if (!n || n.type !== 'CallExpression') return null
      if (n.callee?.type === 'Identifier' && n.callee?.name === '$inspect') return { call: n, withFn: null }
      if (n.callee?.type === 'MemberExpression' &&
          n.callee?.property?.name === 'with' &&
          n.callee?.object?.type === 'CallExpression' &&
          n.callee?.object?.callee?.type === 'Identifier' &&
          n.callee?.object?.callee?.name === '$inspect') {
        return { call: n.callee.object, withFn: n.arguments[0] ?? null }
      }
      return null
    }
    const _inspectMatch = node.type === 'ExpressionStatement' ? _innerInspect(node.expression) : null
    if (_inspectMatch) {
      // In production (debug: false), strip $$inspect entirely — emit nothing
      if (ctx.config.debug === false) continue
      const { call: callNode, withFn } = _inspectMatch
      const argSrcs = callNode.arguments.map(a => raw.slice(a.start, a.end))
      const label = argSrcs.join(', ')
      const getters = argSrcs.map(src => {
        const rw = rewriteExpr(src, ctx.accessors)
        return `() => (${rw})`
      }).join(', ')
      // The printer goes in with the call: the runtime prints the mount value
      // before it returns, so one attached to its result misses that value.
      const print = withFn
        ? `, print: ${rewriteExpr(rewriteAssignments(raw.slice(withFn.start, withFn.end), withFn, ctx), ctx.accessors)}`
        : ''
      mod.code.push(xNode.raw(`$inspect({ label: ${JSON.stringify(label)}, getters: [${getters}]${print} });`))
      continue
    }

    // `$.after`/`$.every` (`FJS-D2059`): `ms` and an options literal's `key` and
    // `when` become getters, so the runtime's one effect re-reads them; `fn` is
    // left a value, since the timer calls it rather than tracking it.
    const _timer = declaredTimerCall(node)
    if (_timer) {
      const part = (n) => rewriteExpr(rewriteAssignments(raw.slice(n.start, n.end), n, ctx), ctx.accessors)
      const [msN, fnN, optsN] = _timer.call.arguments
      let opts = ''
      if (optsN?.type === 'ObjectExpression') {
        // Rewritten whole and then taken apart: a method (`when() { … }`) is no
        // expression once it is cut out of the literal.
        const src = `(${part(optsN)})`
        const props = parseExpression(src).properties.map((p) => {
          const text = src.slice(p.start, p.end)
          const name = p.type === 'SpreadElement' || p.computed ? null : (p.key.name ?? p.key.value)
          if (name !== 'key' && name !== 'when') return text
          const value = src.slice(p.value.start, p.value.end)
          if (p.kind === 'get') return `${name}: () => (function ${value})()`
          if (p.method) return `${name}: () => (function ${value})`
          return `${name}: () => (${value})`
        })
        opts = `, { ${props.join(', ')} }`
      } else if (optsN) {
        opts = `, ${part(optsN)}`
      }
      mod.code.push(xNode.raw(`$.${_timer.verb}(() => (${part(msN)}), ${part(fnN)}${opts});`))
      continue
    }

    const rewritten = rewriteExpr(rewriteAssignments(nodeSrc, node, ctx), ctx.accessors)
    // An async function whose `$async` is read gives its name to the wrapper
    // that records each call, so every caller — the template, another
    // function, an export — goes through it without being rewritten. Nothing
    // before the name is touched by the rewrites, so its offset still holds.
    if (node.type === 'FunctionDeclaration' && asyncFns.has(node.id?.name)) {
      const name = node.id.name
      const at = node.id.start - node.start
      mod.code.push(xNode.raw(rewritten.slice(0, at) + '$$fn_' + rewritten.slice(at)))
      mod.code.push(xNode.raw(
        `function ${name}() { return $$async_${name}.run($$fn_${name}, this, arguments); }`
      ))
      continue
    }
    // If the statement contains a *top-level* await (e.g. `x = await fetch(...)`)
    // wrap in an async IIFE so the component function stays synchronous.
    // VariableDeclaration `const x = await y` is already handled separately above.
    //
    // This used to be `/\bawait\b/.test(rewritten)`, which could not tell a
    // top-level await from one nested inside a function body. That meant
    //
    //   async function handleLogin() { await save(); }
    //
    // was wrapped as `(async () => { async function handleLogin() {…} })()`,
    // scoping the declaration inside the IIFE so the template's
    // `onclick={handleLogin}` resolved to nothing —
    // "ReferenceError: handleLogin is not defined" at runtime, with no
    // compile-time warning. Declarations are never top-level awaits, and an
    // await inside a nested function is that function's own business.
    const containsAwait = _hasTopLevelAwait(node)
    if (containsAwait) {
      // Both ends closed: the line above and the next one may leave their `;` to the newline.
      mod.code.push(xNode.raw(`;(async () => { ${rewritten}\n})();`))
    } else {
      // Cut out on its own, the statement cannot see what the next line starts with.
      const open = node.type === 'ExpressionStatement' && rewritten !== nodeSrc && !rewritten.endsWith(';')
      mod.code.push(xNode.raw(open ? rewritten + ';' : rewritten))
    }
  }
  flushDefaults(Infinity)
}

/** Phase of emitScript: the instance API `bind:this` hands the parent. */
function emitInstanceApi(ctx) {
  const { module: mod } = ctx

  // ── The instance API — what `bind:this` on this component hands the parent ──
  // Exported props are already in the prop registry (makeExternalProperty), so
  // only the methods need declaring. One call, after the statements: function
  // declarations hoist, so the order inside the emitted body does not matter.
  const exportedMembers = ctx.analysis.exportedMembers || []
  if (exportedMembers.length) {
    const entries = exportedMembers.map(m => m.name).join(', ')
    mod.code.push(xNode.raw(`$$runtime.registerExports({ ${entries} });`))
  }
}

export function emitScript(ctx) {
  const { imports } = ctx.analysis

  ctx.accessors = {} // varName  →  read expression (may include `()` call suffix)
  ctx.setters = {} // varName  →  signal setter function name

  declareImplicitClass(ctx)
  emitImports(ctx)
  emitExternalSignals(ctx)

  _checkExternalReactivity(ctx, imports)
  _checkUnreadDerived(ctx)
  _checkDerivedAssigned(ctx)
  _checkDerivedWrites(ctx)
  _checkEffectSelfWrites(ctx)
  _checkPropFieldBind(ctx)
  warnUnseenWrites(ctx)

  const watch = planWatchProxies(ctx)
  emitImportedWatchProxies(ctx, watch)
  warnRedundantWatchPaths(ctx)
  const { requireWatchSig } = emitWatchPathSignals(ctx, watch)
  collectLocalProxyPaths(ctx, watch)

  const deferredPropDefaults = emitProps(ctx)
  const asyncFns = emitAsyncContainer(ctx)
  const { sorted, classEdges, emittedClassStarts } = sortDeclarations(ctx)
  const declBuckets = emitDeclarations(ctx, sorted)
  emitStatements(ctx, { sorted, classEdges, emittedClassStarts, declBuckets, asyncFns, deferredPropDefaults })
  emitContextProvides(ctx)
  for (const refire of ctx.proxyRefires ?? []) ctx.module.code.push(refire)
  emitEffects(ctx)
  emitWatchHandlers(ctx, requireWatchSig)
  emitPostCallHooks(ctx)
  emitWatchGroups(ctx, requireWatchSig)
  emitInstanceApi(ctx)

  // The template is compiled after this, against the same map.
  ctx.scriptAccessors = { ...ctx.accessors }
  if (ctx.accessors[READONLY_PROPS]) ctx.accessors[READONLY_PROPS].bound = (name) => templateBinds(ctx, name)
}

/**
 * Does this statement contain an await that belongs to the *enclosing* scope?
 *
 * Walks the AST and stops at any boundary that introduces a new `async`
 * context — function declarations, function expressions, arrow functions,
 * class bodies. An await inside one of those is executed by that function, not
 * by the component body, so it never requires the statement to be wrapped.
 *
 * Returns false for FunctionDeclaration / ClassDeclaration outright: a
 * declaration is a binding, and wrapping it in an IIFE would hide the binding
 * from the rest of the component.
 */
/**
 * A top-level `await` is held by a plain `const`, whose load re-runs and has a
 * `$async` state, or by a statement. Any other declaration put the `await` in
 * the component function, which is not async, so the module did not parse.
 */
function refuseUnheldAwaits(ast) {
  for (const stmt of ast.body) {
    const exported = stmt.type === 'ExportNamedDeclaration'
    const decl = exported ? stmt.declaration : stmt
    if (decl?.type === 'VariableDeclaration' && (exported || decl.kind !== 'const')) {
      const d = decl.declarations.find(_hasTopLevelAwait)
      if (!d) continue
      const spelling = `${exported ? 'export ' : ''}${decl.kind}`
      const name = d.id.type === 'Identifier' ? d.id.name : '{ … }'
      throw locatedAt(d, `'${spelling} ${name}' cannot hold a top-level await (RULE 15). Load it with ` +
        `'const ${name} = await …', which re-runs when what it reads changes. For a value the component ` +
        `also writes, declare 'let x' and assign it on its own line: 'x = await …'.`)
    }
    if (decl?.type === 'LabeledStatement' && decl.label.name === '$' && _hasTopLevelAwait(decl.body)) {
      throw locatedAt(decl, `'$:' cannot await (RULE 15). Load the value with 'const x = await …', which re-runs ` +
        `when what it reads changes, or await inside a handler: '$: dep, async () => { … }'.`)
    }
  }
}

/** An error at a script node; the offset is what `locateThrown` turns into file:line:column. */
function locatedAt(node, message) {
  const err = new Error(message)
  err.pos = node.start
  return err
}

function _hasTopLevelAwait(node) {
  if (!node || typeof node !== 'object') return false
  if (node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') return false

  const BOUNDARY = new Set([
    'FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression', 'ClassBody',
  ])

  let found = false
  ;(function walk(n) {
    if (found || !n || typeof n !== 'object') return
    if (Array.isArray(n)) { for (const c of n) walk(c); return }
    if (typeof n.type !== 'string') return
    if (n.type === 'AwaitExpression' || (n.type === 'ForOfStatement' && n.await)) { found = true; return }
    if (n !== node && BOUNDARY.has(n.type)) return   // new async context — not ours
    for (const key of Object.keys(n)) {
      if (key === 'type' || key === 'start' || key === 'end' || key === 'loc') continue
      walk(n[key])
    }
  })(node)

  return found
}

/**
 * Called after emitScript. Ensures ctx.rewriteExpr is available for any
 * late-binding builder passes that need to rewrite expressions.
 */
export function emitTransforms(ctx) {
  // Provide a convenience wrapper so builder code doesn't have to import
  // the standalone function.
  ctx.rewriteExpr = (expr) => rewriteExpr(expr, ctx.accessors)
}

/** Topological sort by dependency order. Deps before dependents. */
/**
 * What a class declaration reads at the moment the declaration RUNS.
 *
 * The superclass, every computed key, and the static half — a static field's
 * initializer and a static block both run with the declaration. Method bodies
 * and instance field initializers run later, so a name they read cannot order
 * the declaration and is not collected.
 */
function classDeclTimeRefs(node) {
  const refs = new Set()
  const add = (n) => { if (n) for (const r of collectRefs(n)) refs.add(r) }
  add(node.superClass)
  for (const m of node.body?.body || []) {
    if (m.computed) add(m.key)
    if (m.type === 'StaticBlock') { add(m); continue }
    if (m.static && m.type === 'PropertyDefinition') add(m.value)
  }
  refs.delete(node.id?.name)
  return refs
}

function topoSort(vars, extraDeps) {
  // Maps, not objects: a binding may be named `valueOf`, and a plain object
  // answers that lookup with the inherited function.
  const nameMap = new Map(vars.map((v) => [v.name, v]))
  const visited = new Set(),
    result = []
  const visit = (v) => {
    if (visited.has(v.name)) return
    visited.add(v.name)
    const extra = extraDeps?.get(v.name)
    const deps = extra ? [...v.deps, ...extra] : v.deps
    deps.forEach((dep) => {
      if (nameMap.has(dep)) visit(nameMap.get(dep))
    })
    result.push(v)
  }
  vars.forEach(visit)
  return result
}


// ─── DOM traversal: child()/sibling()/pop() ───────────────────────────────────
function _domTraversal(code) {
  // Transform all consecutive blocks of let-declarations that walk the DOM.
  // Matches both the outer component block (after $tplN()) and inner makeBlock
  // callbacks (after ($$parentElement) =>). The pattern is any run of lines
  // of the form:  (spaces)let varName = expr.firstChild/nextSibling...;
  
  // Extract and transform a block of let traversal lines into child()/sibling()/pop()
  function transformDecls(open, decls) {
    const lines = decls.trimEnd().split('\n')
    const out = []
    const descended = new Set()
    let tmpIdx = 0

    for (const line of lines) {
      const indent = line.match(/^(\s*)/)[1]
      const m = line.match(/^\s*let (\S+) = (.+);\s*$/)
      if (!m) { out.push(line); continue }

      const [, name, expr] = m
      const isTextNode = name.startsWith('$$el')

      // Y.firstChild.nextSibling — skip first child, get second
      const chainM = expr.match(/^(\S+)\.firstChild\.nextSibling$/)
      if (chainM) {
        const parent = chainM[1]
        const tmp = '$$_skip' + (tmpIdx++)
        out.push(indent + 'var ' + tmp + ' = $$runtime.child(' + parent + ');')
        descended.add(parent)
        out.push(indent + 'var ' + name + ' = $$runtime.sibling(' + tmp + ');')
        continue
      }

      // Y.firstChild
      const fcM = expr.match(/^(\S+)\.firstChild$/)
      if (fcM) {
        const parent = fcM[1]
        descended.add(parent)
        const flag = isTextNode ? ', true' : ''
        out.push(indent + 'var ' + name + ' = $$runtime.child(' + parent + flag + ');')
        continue
      }

      // Y.nextSibling
      const nsM = expr.match(/^(\S+)\.nextSibling$/)
      if (nsM) {
        const prev = nsM[1]
        if (descended.has(prev)) {
          out.push(indent + '$$runtime.pop(' + prev + ');')
          descended.delete(prev)
        }
        out.push(indent + 'var ' + name + ' = $$runtime.sibling(' + prev + ');')
        continue
      }

      out.push(line)
    }

    return open + out.join('\n') + '\n'
  }

  // Match ALL consecutive let-traversal blocks anywhere in the output
  return code.replace(
    /((?:const \$\$parentElement = \$\$tpl\d+\(\)|\(\$\$parentElement\) =>)[^\n]*\n)((?:\s+let [^;\n]+;\n)+)/g,
    (_, open, decls) => transformDecls(open, decls)
  )
}


// ─── Hydration: adopt the server's nodes by key ──────────────────────────────
// Under the flag, a component root and every block body traverse a cloned
// template only when nothing is being adopted; when `claim()` or `adopting()`
// returns a handle, each keyed variable is the server's node from the marker
// map (`IDEAS/hydration.md` 2.2). A node the code reads with no key would be
// undefined on that path, so the handle refuses it by name and the enclosing
// block, or the page, renders afresh (FJS-D2260). The block calls become their
// adopting forms, which hand an unflagged anchor straight to the block itself.
// A block body's template argument: the hoisted template, or a <mesa:element>'s
// dynamicElement around one. Two groups: the whole argument, and the inner template.
const BLOCK_TEMPLATE = '(\\$\\$tpl\\d+|\\$\\$runtime\\.dynamicElement\\([^\\n]*?, (\\$\\$tpl\\d+)\\))'
// A {:pending} body never runs while its block adopts -- hydAwait shows the
// server's settled branch in its place -- so it stays the unflagged body, set
// aside between these marks; an adopting half there takes keys no page holds.
const FRESH_OPEN = '/*$$fresh{*/', FRESH_CLOSE = '/*}$$fresh*/'
const FRESH_INNERMOST = /\/\*\$\$fresh\{\*\/((?:(?!\/\*\$\$fresh\{\*\/)[\s\S])*?)\/\*\}\$\$fresh\*\//g
const ADOPTING_CALLS = [['ifBlock', 'hydIf'], ['$$eachBlock', 'hydEach'], ['awaitBlock', 'hydAwait'], ['keyBlock', 'hydKey'], ['makeBlock', 'hydBlock'], ['boundaryBlock', 'hydBoundary']]

function _adoptRoots(code, ctx) {
  const fresh = []
  for (let prev; prev !== code;) prev = code, code = code.replace(FRESH_INNERMOST, (_, body) => `/*$$fresh${fresh.push(body) - 1}*/`)
  const byName = new Map()
  for (const { holder, key } of ctx.hydrationVars ?? []) {
    const name = typeof holder.bindName === 'function' ? holder.bindName() : holder.name
    if (name) byName.set(name, key)
  }
  const file = JSON.stringify(ctx.config.filename ? String(ctx.config.filename).split('/').pop() : 'component')
  const uses = (name, body) => body.match(new RegExp('(?<![\\w$])' + name.replace(/\$/g, '\\$') + '(?![\\w$])', 'g')) ?? []
  // The rest of one body, up to the line that closes it: a later body reuses
  // its walk's names, which would read here as unkeyed nodes this one reads.
  // The author's own lines keep their indent, so a handler's `}` can sit just as
  // far left: the closing line is the first one the text before it parses up to.
  const bodyEnd = (str, from, ind) => {
    const width = ind.replace(/^[\s\S]*\n/, '').length
    const close = new RegExp('\\n[ \\t]{0,' + Math.max(width - 1, 0) + '}[})]', 'g')
    close.lastIndex = from
    let first
    for (let m; (m = close.exec(str));) {
      first ??= m.index
      try {
        acorn.parse(str.slice(from, m.index), { ecmaVersion: 'latest', sourceType: 'module', allowReturnOutsideFunction: true })
        return m.index
      } catch { /* inside something the author wrote over several lines */ }
    }
    return first ?? str.length
  }
  const bodyAfter = (str, from, ind) => {
    let body = str.slice(from, bodyEnd(str, from, ind))
    // A nested block body declares its own walk, under the same names.
    const nested = new RegExp('makeBlock\\(' + BLOCK_TEMPLATE + ', \\(\\$\\$parentElement[^)\\n]*\\) => \\{\\n', 'g')
    for (let k; (k = nested.exec(body));) {
      const start = k.index + k[0].length
      body = body.slice(0, k.index) + body.slice(bodyEnd(body, start, body.slice(start).match(/^[ \t]*/)[0]))
      nested.lastIndex = k.index
    }
    return body
  }
  const plan = (walk, body, ind) => {
    const lines = walk.split('\n').filter(Boolean)
    const declared = lines.map((l) => l.match(/^\s*(?:let|var) (\S+) = /)?.[1]).filter(Boolean)
    // The root element itself, which the handle has already found.
    const aliases = lines.map((l) => l.match(/^\s*(?:let|var) (\S+) = \$\$parentElement;$/)?.[1]).filter((n) => n && !byName.has(n))
    const read = declared.filter((n) => !byName.has(n) && !aliases.includes(n) && uses(n, body).length)
    const once = read.filter((n) => {
      const name = n.replace(/\$/g, '\\$')
      const writes = body.match(new RegExp('^' + ind + '(?:' + name + '\\.nodeValue = |\\$\\$runtime\\.set_(?:attribute|class|classes|style)\\(' + name + ', )', 'gm')) ?? []
      return uses(n, body).length === writes.length
    })
    const unkeyed = read.filter((n) => !once.includes(n))
    const adopt = [
      ...declared.filter((n) => byName.has(n)).map((n) => `${n} = $$h.take(${JSON.stringify(byName.get(n))});`),
      ...once.map((n) => `${n} = document.createElement('i');`),
      ...aliases.map((n) => `${n} = $$parentElement;`),
    ]
    return { lines, declared, unkeyed, adopt }
  }
  // A root element its code names opens the walk with a `let` alias; a walk
  // cut off there left every node below it unkeyed and unchecked (FJS-4519).
  // It becomes a `var` so the name outlives the branch that assigns it.
  let out = code.replace(
    /^(\s*)const \$\$parentElement = (\$\$tpl\d+)\(\);\n((?:\s+(?:(?:let|var) [^;\n]+|\$\$runtime\.pop\([^)\n]*\));\n)*)/mg,
    (whole, ind, tpl, walk, at, str) => {
      walk = walk.replace(/^([ \t]*)let /mg, '$1var ')
      const { unkeyed, adopt } = plan(walk, bodyAfter(str, at + whole.length, ind), ind.replace(/^[\s\S]*\n/, ''))
      const opts = `{ file: ${file}${ctx.css?.id ? `, scope: ${JSON.stringify(ctx.css.id)}` : ''}${ctx.config.dev ? ', dev: true' : ''}${unkeyed.length ? `, unkeyed: ${JSON.stringify(unkeyed.join(', '))}` : ''} }`
      const root = byName.has('$$parentElement') ? `$$h.take(${JSON.stringify(byName.get('$$parentElement'))})` : `$$h.root(${tpl})`
      return `${ind}const $$h = $$runtime.claim(__anchor, ${opts});\n` +
        `${ind}const $$parentElement = $$h ? ${root} : ${tpl}();\n` +
        `${ind}if (!$$h) {\n${walk}${ind}} else {\n${adopt.map((l) => ind + '  ' + l + '\n').join('')}${ind}}\n`
    }
  ).replace(/^(\s*)\$\$runtime\.append\(__anchor, \$\$parentElement\);/mg, (_, ind) => `${ind}if (!$$h) $$runtime.append(__anchor, $$parentElement);`)
  // A block body: the callback a makeBlock hands its template's clone, or the
  // element a <mesa:element>'s dynamicElement builds from its template.
  out = out.replace(
    new RegExp('makeBlock\\(' + BLOCK_TEMPLATE + ', \\((\\$\\$parentElement(?:, [^)\\n]*)?)\\) => \\{\\n((?:[ \\t]+(?:(?:let|var) [^;\\n]+|\\$\\$runtime\\.pop\\([^)\\n]*\\));\\n)*)', 'g'),
    (whole, arg, dynTpl, params, walk, at, str) => {
      const tpl = dynTpl ?? arg
      const ind = (walk.match(/^[ \t]*/)?.[0]) || '  '
      const { lines, declared, unkeyed, adopt } = plan(walk, bodyAfter(str, at + whole.length, ind), ind)
      const head = `makeBlock(${arg}, (${params}) => {\n`
      adopt.unshift(`$$parentElement = $$h.root(${tpl}) ?? $$parentElement;`)
      return head +
        `${ind}const $$h = $$runtime.adopting(${file}${unkeyed.length ? ', ' + JSON.stringify(unkeyed.join(', ')) : ''});\n` +
        (declared.length ? `${ind}let ${declared.join(', ')};\n` : '') +
        `${ind}if (!$$h) {\n${lines.map((l) => l.replace(/^(\s*)(?:let|var) /, '$1') + '\n').join('')}${ind}} else {\n${adopt.map((l) => ind + '  ' + l + '\n').join('')}${ind}}\n`
    }
  )
  for (const [from, to] of ADOPTING_CALLS) out = out.split(`$$runtime.${from}(`).join(`$$runtime.${to}(`)
  for (let prev; prev !== out;) prev = out, out = out.replace(/\/\*\$\$fresh(\d+)\*\//g, (_, i) => fresh[i])
  return out
}


// ─── THE DECLARED RULE, EMITTED ──────────────────────────────────────────────
//
// `IDEAS/mesa-declared-reactivity.md` § The rule (`FJS-D2372`): a template
// binding re-runs on the names and property paths written in its text, and a
// call's body is untracked. WHICH paths are triggers is `triggersOf`'s answer
// alone; this only spells it. The verdict travels as data beside the code — a
// `verdict` the caller hands in, `live` on the IR part and the bind node —
// because every emitter that must agree on a binding's liveness (the DOM
// builder, the server's string mode keying hydration) has to: one that guessed
// from the text instead keyed a binding the other wrote once, and hydration
// adopted the wrong node.
const RULE_SCOPES = new WeakMap()

function templateScope(ctx) {
  const analysis = ctx.analysis
  if (!analysis?.vars || !ctx.script) return null
  if (RULE_SCOPES.has(analysis)) return RULE_SCOPES.get(analysis)
  const vars = analysis.vars
  const signals = externalSignalNames(analysis.imports, ctx.config?.externalSignals)
  const importedNames = new Set((analysis.imports ?? []).flatMap((i) => i.specifiers.map((s) => s.local.name)).filter((n) => !vars[n] && !signals.has(n)))
  const moduleNames = [...(ctx._moduleScopeNames ?? []), ...Object.keys(ctx.script.rootVariables ?? {}), ...Object.keys(ctx.script.rootFunctions ?? {})]
    .filter((n) => !vars[n] && !importedNames.has(n) && !signals.has(n))
  // No template names: a name the script does not declare is one the template
  // or the compiler bound (an {@const}, a snippet argument, `$async`), each a
  // getter. Read off the source instead, `$async` and an {@const} the IR lowers
  // apart were globals, and a pending button never re-enabled.
  const scope = ruleScope(ctx.script.ast, vars, watchedImportPaths(analysis, importedNames), importedNames, moduleNames, null, signals, readableImports(analysis.imports ?? []))
  scope.bound = (name) => templateBinds(ctx, name)
  RULE_SCOPES.set(analysis, scope)
  return scope
}

/**
 * Whether the block being compiled binds `name`: each block writes its names'
 * reads over `ctx.accessors` and puts them back, so a read other than the one
 * the script left is a template binding.
 */
function templateBinds(ctx, name) {
  // A {@const} over nothing reactive has no accessor to tell it by.
  if (ctx._plainConsts?.includes(name)) return true
  const script = ctx.scriptAccessors
  if (!script || !Object.hasOwn(ctx.accessors, name)) return false
  return !Object.hasOwn(script, name) || ctx.accessors[name] !== script[name]
}

/** Whether a block binds `name` to something other than the snippet declared under it. */
export const shadowsSnippet = (ctx, name) =>
  templateBinds(ctx, name) && ctx.accessors[name] !== `$$snippet_${name}`

/** Whether the script or the module declares or imports `name`, reactive or not. */
export function scriptBinds(ctx, name) {
  if (ctx.analysis?.vars?.[name] || moduleScopeNames(ctx).has(name)) return true
  return (ctx.script?.ast?.body ?? []).some((n) => {
    const d = n.type === 'ExportNamedDeclaration' ? n.declaration : n
    if (d?.type === 'VariableDeclaration') return patternBindingNames(d.declarations.map((x) => x.id)).includes(name)
    return d?.id?.name === name
  })
}

/** The rule's scope as the script reads it: a name nobody declared is a global. */
function scriptRuleScope(ctx) {
  const scope = templateScope(ctx)
  if (!scope) return null
  if (!scope.script) scope.script = scope.inScript()
  return scope.script
}

// A trigger read on its own may meet a null the expression guarded with `?.`
// or `&&`; it must answer undefined, not throw before the value runs.
const IDENT = /^[A-Za-z_$][\w$]*$/
const pathRead = (path) => path.split('.').map((seg, i) => (i === 0 ? seg : IDENT.test(seg) ? '?.' + seg : `?.[${JSON.stringify(seg)}]`)).join('')

/**
 * One template expression under the rule, as code. `verdict`, when given,
 * learns whether the site is live: `live` true when any expression handed
 * through it has a trigger, `unruled` when one did not parse and the site
 * must keep the text guess.
 */
export function templateRead(ctx, raw, verdict, rewrite = (src) => rewriteExpr(src, ctx.accessors)) {
  const r = ruleBinding(ctx, raw, rewrite)
  if (verdict) {
    if (r) verdict.live = verdict.live || r.live
    else verdict.unruled = true
  }
  return r ? r.code : rewrite(raw)
}

/** `templateRead` for a value that may hold a function, which runs later and may
 *  write; a bare write stays refused, since it would run on every render. */
export function templateValue(ctx, raw, verdict) {
  return /=>|\bfunction\b|\)\s*\{/.test(raw) ? templateWrite(ctx, raw, verdict) : templateRead(ctx, raw, verdict)
}

/** `templateRead` where an assignment may stand, a callback prop or an
 *  `{@attach}` handler: its target must become a signal write, not a read. */
export function templateWrite(ctx, raw, verdict, accessors = ctx.accessors) {
  return templateRead(ctx, raw, verdict, (src) => rewriteExpr(src, accessors, ctx.setters, ctx.proxyFireFns))
}

/** `templateRead` for each hole of a quoted value or a text run; undefined where the site has no accessors. */
export function templatePart(ctx, verdict) {
  return ctx.accessors ? (raw) => templateRead(ctx, raw, verdict) : undefined
}

/** A verdict's answer under the rule: a site no hole made live is written once. */
export const ruledLive = (v) => (v?.unruled ? unparsedLive() : !!v?.live)

// Reached only by a hole that does not parse as one expression, which the
// output then cannot parse either; live is the side that still updates.
const unparsedLive = () => true

const childNodes = (n) => {
  const out = []
  for (const k in n) {
    if (k === 'type' || k === 'start' || k === 'end' || k === 'loc') continue
    const c = n[k]
    for (const x of Array.isArray(c) ? c : [c]) if (x && typeof x.type === 'string' && !out.some((o) => o.start === x.start)) out.push(x)
  }
  return out.sort((a, b) => a.start - b.start)
}

/**
 * The source with each call it writes spelled through `$$runtime.call` or
 * `callMethod`: the receiver and arguments evaluate where they stand, tracked,
 * so `h.for(k).pending` tracks `.pending`, a getter runs once, and only the
 * callee's body is untracked. A function literal is left as written; its body
 * runs inside the call that takes it. An optional chain keeps its short
 * circuit: past a nullish link nothing further is evaluated, arguments
 * included. Null for a shape this does not spell — an IIFE, `super`, a
 * private method — which the caller computes whole, untracked.
 */
function boundaryCalls(node, raw, renderTag, marks = null) {
  let ok = true
  let n$ = 0
  const fail = () => { ok = false; return '' }
  const keyOf = (m) => (m.computed ? whole(m.property) : `'${m.property.name}'`)
  // `x?.rest` as `x == null ? undefined : x.rest`, `x` evaluated once.
  const guard = (code, rest) => {
    const v = `$$c${n$++}`
    return `((${v}) => ${v} == null ? undefined : ${rest(v)})(${code})`
  }
  // A tagged template is a call whose first argument is the site's strings
  // object; an identity tag at one fixed site hands the same object every run.
  const tagged = (n) => {
    const q = n.quasi
    let strings = ''
    let at = q.start
    for (const e of q.expressions) { strings += raw.slice(at, e.start) + '0'; at = e.end }
    strings = `((s) => s)${strings}${raw.slice(at, q.end)}`
    const holes = q.expressions.map((e) => whole(e))
    const t = n.tag
    if (isFunctionNode(t) || t.type === 'Super') return fail()
    if (t.type !== 'MemberExpression') return calling(t, whole(t), [strings, ...holes])
    if (t.property.type === 'PrivateIdentifier' || t.object.type === 'Super') return fail()
    return method(t, t.object, whole(t.object), keyOf(t), [strings, ...holes])
  }
  // An import's call is spelled so a dev runtime can see what its body read;
  // `ref` is the source node the code stands for, the import's name or not.
  const calling = (ref, code, args) => {
    if (ref.type === 'Identifier' && marks?.imported(ref.name) && (marks.hit = true)) return `$$runtime.importCall(${[marks.site, `'${ref.name}'`, code, ...args].join(', ')})`
    return `$$runtime.call(${[code, ...args].join(', ')})`
  }
  const method = (m, ref, code, key, args) => {
    if (ref.type === 'Identifier' && !m.computed && marks?.imported(ref.name) && (marks.hit = true)) return `$$runtime.importMethod(${[marks.site, `'${ref.name}.${m.property.name}'`, code, key, ...args].join(', ')})`
    return `$$runtime.callMethod(${[code, key, ...args].join(', ')})`
  }
  const chainLinks = (n) => {
    const links = []
    let cur = n.expression
    while (cur.type === 'MemberExpression' || cur.type === 'CallExpression') {
      links.unshift(cur)
      cur = cur.type === 'MemberExpression' ? cur.object : cur.callee
    }
    return { base: cur, links }
  }
  const chain = (n) => {
    const { base, links } = chainLinks(n)
    if (base.type === 'Super' || isFunctionNode(base) || base.type === 'ImportExpression') return fail()
    const head = whole(base)
    // The receiver is the chain's base only at the first link, guarded or not.
    const on = (i) => (i === 0 ? base : links[i - 1])
    const from = (code, i, guarded) => {
      if (i === links.length || !ok) return code
      const l = links[i]
      if (l.optional && !guarded) return guard(code, (v) => from(v, i, true))
      if (l.type === 'MemberExpression' && links[i + 1]?.type === 'CallExpression' && links[i + 1].callee === l) {
        if (l.property.type === 'PrivateIdentifier') return fail()
        const call = links[i + 1]
        const key = keyOf(l)
        if (!call.optional) return from(method(l, on(i), code, key, call.arguments.map((a) => whole(a))), i + 2, false)
        // `a.b?.(c)`: the method is looked up once, as `callMethod` would,
        // and called on its receiver only when it is there.
        const r = `$$c${n$++}`
        // A computed key is read out here, where it is tracked.
        const k = l.computed ? `$$c${n$++}` : key
        const [params, given] = l.computed ? [`${r}, ${k}`, `${code}, ${key}`] : [r, code]
        return `((${params}) => ${guard(`$$runtime.untrack(() => ${r}[${k}])`, (f) =>
          from(method(l, on(i), f, `'call'`, [r, ...call.arguments.map((a) => whole(a))]), i + 2, false))})(${given})`
      }
      if (l.type === 'CallExpression') return from(calling(on(i), code, l.arguments.map((a) => whole(a))), i + 1, false)
      const step = l.computed ? `${code}[${whole(l.property)}]` : `${code}.${l.property.type === 'PrivateIdentifier' ? '#' : ''}${l.property.name}`
      return from(step, i + 1, false)
    }
    // A parenthesized base loses its parentheses in the node's range.
    return from(base.type === 'Identifier' || base.type === 'ThisExpression' ? head : `(${head})`, 0, false)
  }
  // The parentheses of `(n, k)` are outside its range, and written into a call
  // without them it is two arguments.
  const whole = (n) => wrapSequence(gen(n, false), n)
  const gen = (n, top) => {
    if (!ok) return ''
    if (isFunctionNode(n)) return raw.slice(n.start, n.end)
    if (n.type === 'Super') return fail()
    if (n.type === 'TaggedTemplateExpression') return tagged(n)
    if (n.type === 'ChainExpression' && !(top && renderTag) && chainLinks(n).links.some((l) => l.type === 'CallExpression')) return chain(n)
    if (n.type === 'NewExpression') {
      if (isFunctionNode(n.callee)) return fail()
      return `$$runtime.construct(${[whole(n.callee), ...n.arguments.map((a) => whole(a))].join(', ')})`
    }
    if (n.type === 'CallExpression' && !(top && renderTag)) {
      const c = n.callee
      if (isFunctionNode(c) || c.type === 'Super' || c.type === 'ImportExpression') return fail()
      const args = n.arguments.map((a) => whole(a))
      if (c.type !== 'MemberExpression') return calling(c, whole(c), args)
      if (c.property.type === 'PrivateIdentifier' || c.object.type === 'Super') return fail()
      return method(c, c.object, whole(c.object), keyOf(c), args)
    }
    let out = ''
    let at = n.start
    for (const k of childNodes(n)) {
      out += raw.slice(at, k.start) + gen(k, top && n.type === 'ChainExpression')
      at = k.end
    }
    return out + raw.slice(at, n.end)
  }
  const src = gen(node, true)
  return ok ? src : null
}

const isFunctionNode = (n) => n?.type === 'ArrowFunctionExpression' || n?.type === 'FunctionExpression'

/**
 * `{ code, live }` for one expression: written once when it has no trigger,
 * its body untracked when it calls something; otherwise evaluated tracked
 * with each call it writes a boundary (`boundaryCalls`), a name read only
 * inside an inline callback read first so it still triggers (Q5). Null when
 * the source does not parse as one expression, and the site keeps the text
 * guess.
 */
export function ruleBinding(ctx, raw, rewrite, opts = {}) {
  const scope = opts.scope ?? templateScope(ctx)
  const node = scope && parseExpression(raw)
  if (!node || !wholeExpression(raw)) return null
  const { triggers, calls } = triggersOf(node, scope, opts)
  if (opts.warn !== false && ctx.analysis) {
    warnHelperReads(ctx.analysis, `{${raw.trim()}}`, scope, triggers, calls)
    warnArrowOnlyTriggers(ctx.analysis, `{${shortRaw(raw)}}`, node, triggers, false)
  }
  const callsNow = calls.some((c) => !c.inArrow)
  // A local helper was warned at compile time; an import is checked when it
  // runs, so only an import call is marked, and only in a dev build.
  const marks = ctx.config?.dev && callsNow
    ? { site: JSON.stringify(`{${raw.trim()}}`), imported: (name) => scope.kindOf(name) === 'import', hit: false }
    : null
  // A comma list must be one argument where the code lands; anything else
  // stands bare there, as each consumer already brackets what it concatenates.
  const one = (list) => (list.length > 1 || node.type === 'SequenceExpression' ? `(${list.join(', ')})` : list[0])
  if (!triggers.size) {
    const probed = marks && boundaryCalls(node, raw, opts.renderTag, marks)
    return { live: false, code: callsNow ? `$$runtime.untrack(() => (${rewrite(marks?.hit && probed ? probed : raw)}))` : one([rewrite(raw)]) }
  }
  const all = [...triggers.values()]
  // A watched path under a value handed over whole is read only inside the
  // call, which is untracked: `{fmt(store)}` beside `$: store.a`.
  const first = all.filter((t) => t.inArrow || (t.whole && callsNow)).map((t) => rewrite(pathRead(t.path)))
  const src = callsNow ? boundaryCalls(node, raw, opts.renderTag, marks) : raw
  if (src != null) return { live: true, code: one([...first, rewrite(src)]) }
  // A shape `boundaryCalls` does not spell: every trigger read tracked, the
  // value computed untracked, a getter path handed in so it runs once.
  const handed = new Map()
  let body = raw
  const sites = pathSites(node, all.filter((t) => t.via === 'handle' && !t.inArrow).map((t) => t.path))
  for (const site of sites.sort((a, b) => b.start - a.start)) {
    if (!handed.has(site.path)) handed.set(site.path, `$$trig${handed.size}`)
    body = body.slice(0, site.start) + handed.get(site.path) + body.slice(site.end)
  }
  const args = [...handed.keys()].map((p) => rewrite(pathRead(p)))
  for (const t of all) if (!handed.has(t.path)) args.push(rewrite(pathRead(t.path)))
  return { live: true, code: `((${[...handed.values()].join(', ')}) => $$runtime.untrack(() => (${rewrite(body)})))(${args.join(', ')})` }
}

/**
 * Q4 (`FJS-D2376`): a local helper's body is a call boundary, so a reactive
 * read it makes that the expression does not name never re-runs it. A helper
 * a handler or callback prop calls is not here: `triggersOf` records no call
 * for a function literal that is the whole expression (`FJS-D2388`), and a
 * helper called inside an arrow handed to a callee off EAGER_CALLBACK_METHODS
 * (triggers.js) is a call made later (`FJS-D2392`).
 *
 * A read that cannot change is no miss, nor, in an `effect` (a `$:` that shows
 * no value), is state the helper assigns itself: a loader's `loadedFor` or the
 * rows it fills. A binding or a `const` calling the same helper shows what it
 * returned, so there the read is still named.
 */
function warnHelperReads(analysis, shown, scope, triggers, calls, { once = '', effect = false } = {}) {
  const named = [...triggers.keys()]
  const missed = new Map()
  const armed = armedHere(new Set(scope.watched.map((w) => w.split(/[.?[]/)[0])))
  for (const c of calls) {
    if (c.kind !== 'local' || c.later) continue
    const own = effect ? helperAssigns(c.name, scope) : new Set()
    const keep = (t) => armed(t) && !own.has(t.root) && !constantRead(t, scope, analysis.vars)
    for (const [read, via] of helperReads(c.name, scope, new Set(), keep)) {
      if (named.some((t) => read === t || read.startsWith(t + '.'))) continue
      const byCall = missed.get(c.name) ?? new Map()
      if (!byCall.has(read)) byCall.set(read, via)
      missed.set(c.name, byCall)
    }
  }
  if (!missed.size) return
  const q = (xs) => xs.map((x) => `'${x}'`)
  const list = (xs, last) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} ${last} ${xs.at(-1)}`)
  const reads = [...new Set([...missed.values()].flatMap((m) => [...m.keys()]))]
  const through = []
  const pass = []
  for (const [call, byCall] of missed) {
    const byVia = new Map()
    for (const [read, via] of byCall) byVia.set(via, [...(byVia.get(via) ?? []), read])
    for (const [via, rs] of byVia) {
      through.push(via === call ? `'${call}' reads ${list(q(rs), 'and')}` : `'${call}' calls '${via}', which reads ${list(q(rs), 'and')}`)
    }
    pass.push(`${list(q([...byCall.keys()]), 'and')} to '${call}'`)
  }
  const one = reads.length === 1
  const hint =
    `${shown} will not re-run when ${list(q(reads), 'or')} changes: ${through.join('; ')}, and a function's body is not tracked. ` +
    `Pass ${list(pass, 'and')} as ${one ? 'an argument' : 'arguments'}, or name ${one ? 'it' : 'them'} in the expression${once}.`
  const seen = (analysis.helperReadsWarned ??= new Set())
  if (seen.has(hint)) return
  seen.add(hint)
  analysis.warnings.push(hint)
  ;(analysis.reactivityHints ??= []).push(hint)
}

// A path on a plain import is inert until some mounted component's `$:` arms
// it (`FJS-D2391`). One this file does not watch is the dev runtime's to name
// (2.2), with the component that armed it; warned here it named every
// constant table a helper looks a colour up in. A handle -- a Sierra import,
// a `.mesa` export, a `const` holding a call's result such as `tethered()` --
// is tracked by kind (`via: 'handle'`) and stays warned.
const armedHere = (watchedRoots) => (t) => t.via !== 'import' || watchedRoots.has(t.root)

// One expression is compiled by more than one path (the DOM builder and the
// IR), so a warning keyed on its text would print once per path.
function hintOnce(analysis, hint) {
  const seen = (analysis.hintsWarned ??= new Set())
  if (seen.has(hint)) return
  seen.add(hint)
  analysis.warnings.push(hint)
  ;(analysis.reactivityHints ??= []).push(hint)
}

const calleeName = (c) => {
  if (c?.type === 'ChainExpression') return calleeName(c.expression)
  if (c?.type === 'Identifier') return c.name
  if (c?.type === 'MemberExpression' && !c.computed) { const o = calleeName(c.object); return o ? `${o}.${c.property.name}` : c.property.name }
  return null
}

const oneLine = (raw) => String(raw ?? '').replace(/\s+/g, ' ').trim()
// A multi-line initializer quoted whole buried the warning under it.
const shortRaw = (raw) => { const t = (raw ?? '…').replace(/\s+/g, ' ').trim(); return t.length > 60 ? t.slice(0, 57) + '…' : t }

const isFnLiteral = (n) => n?.type === 'ArrowFunctionExpression' || n?.type === 'FunctionExpression' || n?.type === 'FunctionDeclaration'

/**
 * Step 2.6: under Q5 an inline function's names are triggers, so where they
 * are the expression's only triggers, each change re-runs the call that was
 * handed the function — `{@attach zone(() => ({ items: roster }))}`
 * re-attaches, `const off = svc.on('*', () => rows)` subscribes again and
 * leaks the old listener. A trigger outside the function (`items.filter(i =>
 * i.price < max)`) means the expression is a value of that state, and is quiet.
 */
function warnArrowOnlyTriggers(analysis, shown, node, triggers, inScript) {
  const all = [...triggers.values()]
  if (!all.length || !all.every((t) => t.inArrow)) return
  let handed = null
  let handedNode = null
  const holdsFn = (n) => {
    if (!n || typeof n.type !== 'string') return false
    if (isFnLiteral(n)) return true
    if (n.type === 'CallExpression' || n.type === 'NewExpression') return false
    for (const k in n) {
      if (k === 'type' || k === 'start' || k === 'end' || k === 'loc') continue
      const c = n[k]
      if (Array.isArray(c) ? c.some(holdsFn) : c && typeof c.type === 'string' && holdsFn(c)) return true
    }
    return false
  }
  const find = (n) => {
    if (handed || !n || typeof n.type !== 'string') return
    if ((n.type === 'CallExpression' || n.type === 'NewExpression') && n.arguments.some(holdsFn) && !rerunIsTheValue(n.callee)) { handed = calleeName(n.callee) ?? 'the call'; handedNode = n; return }
    for (const k in n) {
      if (k === 'type' || k === 'start' || k === 'end' || k === 'loc') continue
      const c = n[k]
      if (Array.isArray(c)) c.forEach(find)
      else if (c && typeof c.type === 'string') find(c)
    }
  }
  find(node)
  if (!handed) return
  const names = [...new Set(all.map((t) => `'${t.path}'`))]
  const shownNames = names.length > 4 ? [...names.slice(0, 3), `${names.length - 3} more`] : names
  const list = shownNames.length < 2 ? shownNames[0] : `${shownNames.slice(0, -1).join(', ')} or ${shownNames.at(-1)}`
  const q = handed === 'the call' ? handed : `'${handed}'`
  // A script const whose value IS the handed call's return (`const off =
  // svc.on(…)`) is kept for its effect, and an effect with a cleanup has a
  // home that runs the cleanup before each re-run: `{@attach}` (VISION 10.6).
  let top = node
  while (top?.type === 'AwaitExpression' || top?.type === 'ChainExpression') top = top.argument ?? top.expression
  const effect = inScript && top === handedNode
  hintOnce(analysis,
    `${shown} re-runs when ${list} changes, read only inside the inline function, so ${q} runs again and is handed a new function each time: ` +
    `an attachment re-attaches, a subscription subscribes again. If ${q} should run once, declare the function by name and pass the name` +
    `${inScript ? ', or declare it with `var`' : ''}.` +
    (effect ? ` If it is set up for its effect and has a cleanup, it belongs in an \`{@attach}\` on the element it serves, which runs the function the attachment returns before each re-run and on destroy.` : ''))
}

// Not triggers.js's EAGER_CALLBACK_METHODS: that list is the callees that run a
// callback now, and this one the callees whose re-run is the value, callback or not.
// A callee whose re-run is not the leak 2.6 names: an array method that only
// computes a value, where running again on a change IS the intended value, and
// `$.mounted`, which the compiler emits to run once whatever its body reads.
const VALUE_METHODS = new Set(['filter', 'map', 'find', 'findIndex', 'findLast', 'findLastIndex', 'some', 'every', 'reduce', 'reduceRight', 'flatMap', 'toSorted', 'toSpliced', 'includes', 'indexOf', 'join', 'slice', 'concat', 'flat', 'at', 'with', 'toReversed', 'from', 'groupBy'])
function rerunIsTheValue(callee) {
  const c = callee?.type === 'ChainExpression' ? callee.expression : callee
  if (c?.type === 'Identifier') return c.name === '$mounted'
  if (c?.type !== 'MemberExpression' || c.computed) return false
  if (c.object?.type === 'Identifier' && c.object.name === '$' && c.property.name === 'mounted') return true
  return VALUE_METHODS.has(c.property.name)
}

const MUTATORS = new Set(['push', 'pop', 'shift', 'unshift', 'splice', 'sort', 'reverse', 'fill', 'copyWithin', 'set', 'add', 'delete', 'clear'])

/**
 * The `on…` handlers and function-valued attributes a template hands out,
 * each as `{ raw, name, own }`: `own` is the element's other expression
 * attributes, so a controlled input's `oninput` writing the field its own
 * `value` reads is told apart from a write something else shows.
 */
function _collectHandlers(body, out = []) {
  if (!body || typeof body !== 'object') return out
  for (const node of Array.isArray(body) ? body : [body]) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) continue
    const attrs = (Array.isArray(node.attributes) ? node.attributes : [])
      .filter((a) => a?.type === 'exp' && typeof a.value === 'string')
    const raw = (a) => a.value.replace(/^\{|\}$/g, '').trim()
    const own = attrs.filter((a) => !/^on[a-z]/.test(a.name ?? '') && !/:/.test(a.name ?? '')).map(raw)
    for (const attr of attrs) {
      if (/^(bind|class|style):/.test(attr.name ?? '')) continue
      out.push({ raw: raw(attr), name: attr.name ?? '', own, start: attr.start })
    }
    for (const part of Array.isArray(node.parts) ? node.parts : []) if (part && typeof part === 'object') _collectHandlers(part.body, out)
    for (const k of ['body', 'mainBlock', 'elsePart', 'elseBlock']) _collectHandlers(node[k], out)
  }
  return out
}

/**
 * Every write to a top-level name after the script's first pass: in a
 * function, a `$:` or a template handler. A statement at the top level runs
 * before the first render, so its write is the initial value. Each write is
 * `{ name, path, how, fn, where, own, at }`: `how` is `=` for the name itself, `.push()`
 * for a mutating method, `member` for a property write, whose `prop` is the
 * name it ends in (null for a computed or element key); `fn` is the function
 * it sits in, for RULE 43's `x = x` in the same function; `own` is a
 * handler's element's other attributes (see `_collectHandlers`), and `within`
 * the functions `fn` runs inside as a `forEach` or `map` callback.
 */
function _laterWrites(ctx) {
  const out = []
  let own = null
  let at = null
  const push = (w, n) => out.push({ ...w, within: runsIn.get(w.fn), own, at: at ?? ctx.script?.posOf?.(n.start) })
  // The function a callback runs inside, for one handed to `forEach` or `map`:
  // an `x = x` after that call follows the callback's own writes.
  const runsIn = new Map()
  const visitFn = (n, shadow, fn, where) => {
    const inner = new Set([...shadow, ...declaredIn(n)])
    for (const p of n.params) visit(p, inner, n, where)
    visit(n.body, inner, n, where)
  }
  const visit = (n, shadow, fn, where) => {
    if (!n || typeof n.type !== 'string') return
    if (isFnLiteral(n)) { visitFn(n, shadow, fn, fn || n.type !== 'FunctionDeclaration' || !n.id ? where : `'${n.id.name}'`); return }
    if (!fn && n.type === 'VariableDeclarator' && n.id.type === 'Identifier' && isFnLiteral(n.init)) { visitFn(n.init, shadow, fn, `'${n.id.name}'`); return }
    if (fn) {
      const t = n.type === 'AssignmentExpression' ? n.left
        : n.type === 'UpdateExpression' || (n.type === 'UnaryExpression' && n.operator === 'delete') ? n.argument : null
      if (t?.type === 'Identifier' && n.type !== 'UnaryExpression' && !shadow.has(t.name)) push({ name: t.name, how: '=', fn, where }, n)
      else if (t?.type === 'MemberExpression') {
        const sp = staticPath(t)
        if (sp && !shadow.has(sp.root)) push({ name: sp.root, path: sp.path, how: 'member', prop: staticKey(t), fn, where }, n)
      }
      if (n.type === 'CallExpression' && n.callee.type === 'MemberExpression' && !n.callee.computed && EAGER_CALLBACK_METHODS.has(n.callee.property.name))
        for (const a of n.arguments) if (isFnLiteral(a)) runsIn.set(a, [fn, ...(runsIn.get(fn) ?? [])])
      if (n.type === 'CallExpression' && n.callee.type === 'MemberExpression' && !n.callee.computed && MUTATORS.has(n.callee.property.name)) {
        const obj = n.callee.object
        const sp = obj.type === 'Identifier' ? { root: obj.name, path: obj.name } : obj.type === 'MemberExpression' ? staticPath(obj) : null
        if (sp && !shadow.has(sp.root)) push({ name: sp.root, path: sp.path, how: `.${n.callee.property.name}()`, fn, where }, n)
      }
    }
    for (const k in n) {
      if (k === 'type' || k === 'start' || k === 'end' || k === 'loc') continue
      const c = n[k]
      if (Array.isArray(c)) c.forEach((x) => visit(x, shadow, fn, where))
      else if (c && typeof c.type === 'string') visit(c, shadow, fn, where)
    }
  }
  for (const s of ctx.script?.ast?.body ?? []) {
    // A `$:` runs again on its triggers, after the first render, so it is
    // later the way a function body is.
    if (s.type === 'LabeledStatement' && /^\$(_.+)?$/.test(s.label.name)) visit(s.body, new Set(), s, `a '$:'`)
    else visit(s, new Set(), null, 'a function')
  }
  for (const h of _collectHandlers(ctx.DOM?.body)) {
    const node = parseExpression(h.raw)
    if (!node) continue
    const where = /^on[A-Za-z]/.test(h.name) ? `an '${h.name}' handler` : `the '${h.name}' attribute`
    own = h.own
    at = h.start != null ? ctx.posOf?.(h.start) : null
    visit(node, new Set(), isFnLiteral(node) ? null : node, where)
  }
  return out
}

// The property name a member expression ends in: `a.b` and `a['b']` are 'b';
// `a[i]` and `a[0]` are an element, and null.
const staticKey = (m) => !m.computed
  ? m.property.name
  : m.property.type === 'Literal' && typeof m.property.value === 'string' ? m.property.value : null

/**
 * Whether a binding reads what a write of `prop` on `root` changes: it names
 * `prop` somewhere along a path off `root`, or takes `root` or an element of
 * it whole (`{count(tabs)}`, `{tabs[at]}`, a method's receiver), or ends in a
 * computed key, which may be `prop`. `{tabs[at].reads}` does not read a write
 * to `tabs[at].unread`.
 */
function readsWrittenProp(node, root, prop) {
  let hit = false
  const visit = (n, parent) => {
    if (hit || !n || typeof n.type !== 'string') return
    if (n.type === 'MemberExpression' && !(parent?.type === 'MemberExpression' && parent.object === n)) {
      // A method call reads its receiver, and the method name is not data.
      const chain = parent?.type === 'CallExpression' && parent.callee === n ? n.object : n
      let base = chain
      const keys = []
      while (base.type === 'MemberExpression') { keys.unshift(base); base = base.object }
      if (base.type === 'Identifier' && base.name === root) {
        const last = keys.at(-1)
        const names = keys.map(staticKey)
        if (!last || names.at(-1) == null || names.includes(prop)) { hit = true; return }
      }
    } else if (n.type === 'Identifier' && n.name === root &&
      !(parent?.type === 'MemberExpression' && (parent.object === n || (parent.property === n && !parent.computed))) &&
      !(parent?.type === 'Property' && parent.key === n && !parent.computed && !parent.shorthand)) {
      hit = true
      return
    }
    for (const k in n) {
      if (k === 'type' || k === 'start' || k === 'end' || k === 'loc') continue
      const c = n[k]
      if (Array.isArray(c)) c.forEach((x) => visit(x, n))
      else if (c && typeof c.type === 'string') visit(c, n)
    }
  }
  visit(node, null)
  return hit
}

/**
 * Steps 2.4 and 2.5: a binding re-runs on its own reads only (step 1.3), so a
 * write the reactive graph never sees leaves it stale forever. A `var` is read
 * once whatever writes it later; a `let` mutated in place notifies nobody
 * (RULE 43) unless a `$:` watches it or the same function assigns it.
 */
function warnUnseenWrites(ctx) {
  const analysis = ctx.analysis
  const vars = analysis?.vars ?? {}
  const scope = templateScope(ctx)
  if (!scope || !ctx.DOM) return
  const readers = new Map()
  const bindings = []
  for (const raw of _collectTemplateExpressions(ctx.DOM.body)) {
    const node = parseExpression(raw)
    if (!node) continue
    const { nowRefs, value } = triggersOf(node, scope)
    if (value) continue
    for (const r of nowRefs) if (!readers.has(r)) readers.set(r, `{${shortRaw(raw)}}`)
    bindings.push({ node, nowRefs, raw: oneLine(raw), shown: `{${shortRaw(raw)}}` })
  }
  // A write to one property reaches only the bindings that read it (2.5). An
  // input's own `value` already shows what its own `oninput` wrote, so it is
  // stale only when something else reads the field too.
  const readerOf = (root, prop, own) => {
    const mine = (own ?? []).map(oneLine)
    return bindings.find((b) => {
      if (!b.nowRefs.has(root) || (prop != null && !readsWrittenProp(b.node, root, prop))) return false
      const i = mine.indexOf(b.raw)
      if (i !== -1) { mine.splice(i, 1); return false }
      return true
    })?.shown
  }
  const derivedReaders = new Map()
  for (const v of Object.values(vars)) {
    if (v.kind !== 'const' || !v.isDerived || !v.initNode) continue
    const { nowRefs } = triggersOf(v.initNode, scope.inScript())
    const shown = `'const ${v.written ?? v.name} = ${shortRaw(v.initRaw)}'`
    for (const r of nowRefs) if (!derivedReaders.has(r)) derivedReaders.set(r, shown)
    bindings.push({ node: v.initNode, nowRefs, shown })
  }
  const writes = _laterWrites(ctx)
  const list = (xs) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`)

  for (const v of Object.values(vars)) {
    if (v.kind !== 'var' || v.isProp) continue
    const shown = readers.get(v.name) ?? derivedReaders.get(v.name)
    const at = writes.filter((w) => w.name === v.name && w.how === '=')
    if (!shown || !at.length) continue
    const where = [...new Set(at.map((w) => w.where))]
    hintOnce(analysis,
      `${shown} will not re-run when '${v.name}' changes: '${v.name}' is a \`var\`, read once, and ${list(where)} ` +
      `${where.length === 1 ? 'writes' : 'write'} it later. Declare it with \`let\`.`)
  }

  const watchedPaths = [
    ...(analysis.watchPaths ?? []).map((w) => w.path),
    ...(analysis.watchHandlers ?? []).flatMap((h) => h.deps ?? []),
    ...(analysis.watchGroups ?? []).flatMap((g) => g.entries.flatMap((e) => e.deps ?? [])),
  ].filter((p) => typeof p === 'string').map((p) => p.replace(/\?\./g, '.'))
  // `$: user.name` hears a write at, under or over that path, not one to `user.age`.
  const watched = (path) => watchedPaths.some((w) => path === w || path.startsWith(w + '.') || w.startsWith(path + '.'))
  // A `bind:this` target holds a node or a child's interface, and a field
  // written on one (`el.scrollTop = 0`) is the DOM's business, not state.
  const refs = _bindThisRefs(ctx.DOM.body)
  const reassigns = _reassignsThroughCalls(ctx.script?.ast)
  for (const v of Object.values(vars)) {
    if (v.kind !== 'let' || v.isProp || v.isAsync || v.isContextConsume || refs.has(v.name)) continue
    for (const w of writes) {
      if (w.name !== v.name || w.how === '=' || watched(w.path) || [w.fn, ...(w.within ?? [])].some((fn) => reassigns(fn, v.name))) continue
      const shown = readerOf(v.name, w.how === 'member' ? w.prop : null, w.own)
      if (!shown) continue
      const n = v.name
      const change = w.how === 'member' ? `writes '${w.path}'` : `changes '${w.path}' in place with '${w.how}'`
      const made = String(v.initRaw ?? '').trim()
      const replace = /^new (Weak)?Map\b/.test(made) ? `${n} = new Map(${n})`
        : /^new (Weak)?Set\b/.test(made) ? `${n} = new Set(${n})`
          : /^\[/.test(made) || (w.how !== 'member' && !/^\.(set|add|delete|clear)\(\)$/.test(w.how)) ? `${n} = [...${n}, …]`
            : `${n} = { ...${n}, … }`
      hintOnce(analysis,
        `MUTATION_NOT_RENDERED: ${shown} will not re-run when ${w.where} ${change}: a \`let\` notifies its readers when it is assigned, not when it is mutated (RULE 43). ` +
        `Replace it (\`${replace}\`), follow the change with \`${n} = ${n}\` in the same function, or watch it deeply with \`$: ${n}\`.` +
        (w.at ? ` — ${w.at}` : ''))
    }
  }
}

/** What a template's `bind:` attributes name, for those `wanted` picks by attribute name. */
function _bindTargets(body, wanted, out = new Set()) {
  for (const node of Array.isArray(body) ? body : body ? [body] : []) {
    if (!node || typeof node !== 'object') continue
    for (const a of Array.isArray(node.attributes) ? node.attributes : [])
      if (wanted(a?.name ?? '')) out.add(String(a.value ?? '').replace(/^\{|\}$/g, '').trim())
    for (const list of childLists(node)) _bindTargets(list, wanted, out)
    if (node.parts && !Array.isArray(node.parts)) for (const k of ['main', 'then', 'catch']) _bindTargets(node.parts[k], wanted, out)
  }
  return out
}

/** The names a template's `bind:this` attributes write to. */
const _bindThisRefs = (body) => _bindTargets(body, (name) => name === 'bind:this')

/** What every other `bind:` shows. `bind:this` holds a node, which a watch proxy must not wrap. */
const _boundValues = (body) => _bindTargets(body, (name) => name.startsWith('bind:') && name !== 'bind:this')

/**
 * Whether a function assigns a name itself or through a call: a helper that
 * ends in `items = items` (a `keep()`, a `touch()`) notifies for every
 * function that calls it. Named functions are matched by name at any depth,
 * and two local helpers may share a name, so a call counts when ANY function
 * of that name reassigns, erring toward not warning.
 */
function _reassignsThroughCalls(ast) {
  const named = new Map()
  const add = (name, fn) => named.set(name, [...(named.get(name) ?? []), fn])
  const collect = (n) => {
    if (!n || typeof n.type !== 'string') return
    if (n.type === 'FunctionDeclaration' && n.id) add(n.id.name, n)
    if (n.type === 'VariableDeclarator' && n.id?.type === 'Identifier' && isFnLiteral(n.init)) add(n.id.name, n.init)
    for (const k in n) {
      if (k === 'type' || k === 'start' || k === 'end' || k === 'loc') continue
      const c = n[k]
      if (Array.isArray(c)) c.forEach(collect)
      else if (c && typeof c.type === 'string') collect(c)
    }
  }
  collect(ast)
  const reassigns = (fn, name, seen = new Set()) => {
    if (!fn) return false
    seen.add(fn)
    let hit = false
    const look = (n) => {
      if (hit || !n || typeof n.type !== 'string') return
      if (n.type === 'AssignmentExpression' && n.left.type === 'Identifier' && n.left.name === name) { hit = true; return }
      if (n.type === 'CallExpression' && n.callee.type === 'Identifier')
        for (const callee of named.get(n.callee.name) ?? [])
          if (!seen.has(callee) && reassigns(callee, name, seen)) { hit = true; return }
      for (const k in n) {
        if (k === 'type' || k === 'start' || k === 'end' || k === 'loc') continue
        const c = n[k]
        if (Array.isArray(c)) c.forEach(look)
        else if (c && typeof c.type === 'string') look(c)
      }
    }
    look(fn.body ?? fn)
    return hit
  }
  return (fn, name) => reassigns(fn, name)
}

// acorn hands back the inside of `(a, b())` and ends it before the `)`, so an
// end check against that node called a parenthesized hole two expressions and
// sent it to the text guess.
function wholeExpression(raw) {
  try {
    return !raw.slice(acorn.parseExpressionAt(raw, 0, { ecmaVersion: 'latest', allowAwaitOutsideFunction: true, preserveParens: true }).end).trim()
  } catch (_) {
    return false
  }
}

/**
 * The rule's verdict, written on the binding's own line for `_renderGroup`,
 * which runs on the built STRING after `_domTraversal` has renamed the
 * element: the xNode is gone by then, and an expression's text cannot say
 * whether the rule called it live.
 */
const verdictTag = (live) => (live ? '/*$$live*/' : '/*$$once*/')
const VERDICT_TAG = /^([ \t]*)\/\*\$\$(live|once)\*\//

// Is this line a COMPLETE bind statement, or the first line of one that runs on?
//
// A bind statement spans lines whenever its expression does — an attribute value
// containing a newline is the common case:
//
//   <div style="background:{a};
//               width:{b}%">
//
// which emits a template literal with a real newline in it. That matters here
// because this pass is regex surgery on generated source, and the old pattern
// (`bindAttribute(...` up to the first `;` before a newline) matched the CSS
// semicolon at the end of the first line. The statement was then "grouped" —
// its continuation discarded — leaving an unterminated template literal and a
// SyntaxError with no line number anywhere near the attribute. It silently
// broke the guiTimer REPL example.
//
// Balanced backticks are the test: an odd count means the literal runs on.
function _isCompleteBindLine(line) {
  if (!/;\s*$/.test(line)) return false
  let ticks = 0
  let depth = 0
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (c === '`' && line[i - 1] !== '\\') ticks++
    else if (c === '(' || c === '{') depth++
    else if (c === ')' || c === '}') depth--
  }
  if (ticks % 2) return false
  // A quoted backtick makes the count even on a line whose literal is still
  // open, and a quoted bracket unbalances one that is whole.
  if (!depth && !(ticks && /['"]/.test(line))) return true
  try {
    acorn.parse(line, { ecmaVersion: 'latest', sourceType: 'module' })
    return true
  } catch { return false } // the statement runs on to a later line
}

/**
 * A live binding's name in a hydratable render: its source offset in the
 * `.mesa` file. The server's string mode walks the IR and the DOM builder
 * walks the AST, so a counter local to either walk names a different binding
 * on each side; the offset is the one thing both hold.
 */
export function bindingKey(offset) {
  return offset.toString(36)
}

// The attribute writes an element's marker keys: the ones the server's string
// mode serializes. A `bind:` writes nothing there (FJS-D1643).
const LIVE_ATTRIBUTE = new Set(['bindAttribute', 'bindClass', 'bindStyle', 'bindClassPassthrough'])

// What the client reaches an element for although the server writes nothing
// live on it: without a marker a hydrating client has no way to the node a
// handler, a `bind:`, an `{@attach}` or `bind:this` belongs on.
export const REACHED_ELEMENT = new Set([
  'bindEvent', 'bindEventDelegated', 'bindInput', 'bindGroup', 'bindMask', 'bindMask-reactive', 'attach', 'bindThis',
])

/**
 * Under the flag on a DOM compile, the traversal variable a keyed node lands
 * in, so the adopting pass can take it from the server's page by key: a name
 * resolved only after the build, since labels are named while writing.
 */
export function hydrationVar(ctx, holder, offset) {
  if (!ctx.config?.hydratable || TARGETS[ctx.config.target] || ctx.unkeyed) return
  if (!ctx.hydrationVars) ctx.hydrationVars = []
  ctx.hydrationVars.push({ holder, key: bindingKey(offset) })
}

/**
 * Record a block boundary or an instance call site by its offset, so the
 * corpus test can compare the walks: a block or call site only the server
 * keys is a boundary the client never looks for.
 */
export function hydrationSite(ctx, kind, offset) {
  if (ctx.unkeyed) return
  if (!ctx.hydrationSites) ctx.hydrationSites = new Set()
  ctx.hydrationSites.add(kind + ' ' + bindingKey(offset))
}

/**
 * The offset a `<mesa:element>`'s keyBlock is keyed by. The element inside
 * takes the tag's own offset, and a block keyed by that one too is found by
 * `take()` as the element's marker, never as its range.
 */
export const dynamicElementBlock = (start) => start + 1

/** Name a live binding and record it on the compile, so `test/binding-keys.test.js` can compare the walks. */
export function liveBinding(ctx, offset) {
  const key = bindingKey(offset)
  if (ctx.unkeyed) return key
  if (!ctx.liveBindings) ctx.liveBindings = new Set()
  ctx.liveBindings.add(key)
  return key
}

function _renderGroup(code) {
  // Collect consecutive runs of complete bindText / bindAttribute statements at
  // the same indent, and fold each run into one render() block.
  //
  //   <indent>$$runtime.bindText(el, () => expr);
  //   <indent>$$runtime.bindAttribute(el, 'name', () => expr);
  //
  // Anything that is not a complete single-line bind statement — including a
  // bind whose expression wraps onto the next line — ends the run and is passed
  // through untouched. Grouping is an optimization; leaving a binding alone is
  // always correct, and truncating one never is.
  const BIND_START = /^([ \t]*)(?:\/\*\$\$(live|once)\*\/)?\$\$runtime\.(?:bindText|bindAttribute)\(/

  const srcLines = code.split('\n')
  const output = []
  let cursor = 0

  while (cursor < srcLines.length) {
    const startM = srcLines[cursor].match(BIND_START)
    if (!startM || !_isCompleteBindLine(srcLines[cursor])) {
      output.push(srcLines[cursor++].replace(VERDICT_TAG, '$1'))
      continue
    }

    const indent = startM[1]
    const lines = []
    while (cursor < srcLines.length) {
      const m = srcLines[cursor].match(BIND_START)
      if (!m || m[1] !== indent || !_isCompleteBindLine(srcLines[cursor])) break
      lines.push(srcLines[cursor++])
    }

    const bindings = lines.map(tagged => {
      const verdict = tagged.match(VERDICT_TAG)?.[2]
      const line = tagged.replace(VERDICT_TAG, '$1')
      const ruled = verdict && { ruled: verdict === 'live' }
      const textM = line.match(/\$\$runtime\.bindText\((\S+),\s*\(\)\s*=>\s*\(?([\s\S]+?)\)?\);\s*$/)
      if (textM) return { type: 'text', el: textM[1], expr: textM[2].trim(), ...ruled }

      const attrM = line.match(/\$\$runtime\.bindAttribute\((\S+),\s*'([^']+)',\s*\(\)\s*=>\s*\(?([\s\S]+?)\)?\);\s*$/)
      if (attrM) return { type: 'attr', el: attrM[1], name: attrM[2], expr: attrM[3].trim(), ...ruled }

      return { type: 'raw', line }
    })

    const liveOf = (b) => b.ruled
    const reactive = bindings.filter(b => b.type !== 'raw' && liveOf(b))
    const statics  = bindings.filter(b => b.type !== 'raw' && !liveOf(b))
    const raws     = bindings.filter(b => b.type === 'raw')

    const I = indent
    const out = []

    // Static bindings — direct one-time assignment, zero reactive overhead
    for (const b of statics) {
      if (b.type === 'text') {
        out.push(I + b.el + '.nodeValue = ' + b.expr + ';')
      } else {
        out.push(I + '$$runtime.set_attribute(' + b.el + ', \'' + b.name + '\', ' + b.expr + ');')
      }
    }

    for (const b of raws) out.push(b.line)

    // A binding under the rule re-runs on its own triggers only (step 1.3): in
    // a shared render() a change to one binding's trigger re-ran every other.
    for (const b of reactive) {
      out.push(I + '$$runtime.render((__prev) => {')
      out.push(I + '  var __a; try { __a = ' + b.expr + '; } catch (e) { __a = $$runtime.contain(e, __prev.a); }')
      if (b.type === 'text') out.push(I + '  if (__prev.a !== __a) $$runtime.set_text(' + b.el + ', __prev.a = __a);')
      else out.push(I + '  if (__prev.a !== __a) $$runtime.set_attribute(' + b.el + ', \'' + b.name + '\', __prev.a = __a);')
      out.push(I + '}, { a: ' + (b.type === 'text' ? "' '" : 'null') + ' });')
    }

    output.push(...out)
  }

  return output.join('\n')
}


// ─── TEMPLATE HOISTING ────────────────────────────────────────────────────────
//
// Runs on the final compiled string after xBuild is completely done.
// Finds every htmlToFragment / htmlToFragmentClean call, deduplicates by
// template string, declares a module-scope const for each, and replaces
// call sites with the const name (or name.cloneNode(true) for the root).
//
// This avoids fighting xBuild's resolution order — the IR pipeline stays
// unchanged and we do one clean string pass at the very end.
//
// Call site semantics:
//   Named root:  const $$parentElement = $$runtime.htmlToFragment(`...`, 3);
//                → const $$parentElement = $tpl0.cloneNode(true);
//                (bit 1 of option = cloneNode was set for the root)
//   Inline:      $$runtime.makeBlock($$runtime.htmlToFragment(`...`), fn)
//                → $$runtime.makeBlock($tpl1, fn)
//                (makeBlock does its own .cloneNode(true) internally)

/*
 * A source position, carried INSIDE the emitted expression.
 *
 * Template expressions cannot be aligned the way a script line can: after
 * `xBuild` returns a string, `_renderGroup` folds a run of `bindText` calls
 * into one `render()` block and `_domTraversal` collapses a run of traversal
 * declarations, so the line an expression was written on does not survive and
 * neither does its text. A marker travels with the code through every one of
 * those passes because they concatenate what they fold, and it is read off the
 * FINISHED text and then removed.
 */
const MARK = /\/\*@m(\d+)\*\//g
const mark = (start) => (start == null ? '' : `/*@m${start}*/`)

/** Remove every position marker. Line count is unchanged — they are inline. */
export function stripSourceMarks(code) {
  return code.replace(MARK, '')
}

/**
 * Where each marker ended up, in the coordinates of the text handed in.
 * Read before stripping; stripping removes no newlines, so the line numbers
 * stay true afterwards.
 *
 * @returns {Array<{ genLine: number, srcOffset: number }>} 0-based genLine
 */
export function readSourceMarks(code) {
  const out = []
  const lines = code.split('\n')
  for (let i = 0; i < lines.length; i++) {
    for (const m of lines[i].matchAll(MARK)) out.push({ genLine: i, srcOffset: +m[1] })
  }
  return out
}

function hoistTemplates(code, hydratable) {
  const seen = new Map() // key → tplName
  const decls = []
  let idx = 0

  const getOrAdd = (tpl, flags) => {
    const key = `${tpl}|${flags}`
    if (!seen.has(key)) {
      const name = `$$tpl${idx++}`
      seen.set(key, name)
      // template(html, flags) returns a factory function — call it to clone
      decls.push(`var ${name} = $$runtime.template(\`${tpl}\`, ${flags});`)
    }
    return seen.get(key)
  }

  // Pass 1: named root — replace htmlToFragment call + cloneNode → template factory call
  code = code.replace(
    /const \$\$parentElement = \$\$runtime\.(htmlToFragment(?:Clean)?)\(`((?:[^`\\]|\\.)*)`,?\s*(\d+)?\);/g,
    (_, fn, tpl, opt) => {
      const optNum = opt ? parseInt(opt, 10) : 0
      const flags = (optNum & 2) ? 1 : 0  // TEMPLATE_FRAGMENT flag if requireFragment
      const name = getOrAdd(tpl, flags)
      return `const $$parentElement = ${name}();`  // factory call, no cloneNode
    }
  )

  // Pass 2: inline htmlToFragment calls (makeBlock etc.)
  code = code.replace(
    /\$\$runtime\.(htmlToFragment(?:Clean)?)\(`((?:[^`\\]|\\.)*)`,?\s*(\d+)?\)/g,
    (_, fn, tpl, opt) => {
      const optNum = opt ? parseInt(opt, 10) : 0
      const flags = (optNum & 2) ? 1 : 0
      return getOrAdd(tpl, flags)
    }
  )

  // A hydratable block body is adopted through its template's name, which
  // `_adoptRoots` matches and `root()` parses; an svg or text body left inline
  // was never adopted, and its walk ran over the server's markers (FJS-4598).
  if (hydratable) {
    code = code.replace(
      /makeBlock\(\$\$runtime\.(svgToFragment|createTextNode)\(`((?:[^`\\]|\\.)*)`(?:, \d+)?\)/g,
      (_, fn, tpl) => {
        const key = `${fn}|${tpl}`
        if (!seen.has(key)) {
          seen.set(key, `$$tpl${idx}`)
          decls.push(`var $$tpl${idx++} = () => $$runtime.${fn}(\`${tpl}\`);`)
        }
        return `makeBlock(${seen.get(key)}`
      }
    )
  }

  if (!decls.length) return code

  // A callback, not a replacement string: the declarations contain `$$tpl0` and
  // `$$runtime`, and in a replacement string every `$$` collapses to one `$`.
  return code.replace(
    /^((?:import\s+.+?from\s+'[^']+';[ \t]*\n)+)/m,
    (_m, imports) => `${imports}${decls.join('\n')}\n`
  )
}

// ─── 9. COMPILER PIPELINE ─────────────────────────────────────────────────────

export const version = '2.0.0'

/**
 * Determine whether a compiled Mesa component is fully static.
 *
 * A static component:
 *  - Has no reactive `let` variables (mutable signals)
 *  - Has no `export let` props (parent can push updates)
 *  - Has no `$:` watch handlers, path watches, or auto-tracked effects
 *  - Has no `$context` provides or consumes
 *  - Has no async derived `const` (would need runtime re-fetching)
 *  - Has no DOM event handlers (onclick)
 *  - Has no `{@attach}` lifecycle directives
 *  - Has no `bind:value` / `bind:group` (these require let, caught above)
 *
 * Props via `export const` and `export var` are fine — they are set once
 * at render time and never change.
 *
 * @param {object} analysis  ctx.analysis from analyzeScript
 * @param {object} dom       ctx.DOM from parseHTML
 * @returns {boolean}
 */
export function detectStatic(analysis, dom) {
  if (!analysis) return false

  const vars = Object.values(analysis.vars ?? {})

  // Any reactive let (non-prop) → not static
  if (vars.some((v) => v.kind === 'let' && !v.isProp)) return false

  // export let → parent can push updates → not static
  if (vars.some((v) => v.kind === 'let' && v.isProp)) return false

  // $: watch handlers, path watches, or auto-tracked effects → not static
  if ((analysis.watchHandlers?.length ?? 0) > 0) return false
  if ((analysis.watchPaths?.length   ?? 0) > 0) return false
  if ((analysis.effects?.length      ?? 0) > 0) return false

  // $context provides or consumes → not static
  if ((analysis.contextProvides?.length ?? 0) > 0) return false
  if (vars.some((v) => v.isContextConsume)) return false

  // async derived const → runtime re-fetching needed → not static
  if (vars.some((v) => v.isAsync)) return false
  // A call's state moves when the call does, and a static render shows 'idle'.
  if (analysis.asyncFns?.size) return false

  // DOM-level interactivity — walk template for event handlers and @attach
  if (dom && _domHasInteractivity(dom)) return false

  return true
}

/**
 * Walk the DOM AST and return true if any node has an event handler
 * (onclick) or an {@attach} directive — both require JS at runtime.
 */
function _domHasInteractivity(node) {
  if (!node || typeof node !== 'object') return false
  if (Array.isArray(node)) return node.some(_domHasInteractivity)

  // Check attributes on this node
  if (Array.isArray(node.attributes)) {
    for (const attr of node.attributes) {
      const name = attr.name ?? ''
      if (eventAttribute(name))      return true   // onclick etc.
      if (name === '{@attach}')      return true   // lifecycle attachment
      if (attr.raw?.startsWith('{@attach')) return true
    }
  }

  // A block keeps its branches under its own keys, and `parts` is a list for
  // {#if} and an object for {#await}.
  const { parts } = node
  const branches = Array.isArray(parts) ? parts.map((p) => p?.body) : [parts?.main, parts?.then, parts?.catch]
  return [node.children, node.body, node.mainBlock, node.elseBlock, node.elsePart, ...branches].some(_domHasInteractivity)
}

/**
 * Frontmatter in a .mesa file is METADATA, not template text.
 *
 * A `---` block at the top of a component is how a meta-framework states a
 * route's title, its render mode, its redirect. Mesa does not read those keys —
 * but it must not render them either, and it must not treat their presence as
 * "this file is Markdown" (compileSource used to, see the note there).
 *
 * The block is replaced by the same number of blank lines rather than deleted,
 * so every line number in a warning still points at the line the author wrote.
 * `cut` is how far every offset past it then falls short of the author's.
 *
 * @returns {{ body: string, frontmatter: object|undefined }}
 */
function stripFrontmatter(source) {
  // The empty block is its own form: without it, `---` twice ran on to the
  // next `---` in the page and took the markup between them.
  const match = /^---\r?\n(?:---[ \t]*(?:\r?\n|$)|([\s\S]*?)\r?\n---[ \t]*\r?\n?)/.exec(source)
  if (!match) return { body: source, frontmatter: undefined }

  const fm = {}
  for (const line of (match[1] ?? '').split(/\r?\n/)) {
    const colon = line.indexOf(':')
    if (colon === -1) continue
    const key = line.slice(0, colon).trim()
    if (key) fm[key] = line.slice(colon + 1).trim()
  }

  const blanks = match[0].split('\n').length - 1
  return { body: '\n'.repeat(blanks) + source.slice(match[0].length), frontmatter: fm, cut: match[0].length - blanks }
}

// `Map.mesa` emitted as `function Map` hides the global from its own script and
// from emitted code: `new Map()` there built the component, for ever.
const GLOBAL_OBJECTS = new Set([
  'Array', 'BigInt', 'Boolean', 'Date', 'Error', 'Function', 'Intl', 'JSON', 'Map', 'Math', 'Number',
  'Object', 'Promise', 'Proxy', 'RangeError', 'Reflect', 'RegExp', 'Set', 'String', 'Symbol',
  'SyntaxError', 'TypeError', 'URL', 'URLSearchParams', 'WeakMap', 'WeakRef', 'WeakSet',
])

// These are ordinary component names as well, so one is only given up where the
// file uses it as the global.
const GLOBAL_LOOKALIKES = new Set([
  'Audio', 'Blob', 'Comment', 'CustomEvent', 'Document', 'Element', 'Event', 'File', 'FormData', 'Headers',
  'History', 'Image', 'Location', 'Node', 'Notification', 'Option', 'Range', 'Request', 'Response', 'Selection',
  'Text', 'Worker',
])
const usesAsGlobal = (source, name) =>
  new RegExp(String.raw`(?:\b(?:new|instanceof)\s+${name}\b)|(?<![\w$.</])${name}\s*[.(]`).test(source ?? '')

function safeComponentIdent(name, ctx) {
  // A JS identifier may not START with a digit, and the character sweep that
  // produced `name` allows digits — every one of them is legal further along.
  // So `404.mesa` came through untouched and emitted
  // `export default function 404(__anchor, …)`, which the compiler reported
  // as fine and esbuild refused with six parse errors about a file nobody
  // wrote. That is Invariant 15's exact shape, and `404.mesa` is the ordinary
  // name for a static site's not-found page rather than an odd one.
  if (/^[0-9]/.test(name)) name = `_${name}`
  const taken = (n) => RESERVED_WORDS.has(n) || moduleScopeNames(ctx).has(n) || GLOBAL_OBJECTS.has(n)
  if (!taken(name) && !(GLOBAL_LOOKALIKES.has(name) && usesAsGlobal(ctx.source, name))) return name
  // Deterministic, and still legible in a stack trace: `new` → `new_Component`.
  let candidate = `${name}_Component`
  let n = 2
  while (taken(candidate)) {
    candidate = `${name}_Component${n++}`
  }
  return candidate
}

/** The `<script module>` parsed, or null: one that will not parse is reported elsewhere. */
function moduleScriptAst(ctx) {
  if (ctx._moduleAst !== undefined) return ctx._moduleAst
  const src = ctx.scriptModuleNodes?.[0]?.content
  let ast = null
  try { if (src) ast = acorn.parse(src, { sourceType: 'module', ecmaVersion: 'latest' }) } catch {}
  return ctx._moduleAst = ast
}

/** The names a `<script module>` declares, its imports included. */
function moduleNames(ast) {
  const names = scopeNames(ast.body.map((n) => n.declaration ?? n))
  for (const n of ast.body) if (n.type === 'ImportDeclaration') for (const s of n.specifiers) names.add(s.local.name)
  return names
}

/** The first member of `door` read off a `$` nothing around it declares. */
function doorReach(n, door) {
  if (/Function/.test(n.type) && declaredIn(n).has('$')) return null
  if (n.type === 'MemberExpression' && !n.computed && n.object.type === 'Identifier' && n.object.name === '$' && door.has(n.property.name)) return n.property.name
  for (const k of childNodes(n)) { const hit = doorReach(k, door); if (hit) return hit }
  return null
}

/**
 * Top-level bindings the emitted module already has, so the component
 * function can avoid them: everything <script module> declares, and the
 * instance script's IMPORTS — hoisted to module scope, so a tree importing
 * its own file (FJS-1751) or Form.mesa importing the kit's Form (FJS-2018)
 * redeclared the component and failed only at `vite build`. The instance
 * script's other declarations live inside the component function.
 */
function moduleScopeNames(ctx) {
  if (ctx._moduleScopeNames) return ctx._moduleScopeNames
  const names = new Set()
  for (const imp of ctx.analysis?.imports ?? []) {
    for (const sp of imp.specifiers ?? []) if (sp.local?.name) names.add(sp.local.name)
  }
  const ast = moduleScriptAst(ctx)
  if (ast) {
    for (const node of ast?.body ?? []) {
      const collect = (d) => {
        if (!d) return
        if (d.type === 'Identifier') names.add(d.name)
        else if (d.type === 'ObjectPattern') d.properties.forEach(p => collect(p.value ?? p.argument))
        else if (d.type === 'ArrayPattern') d.elements.forEach(collect)
        else if (d.type === 'AssignmentPattern') collect(d.left)
        else if (d.type === 'RestElement') collect(d.argument)
      }
      if (node.type === 'VariableDeclaration') node.declarations.forEach(d => collect(d.id))
      else if (node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') collect(node.id)
      else if (node.type === 'ImportDeclaration') node.specifiers.forEach(s => collect(s.local))
      else if (node.type === 'ExportNamedDeclaration') {
        const d = node.declaration
        if (d?.type === 'VariableDeclaration') d.declarations.forEach(x => collect(x.id))
        else if (d) collect(d.id)
        node.specifiers?.forEach(s => collect(s.exported))
      }
    }
  }
  ctx._moduleScopeNames = names
  return names
}

/** Stage of compile: strips frontmatter, merges the defaults into config and builds the compile context. */
function createCompileContext(source, config) {
  // Strip before anything reads `source`: the parser would otherwise emit the
  // block as a static text node — `--- title: Catalog render: static ---`
  // rendered at the top of the page — which is what a prerendered Sierra route
  // did before this existed.
  const _fm = stripFrontmatter(source)
  source = _fm.body

  config = Object.assign(
    {
      compact: true,
      css: true,
      debug: true,
      hideLabel: false,
      passClass: true,
      preserveComments: false,
      debugLabel: false,
      autoimport: null,
      plugins: [],
      warning: (w) => console.warn('!', w.message || w)
    },
    config
  )

  // Where each element was written, stamped into the template. On in dev unless
  // the caller says otherwise, because the affordance it feeds — click a node,
  // open the line — is worthless if an app has to know to ask for it.
  if (config.loc === undefined) config.loc = !!config.dev

  // `writtenIn` is the file a generated template stands for, `at(offset)` a
  // place in this source as one in that file; `compileMd` hands it over.
  const { writtenIn } = config
  const _locatorOf = () => {
    if (!writtenIn) return makeLocator(source)
    const locate = makeLocator(writtenIn.source)
    return (index) => locate(writtenIn.at(index))
  }
  const _locate = config.loc ? _locatorOf() : null
  let _diagLocate = null
  const _locFile = locFileOf(config)

  const ctx = {
    config,
    uniqIndex: 0,
    warning: config.warning,
    /** `File.mesa:line:column` for a parse-node offset, or null when off. */
    locOf(index) {
      if (!_locate || index == null || !_locFile) return null
      const { line, column } = _locate(index)
      // A caller that rewrote the file before handing it over (Sierra injects
      // imports and props) says which line of the FILE each line it handed
      // over came from; without it the editor opens a line or two off.
      return `${_locFile}:${config.locLines?.[line - 1] ?? line}:${column}`
    },
    /** `File.mesa:line:column` for a `line:column` the caller already worked out, or null when off. */
    locIn(lineColumn) {
      return _locate && _locFile ? `${_locFile}:${lineColumn}` : null
    },
    /**
     * The same, for an error message rather than for `data-fjs-loc`. It does
     * not consult `config.loc`: that switch is a dev affordance and a
     * diagnostic naming no line is one nobody can act on.
     */
    posOf(index) {
      if (index == null) return null
      _diagLocate ??= _locatorOf()
      const { line, column } = _diagLocate(index)
      return `${_locFile || '<mesa>'}:${config.locLines?.[line - 1] ?? line}:${column}`
    },
    // Present only when the file carried a `---` block. A caller that keeps its
    // own frontmatter parser (Sierra's scanner does) is unaffected; a caller
    // that has only the compiled ctx can now see what the file declared.
    frontmatter: _fm.frontmatter,
    frontmatterCut: _fm.cut ?? 0,
    source,

    buildBlock: function (...a) {
      return buildBlock.call(this, ...a)
    },
    makeifBlock: function (...a) {
      return makeifBlock.call(this, ...a)
    },
    makeKeyBlock: function (...a) {
      return makeKeyBlock.call(this, ...a)
    },
    makeSnippet: function (...a) {
      return makeSnippet.call(this, ...a)
    },
    makeRenderTag: function (...a) {
      return makeRenderTag.call(this, ...a)
    },
    makeEachBlock: function (...a) {
      return makeEachBlock.call(this, ...a)
    },
    makeVirtualEachBlock: function (...a) {
      return makeVirtualEachBlock.call(this, ...a)
    },
    makeAwaitBlock: function (...a) {
      return makeAwaitBlock.call(this, ...a)
    },
    attachSlot: function (...a) {
      return attachSlot.call(this, ...a)
    },
    makeComponent: function (...a) {
      return makeComponent.call(this, ...a)
    },
    bindProp: function (...a) {
      return bindProp.call(this, ...a)
    },
    inspectProp: function (...a) {
      return inspectProp.call(this, ...a)
    },
    parseText: function (...a) {
      return parseText(...a)
    },
    makeFragment: null,

    inuse: {},
    delegatedEvents: new Set(),  // event names to wire via root delegation
    localSnippetNames: new Set(), // names of locally-declared {#snippet} blocks

    require(...args) {
      for (const name of args) {
        if (this.inuse[name] == null) this.inuse[name] = 0
        this.inuse[name]++
      }
    },

    detectDependency(data) {
      const check = (name) => {
        if (typeof name === 'string') {
          if (name.includes('$$props')) this.require('$props')
          if (name.includes('$$attributes')) this.require('$attributes')
          if (name.includes('$$emit')) this.require('$emit')
          if (name.includes('$context')) this.require('$context')
          if (name.includes('$.transition') || name.includes('$.entrance') ||
              name.includes('$.fade') || name.includes('$.slide') || name.includes('$.fly')) this.require('$mesa')
        }
      }
      if (typeof data === 'string') check(data)
      else if (data?.parts)
        data.parts.forEach((p) => {
          if (p.type === 'exp' || p.type === 'js') check(p.value)
        })
    },

    DOM: null,
    script: null,
    analysis: null,
    styleNodes: null,
    css: null,

    // ctx.accessors / ctx.setters are populated by emitScript().
    accessors: null,
    setters: null,
    scriptAccessors: null, // the accessors as the script left them (templateBinds)

    module: {
      top: xNode.block(),
      head: xNode.block(),
      code: xNode.block(),
      body: xNode.block()
    },
    result: null
  }

  return ctx
}

/** Stage of compile: parses the HTML into `ctx.DOM`, placing a parse error in the file. */
async function parseTemplate(ctx, hook) {
  const { source } = ctx

  // ── Parse HTML ────────────────────────────────────────────────────────────
  await hook('dom:before')
  use_context(ctx, () => {
    // The parser knows the offset and cannot know the filename. This is the one
    // place both are in scope, so it is where an offset becomes a place.
    try {
      ctx.DOM = parseHTML(source)
    } catch (caught) {
      const e = typeof caught === 'string' ? new Error(caught) : caught
      const at = e.pos != null ? ctx.posOf(e.pos) : null
      if (at && !e._located) {
        e.message = `${withoutParserPlace(e.message)} — ${at}`
        e._located = true
      }
      throw e
    }
  })
  await hook('dom')
}

/** Stage of compile: splits the top-level script, module-script and style nodes out of the DOM and refuses what a block may not hold. */
function collectBlocks(ctx) {
  ctx.scriptNodes = []
  ctx.scriptModuleNodes = []
  ctx.styleNodes = []
  ctx.DOM.body = ctx.DOM.body.filter((n) => {
    if (n.type === 'script') {
      ctx.scriptNodes.push(n)
      return false
    }
    if (n.type === 'script-module') {
      ctx.scriptModuleNodes.push(n)
      return false
    }
    if (n.type === 'style') {
      ctx.styleNodes.push(n)
      return false
    }
    return true
  })

  assert(ctx.scriptNodes.length <= 1, 'Only one <script> block per component')
  assert(ctx.scriptModuleNodes.length <= 1, 'Only one <script module> block per component')

  // `lang` / `language` / `type` decide how the parser READS a block, and a
  // value that is not JavaScript makes it read the body as raw text. It was
  // then handed to acorn anyway and traded for an empty program on the first
  // type annotation, so `<script lang="ts">` was not unsupported — it was
  // unnoticed, and the component shipped referencing names it no longer had.
  for (const node of [...ctx.scriptNodes, ...ctx.scriptModuleNodes]) {
    for (const a of node.attributes ?? []) {
      if (!['lang', 'language', 'type'].includes(a.name)) continue
      const v = String(a.value ?? '')
      if (!v) continue
      if (v.includes('javascript') || v.includes('ecmascript')) continue
      throw new Error(
        `<script ${a.name}="${v}"> — Mesa compiles JavaScript only, and this block ` +
        `would be dropped whole. Remove the attribute` +
        (v === 'module' ? `; a module block is spelled <script module>.` : '.') +
        placeOf(ctx, node)
      )
    }
  }

  // `$` is the component instance's door and a <script module> block runs once
  // at import, outside any instance — there is nothing there for it to open.
  // Refused by name rather than left to fail as `$ is not defined` in a browser,
  // which names neither the cause nor the way out (FJS-D132).
  {
    const DOOR = [
      'props', 'attributes', 'slots', 'option', 'emit', 'context', 'async',
      'onMount', 'onDestroy', 'onCleanup', 'mounted', 'inspect', 'tick',
      'transition', 'entrance', 'fade', 'slide', 'fly', 'after', 'every',
      'sleep', 'measure', 'viewport', 'focus',
    ]
    const ast = moduleScriptAst(ctx)
    const reached = ast && !moduleNames(ast).has('$') && doorReach(ast, new Set(DOOR))
    if (reached) {
      throw new Error(
        `'$.${reached}' is not available in <script module> — '$' is the component ` +
        `instance's door and a module block runs once, outside any instance. ` +
        `Import what you need from '@frontierjs/mesa/runtime' instead.`
      )
    }
  }

  // A <script module> may export what it likes EXCEPT a default: the emitted
  // module already carries `export default function <Component>`, so a second
  // one is a duplicate acorn refuses — a syntax error in generated code, from a
  // compile that reported success.
  {
    const ast = moduleScriptAst(ctx)
    if (ast) {
      const asDefault = (s) => (s.exported.name ?? s.exported.value) === 'default'
      if (ast.body.some((n) => n.type === 'ExportDefaultDeclaration' || (n.exported && asDefault(n)) || n.specifiers?.some((s) => s.exported && asDefault(s)))) {
        throw new Error(
          `<script module> cannot 'export default' — the component is the module's ` +
          `default export. Give it a name: 'export const x = …'.` +
          placeOf(ctx, ctx.scriptModuleNodes[0])
        )
      }
    }
  }
}

/**
 * Writes the `<tbody>` a browser implies around a `<tr>` directly in a
 * `<table>`. Without it the compiled node walk is one level off and the server's
 * markup does not parse back to the tree hydration expects. A block whose markup
 * is all rows goes inside with them.
 */
function lowerTableRows(list) {
  for (const n of list ?? []) {
    for (const inner of childLists(n)) lowerTableRows(inner)
    if (n.type === 'node' && n.name === 'table' && n.body) n.body = wrapRows(n.body)
  }
}

function childLists(n) {
  const lists = [n.body, n.mainBlock, n.elseBlock, n.elsePart]
  if (Array.isArray(n.parts)) lists.push(...n.parts.map((p) => p?.body))
  else if (n.parts) lists.push(...Object.values(n.parts))
  return lists.filter(Array.isArray)
}

const ROW_BLOCKS = new Set(['if', 'each', 'key', 'await'])

// 'row' produces only <tr>, 'gap' produces no element, 'other' is anything else.
function rowKind(n) {
  if (n.type === 'comment' || n.type === 'snippet') return 'gap'
  if (n.type === 'text') return n.value.trim() ? 'other' : 'gap'
  if (n.type === 'systag') return n.value.startsWith('@const') ? 'gap' : 'other'
  if (n.type === 'node') return n.name === 'tr' ? 'row' : 'other'
  if (!ROW_BLOCKS.has(n.type)) return 'other'
  const kinds = childLists(n).flat().map(rowKind)
  if (kinds.includes('other')) return 'other'
  return kinds.includes('row') ? 'row' : 'gap'
}

function wrapRows(body) {
  const kinds = body.map(rowKind)
  const out = []
  for (let i = 0; i < body.length; i++) {
    if (kinds[i] !== 'row') { out.push(body[i]); continue }
    let last = i
    for (let j = i + 1; j < body.length && kinds[j] !== 'other'; j++) if (kinds[j] === 'row') last = j
    out.push({
      type: 'node', name: 'tbody', openTag: '<tbody>', attributes: [], classes: new Set(),
      start: body[i].start, end: body[i].start, closedTag: false, voidTag: false,
      body: body.slice(i, last + 1),
    })
    i = last
  }
  return out
}

/** Stage of compile: compacts the DOM and lowers its slots; returns the slot reads. */
async function lowerTemplateSlots(ctx, hook) {
  const { config } = ctx

  await hook('dom:after')

  if (config.compact) compactDOM(ctx.DOM, config.compact === 'full', config.pathInterpolation === true)
  const { reads: slotReads, renders: slotRenders } = lowerSlots(ctx, ctx.DOM.body)
  ctx.slotRenders = slotRenders
  // Only an HTML parser implies a <tbody>; a host target paints what is written.
  const target = TARGETS[config.target]
  if (!target || target.mode === 'string') lowerTableRows(ctx.DOM.body)

  return slotReads
}

/** Stage of compile: rewrites and parses the script, then records its root variables and functions. */
async function parseScript(ctx, hook, slotReads) {
  const { source } = ctx

  // ── Parse + analyze script ────────────────────────────────────────────────
  await hook('js:before')
  let rawScript = declareSlotProps(ctx.scriptNodes[0]?.content || '', slotReads)
  // Where the script body begins in the `.mesa`, so acorn's offsets can be put
  // back onto the file. `readTag` leaves `end` at the character after `>`.
  const _scriptStart = ctx.scriptNodes[0]?.end ?? null
  // The `$.context` rewrite below splices the script; these edits put an
  // offset into the result back onto the author's text.
  let _scriptEdits = []

  // ── the bare spelling is gone (FJS-D132 phase 4) ─────────────────────────
  // `$$onMount` and its eleven siblings are reached through the door now. This
  // runs on the ORIGINAL script, before the `$.context` → `$context` rewrite
  // below turns the new spelling into the old one.
  //
  // A name the author declared themselves is left alone: `function f() { const
  // $$props = 1; return $$props }` is an ordinary local in a nested scope, which
  // the factory-scope collision check deliberately permits. Declared-anywhere
  // is a coarser test than proper scope resolution and is the right side to err
  // on — it declines to refuse rather than refusing something legal.
  {
    const bareUse = refuseBareBuiltins(rawScript, source, ctx)
    if (bareUse) throw new Error(bareUse)
    const doorUse = refuseCompiledDoorInTemplate(source)
    if (doorUse) throw new Error(doorUse)
  }

  // ── `$.x` → `$x`, for the four that are more than a property read ─────────
  // Most of the door is plain values on a real object, so `$.props` and
  // `$.onMount` need nothing here. These four are compiled rather than read:
  // `$context.k = v` becomes a $$ctxProvide call, `$$inspect` is tracked and then
  // stripped when debug is off, `$$mounted` is counted for its one-per-component
  // rule, and `$$async.x` is generated per awaited variable. Left as member
  // access they would all compile and none would do its job — `$.context.k = 1`
  // would quietly assign to the shared context object.
  //
  // Found on the AST rather than the text so a `'$.context'` inside a string
  // is not caught, then spliced over the member expression's own span so the
  // rest of the script keeps its formatting. Gated on the substring so a
  // component that does not use the door is not reparsed at all.
  const COMPILED_DOOR = ['context', 'inspect', 'mounted']
  if (COMPILED_DOOR.some((n) => rawScript.includes('$.' + n))) {
    try {
      const ast = acorn.parse(rawScript, { sourceType: 'module', ecmaVersion: 'latest' })
      const edits = []
      const walk = (node) => {
        if (!node || typeof node !== 'object') return
        for (const key of Object.keys(node)) {
          const child = node[key]
          if (Array.isArray(child)) child.forEach(walk)
          else if (child && typeof child === 'object' && child.type) {
            if (
              child.type === 'MemberExpression' && !child.computed &&
              child.object?.type === 'Identifier' && child.object.name === '$' &&
              COMPILED_DOOR.includes(child.property?.name)
            ) {
              edits.push({ start: child.start, end: child.end, text: '$' + child.property.name })
            } else walk(child)
          }
        }
      }
      walk(ast)
      if (edits.length) {
        rawScript = spliceEdits(rawScript, edits)
        _scriptEdits = edits
      }
    } catch {
      // A script that will not parse is reported by the parse below; leaving
      // rawScript untouched keeps that one message rather than adding a second.
    }
  }

  let scriptAST
  let scriptParseError = null
  try {
    scriptAST = acorn.parse(rawScript, { sourceType: 'module', ecmaVersion: 'latest' })
  } catch (e) {
    // An empty program is not a degraded compile, it is a different component:
    // the template is compiled against a script that declares nothing, so
    // `{n}` and `onclick={bump}` are emitted for a `let n` and a `function
    // bump` that have silently stopped existing and the browser throws
    // ReferenceError at mount. This was a warning, and `analysis.errors` is
    // the only channel that fails a build.
    scriptAST = { type: 'Program', body: [], sourceType: 'module' }
    // acorn's offset is into the script body; `_scriptStart` puts it back onto
    // the `.mesa` so the line named is the line the author is looking at.
    const at = (e.pos == null || _scriptStart == null)
      ? null
      : ctx.posOf(_scriptStart + unspliceOffset(e.pos, _scriptEdits))
    scriptParseError = `<script> does not parse: ${at ? withoutParserPlace(e.message) : e.message}${at ? ` — ${at}` : ''}`
  }

  ctx.script = {
    source: rawScript,
    ast: scriptAST,
    rootVariables: {},
    rootFunctions: {},
    // A script offset as File.mesa:line:column, or null when there is no script.
    posOf: (offset) => _scriptStart == null
      ? null
      : ctx.posOf(_scriptStart + unspliceOffset(offset, _scriptEdits))
  }
  scriptAST.body.forEach((n) => {
    // `export function f()` declares f exactly as `function f()` does — the
    // export only adds it to the instance API.
    if (n.type === 'ExportNamedDeclaration' && n.declaration?.type === 'FunctionDeclaration') {
      ctx.script.rootFunctions[n.declaration.id.name] = true
    }
    if (n.type === 'FunctionDeclaration') ctx.script.rootFunctions[n.id.name] = true
    if (n.type === 'VariableDeclaration')
      n.declarations.forEach((d) => {
        if (d.id.name) ctx.script.rootVariables[d.id.name] = true
        if (d.init?.type === 'ArrowFunctionExpression')
          ctx.script.rootFunctions[d.id.name] = true
      })
  })

  return { rawScript, scriptAST, scriptParseError, _scriptStart, _scriptEdits }
}

/** Stage of compile: analyzes the script and gathers every diagnostic found before the template build. */
function runAnalysis(ctx, script) {
  const { rawScript, scriptAST, scriptParseError, _scriptStart, _scriptEdits } = script

  try {
    ctx.analysis = analyzeScript(rawScript, scriptAST, ctx.config)
  } catch (e) {
    const at = e.pos != null && !e._located ? ctx.script.posOf(e.pos) : null
    if (at) {
      e.message = `${e.message} — ${at}`
      e._located = true
    }
    throw e
  }
  // A script diagnostic may carry the offset it happened at. Only here are the
  // filename and the script's own start in scope, so the offset becomes a
  // `File.mesa:line:column` on the way out — the same shape the template's
  // parse errors take below.
  ctx.analysis.errors = ctx.analysis.errors.map((e) => {
    if (typeof e === 'string') return e
    const at = (e.pos != null && _scriptStart != null)
      ? ctx.posOf(_scriptStart + unspliceOffset(e.pos, _scriptEdits))
      : null
    return at ? `${e.message} — ${at}` : e.message
  })
  if (scriptParseError) ctx.analysis.errors.push(scriptParseError)

  // Parse-time errors join the list here; everything the template build finds
  // joins it later. Nothing is reported until `reportAnalysis()` runs at the
  // end — see there for why.
  if (ctx.DOM._parseErrors?.length) {
    ctx.DOM._parseErrors.forEach((e) => {
      if (typeof e === 'string') return ctx.analysis.errors.push(e)
      const at = e.pos != null ? ctx.posOf(e.pos) : null
      ctx.analysis.errors.push(at ? `${e.message} — ${at}` : e.message)
    })
  }

  checkTemplateNamesBound(ctx, rawScript)
  checkModuleScriptBound(ctx)
  checkSnippetNames(ctx)

  // A <style> block is extracted from the TOP LEVEL of the component only (the
  // filter above does not recurse). One nested inside a block — a {#snippet},
  // an {#if}, an {#each} — was neither collected as component CSS nor left in
  // the template: it vanished, with no error and no warning. A REPL example
  // shipped a spinner whose @keyframes never existed, and looked fine.
  //
  // A nested <script> is the same shape one element along and was worse: the
  // parser marks it a script node at any depth, the template build drops every
  // script node, and only TOP-LEVEL ones are collected as the component's
  // script — so the block vanished with nothing said, and whatever it declared
  // was still read by the template as a free variable.
  const _warnNestedBlock = (body) => {
    if (!Array.isArray(body)) return
    for (const n of body) {
      if (!n || typeof n !== 'object') continue
      const at = n.start != null ? ctx.posOf(n.start) : null
      const where = at ? ` — ${at}` : ''
      if (n.type === 'style') {
        ctx.analysis.warnings.push(
          '<style> must be at the top level of the component. This one is nested ' +
          'inside a block and is DROPPED — its rules never reach the page.' + where)
        continue
      }
      if (n.type === 'script' || n.type === 'script-module') {
        ctx.analysis.warnings.push(
          '<script> must be at the top level of the component. This one is nested ' +
          'inside a block and is DROPPED — it never runs, and anything it declares ' +
          'is read by the template as an undeclared variable.' + where)
        continue
      }
      _warnNestedBlock(n.body)
      _warnNestedBlock(n.mainBlock)
      _warnNestedBlock(n.elsePart?.body ?? n.elsePart)
      _warnNestedBlock(n.elseBlock?.body ?? n.elseBlock)
      if (Array.isArray(n.parts)) n.parts.forEach((p) => _warnNestedBlock(p.body))
      else if (n.parts) for (const k of ['main', 'then', 'catch']) _warnNestedBlock(n.parts[k])
    }
  }
  _warnNestedBlock(ctx.DOM.body)
}

/** Stage of compile: requires the runtime pieces the script and template reach for through `$`. */
function requireRuntimeFeatures(ctx, rawScript, scriptAST) {
  const { source } = ctx

  // One spelling now, so one rule: a member is in use when the door is reached
  // for it. The five animation helpers used to be a hand-listed OR chain of
  // their own and are ordinary members of the same list.
  // Either spelling counts as a use. The bare one needs a boundary on both
  // sides: `$props` is a substring of `$$props`, which is the compiler's own
  // name for the same value and must not be read as the author reaching for it.
  const bareRx = (name) => new RegExp(String.raw`(?<![\w$])\$${name}\b`)
  const reaches = (name) => {
    if (rawScript.includes('$.' + name) || source.includes('$.' + name)) return true
    if (!SUGAR_MEMBERS.includes(name)) return false
    const rx = bareRx(name)
    return rx.test(rawScript) || rx.test(templateExpressions(source))
  }

  if ([...DOOR_MEMBERS, 'transition', 'entrance', 'fade', 'slide', 'fly', 'measure', 'viewport', 'focus'].some(reaches)) {
    ctx.require('$mesa')
  }
  if (DECLARED_TIMER_RX.test(rawScript)) {
    ctx.require('$mesa')
    ctx.require('$timers')
  }
  // A sleep is awaited after an `await` or in a handler, where no owner is
  // current to cancel it, so the instance binds its own at setup (`FJS-D2063`).
  if (reaches('sleep')) {
    ctx.require('$mesa')
    ctx.require('$sleep')
  }

  warnRawTimers(ctx, scriptAST)

  // Detect $context usage — contextProvide/contextRead injected as locals.
  if (reaches('context')) {
    ctx.require('$contextFns')
  }

  // detectDependency only runs during template processing, so a use inside a
  // script function needs this scan of the source as well.
  if (reaches('emit'))       ctx.require('$emit')
  if (reaches('props'))      ctx.require('$props')
  if (reaches('attributes')) ctx.require('$attributes')
  if (reaches('slots'))      ctx.require('$slots')

  // The bare aliases are emitted only where the bare spelling is the one used,
  // so a component written entirely against the door carries no extra line.
  for (const m of SUGAR_MEMBERS) {
    if (bareRx(m).test(rawScript) || bareRx(m).test(templateExpressions(source))) {
      ctx.require('$sugar_' + m)
      if (m === 'props' || m === 'attributes' || m === 'slots') ctx.require('$' + m)
    }
  }
  if (reaches('inspect') && ctx.config.debug !== false) ctx.require('$inspect')

  // `$.mounted` and `$.context` are compiled, so their locals are emitted only
  // where a shape the compiler wires was found — and every OTHER shape used to
  // emit a reference to a local nothing declared (`FJS-477`). Asked of the AST
  // the rewrite produced rather than of the text, so the refusal covers the
  // spellings a regex demanding `const NAME = $mounted(` fell straight through.
  {
    const { mountedVars, needsContextLocal } = refuseCompiledDoorMisuse(scriptAST)
    if (mountedVars.length > 1) {
      ctx.analysis.errors.push(
        `$.mounted() may only be called once per component. Use Promise.all inside a single $.mounted for multiple operations.`
      )
    }
    if (mountedVars.length >= 1) {
      ctx.analysis.mountedVar = mountedVars[0]
      ctx.require('$mounted')
    }
    // The runtime object survives the rewrite and needs its local; the sugar
    // does not, having been compiled into $$ctxRead/$$ctxProvide calls.
    if (needsContextLocal || /(?<![\w$])\$\.context\.(use|provide)\b/.test(templateExpressions(source))) {
      ctx.require('$context')
    }
  }
}

/** Stage of compile: refuses an `$async.<name>` read that names no async state and records the async functions. */
function checkAsyncStateReads(ctx, scriptAST) {
  const { source } = ctx

  // RULE 16: `$async.<name>` exists for an awaited top-level `const` and for a
  // top-level `async function`, and for nothing else. A read of any other name
  // compiled to a bare `$async.n.error` and failed on the page (`FJS-1720`).
  // A function gets its state only where it is read, so one nobody reads
  // compiles exactly as it always did.
  {
    const reads = asyncStateReads(scriptAST, source)
    const asyncFns = new Map()
    if (reads.size) {
      const fns = new Map()
      for (const n of scriptAST.body) {
        const d = n.type === 'ExportNamedDeclaration' ? n.declaration : n
        if (d?.type === 'FunctionDeclaration' && d.id) fns.set(d.id.name, d)
      }
      const vars = ctx.analysis.vars || {}
      for (const [name, { errorInTemplate, fields }] of reads) {
        const fn = fns.get(name)
        // A function's state has no run of its own to repeat, so `.refresh()`
        // on it was a TypeError on the click.
        const isFn = fn?.async && !fn.generator
        if (fields.has('refresh') && isFn) {
          ctx.analysis.errors.push(
            `\`$async.${name}.refresh()\` re-runs an awaited top-level \`const ${name} = await …\`, ` +
            `and '${name}' is a function (RULE 16). A function's state has \`.for(key)\`, not ` +
            `\`.refresh()\`; call \`${name}()\` again.`
          )
          continue
        }
        if (vars[name]?.isAsync) continue
        if (isFn) {
          asyncFns.set(name, { handled: errorInTemplate })
          continue
        }
        const arrow = vars[name]?.initNode
        const hint = fn?.generator
          ? ` '${name}' is an async generator, which has no single call to record.`
          : arrow && /^(ArrowFunctionExpression|FunctionExpression)$/.test(arrow.type)
            ? ` '${name}' is a function held in a variable; declare it \`async function ${name}() { … }\`.`
            : ''
        ctx.analysis.errors.push(
          `\`$async.${name}\` names no async state. It exists for an awaited top-level ` +
          `\`const ${name} = await …\` and for a top-level \`async function ${name}()\`, ` +
          `and '${name}' is neither (RULE 16).${hint}`
        )
      }
    }
    ctx.analysis.asyncFns = asyncFns
    ctx.analysis.unshownAsync = refuseUnhandledFailures(ctx, reads)
    refuseUnheldLoads(ctx, reads)
  }
}

/** Stage of compile: marks a static component and collects the island components. */
function detectStaticAndIslands(ctx) {
  // ── Detect static component ───────────────────────────────────────────────
  // A component is static when it has no reactive state, no event handlers,
  // no watch/effects, no context, and no async derivations.
  // Static components can be rendered to HTML strings with no JS.
  ctx.isStatic = detectStatic(ctx.analysis, ctx.DOM)

  // ── Collect island components (client:* directives) ───────────────────────
  // Walk the DOM and collect every component tag that carries a client:*
  // attribute. Exposed as ctx.islands for meta-frameworks like Sierra.
  //
  // ctx.islands: Array<{
  //   component: string,          // PascalCase component name e.g. 'Counter'
  //   directive: string,          // 'idle' | 'load' | 'visible' | 'media' | 'static'
  //   media?: string,             // media query string for client:media="(...)"
  //   props: Record<string, any>, // static prop values at the call site
  //   specifier?: string,         // the module it was imported from, verbatim
  // }>
  //
  // `specifier` exists so a consumer can get from a marker's component NAME
  // back to a module to import. The compiler is the only place that knows the
  // mapping — it has the import declarations right here — and the alternative
  // is every meta-framework re-parsing the source with its own regex, which
  // would also get `import Counter as Tally from …` wrong.
  const _importedFrom = new Map()
  for (const imp of ctx.analysis?.imports ?? []) {
    for (const s of imp.specifiers ?? []) {
      if (s.local?.name) _importedFrom.set(s.local.name, imp.source?.value)
    }
  }
  ctx.islands = [];
  (function walkForIslands(nodes) {
    if (!nodes) return
    for (const n of (Array.isArray(nodes) ? nodes : [nodes])) {
      if (!n || typeof n !== 'object') continue
      if (n.type === 'node' && n.name && /^[A-Z]/.test(n.name)) {
        const clientAttr = (n.attributes || []).find(a => a.name?.startsWith('client:'))
        if (clientAttr) {
          const directive = clientAttr.name.slice('client:'.length)
          const entry = { component: n.name, directive }
          if (directive === 'media' && clientAttr.value) {
            entry.media = clientAttr.value.replace(/^["']|["']$/g, '')
          }
          // Collect static string/number/boolean prop values (non-expression attrs)
          const props = {}
          for (const a of (n.attributes || [])) {
            if (a.name.startsWith('client:') || eventAttribute(a.name) ||
                a.name.startsWith('bind:')) continue
            if (a.type !== 'exp' && a.value != null) props[a.name] = a.value
          }
          if (Object.keys(props).length) entry.props = props
          const spec = _importedFrom.get(n.name)
          if (spec) entry.specifier = spec
          ctx.islands.push(entry)
        }
      }
      // A branch is not `body`: an island under {#if} or {#each} was rendered
      // with its marker and left out of the bundle, so it never mounted.
      for (const k of ['body', 'mainBlock', 'elseBlock', 'elsePart']) walkForIslands(n[k])
      if (Array.isArray(n.parts)) for (const p of n.parts) walkForIslands(p?.body)
      else if (n.parts && typeof n.parts === 'object') for (const v of Object.values(n.parts)) if (Array.isArray(v)) walkForIslands(v)
    }
  })(ctx.DOM?.body)

  if (ctx.config?.hydratable && !TARGETS[ctx.config.target]) ctx.lazyIslands = lazyIslandImports(ctx)
}

/**
 * Under the flag, the imports a client compile turns into `import()` so a
 * `client:*` component is its own chunk, fetched on its trigger (`FJS-D2174`).
 * A static import left beside the `import()` puts the code back in the page's
 * bundle, so a name qualifies only when the source names it nowhere but its one
 * import and its `client:*` tags. Over-counting keeps the static import, which
 * costs the split and never a missing component.
 * @returns {Map<string, { specifier: string, member: string, decl: object }>}
 */
function lazyIslandImports(ctx) {
  const lazy = new Map()
  const src = (ctx.source ?? '').replace(/<!--[\s\S]*?-->/g, '')
  const count = (re) => (src.match(re) ?? []).length
  for (const name of new Set(ctx.islands.map((i) => i.component))) {
    const decl = (ctx.analysis?.imports ?? []).find((d) => d.specifiers?.some((s) => s.local?.name === name))
    const spec = decl?.specifiers.length === 1 ? decl.specifiers[0] : null
    if (!spec || spec.type === 'ImportNamespaceSpecifier' || typeof decl.source?.value !== 'string') continue
    const opens = count(new RegExp(`<${name}(?![\\w$.-])`, 'g'))
    const closes = count(new RegExp(`</${name}(?![\\w$.-])`, 'g'))
    const sites = ctx.islands.filter((i) => i.component === name).length
    const word = new RegExp(`(?<![\\w$.])${name}(?![\\w$])`, 'g')
    const words = count(word) - (decl.source.value.match(word) ?? []).length
    if (opens !== sites || words !== 1 + opens + closes) continue
    const member = spec.type === 'ImportDefaultSpecifier' ? 'default' : (spec.imported?.name ?? spec.imported?.value)
    lazy.set(name, { specifier: decl.source.value, member, decl })
  }
  return lazy
}

/** Stage of compile: extracts and processes the component CSS. */
function processStyles(ctx) {
  // ── Process CSS ───────────────────────────────────────────────────────────
  use_context(ctx, () => processCSS(ctx))
  if (ctx.css.active()) ctx.css.process()
}

/** Stage of compile: emits the instance script and its transforms. */
function emitInstanceScript(ctx) {
  // ── Emit script ───────────────────────────────────────────────────────────
  // Must run BEFORE buildRuntime so ctx.accessors/setters are available when
  // buildBlock processes template expressions.
  use_context(ctx, () => {
    emitScript(ctx)
    emitTransforms(ctx)
  })
}

/** Stage of compile: lowers the template to the IR. */
function lowerTemplate(ctx) {
  // ── Lower the template to the IR ─────────────────────────────────────────
  // Every target, every compile: a node with no lowering is named in the tree
  // rather than dropped, which is what a portability report reads.
  use_context(ctx, () => { ctx.ir = lower(ctx) })
}

/** Stage of compile: builds the template block for the target. */
async function buildTemplate(ctx, hook) {
  const { config } = ctx

  // ── Build runtime (the template block, per target) ────────────────────────
  await hook('runtime:before')
  // A refused file with a <script module> keeps its data half: a route that
  // imports `orders` from Order.mesa needs none of that file's form, and the
  // DOM path pays nothing for an unmounted default export either (`FJS-2182`).
  // The default throws the refusal when mounted; `ctx.targetRefusal` lets an
  // importer graph refuse anything that takes the default without running it.
  use_context(ctx, () => {
    const target = TARGETS[config.target]
    if (!target) return buildRuntime.call(ctx)
    const refused = hostRefusal(ctx.ir, target)
    // `err.refused` is how a caller that falls back (render-component's
    // string mode) tells a refusal from a compile error without reading text.
    if (refused && !ctx.scriptModuleNodes[0]) throw Object.assign(new Error(refused), { refused })
    if (refused) return void (ctx.targetRefusal = refused)
    buildHead.call(ctx)
    buildHost(ctx, target)
  })
  await hook('runtime')
}

/** Stage of compile: assembles the module text into `ctx.result`. */
async function assembleOutput(ctx, hook) {
  const { config } = ctx

  // ── Assemble output ───────────────────────────────────────────────────────
  await hook('build:before')
  ctx.result = use_context(ctx, () => {
    // Derive component name from filename: 'Counter.mesa' → 'Counter'
    const _filename = config.filename ?? config.path ?? ''
    const _basename = _filename.split(/[/\\]/).pop() ?? ''
    // Display name — what dev tooling shows. Always the readable one.
    const _displayName = _basename.replace(/\.mesa$/, '').replace(/[^a-zA-Z0-9_$]/g, '_') || 'Component'
    // Identifier — must not collide with anything else at module scope, and must
    // not be a reserved word. Sanitizing characters is not enough:
    //
    //   new.mesa       → `export default function new(…)`     — never parses
    //   leads.mesa     → `export const leads = …` in <script module>
    //                    plus `export default function leads(…)` — redeclaration
    //
    // The second became the common case once resources moved to .mesa (repo
    // invariant 18): a resource file is named after the thing it exports, so
    // orders.mesa exporting `orders` is the obvious thing to write. Both failed
    // only at `vite build`, having run fine in dev.
    const _compName = safeComponentIdent(_displayName, ctx)

    const root = ctx.targetRefusal ? xNode('root', (w) => {
      ctx.scriptModuleNodes[0].content.trim().split('\n').forEach(line => w.write(true, line))
      w.write(true, '')
      w.write(true, `export default function ${_compName}() {`)
      w.write(true, `  throw new Error(${JSON.stringify(ctx.targetRefusal)});`)
      w.write(true, '}')
    }) : xNode('root', (w) => {
      w.write(true, `import * as $$runtime from '@frontierjs/mesa/runtime';`)
      if (TARGETS[config.target])
        w.write(true, `import * as $$host from '${TARGETS[config.target].runtime}';`)
      w.add(ctx.module.top)
      // <script module> content — emitted at module scope, before component fn
      const moduleScript = ctx.scriptModuleNodes[0]?.content?.trim()
      if (moduleScript) {
        w.write(true, '')
        moduleScript.split('\n').forEach(line => w.write(true, line))
        w.write(true, '')
      }
      // What `renderToHTML({ hydratable: true })` asks before it trusts the
      // markers to be there (FJS-D2286).
      if (config.hydratable && TARGETS[config.target]?.mode === 'string') w.write(true, `${_compName}.hydratable = true`)
      for (const root of ctx.watchedStores ?? []) w.write(true, `$$host.store(${root}, '${root}')`)
      // Named function export
      w.write(true, `export default function ${_compName}(__anchor, __props) {`)
      w.indent++
      // In dev builds, pass component name + file so __dev can track instances.
      const _escFilename = (_filename ?? '').replace(/\\/g, '\\\\').replace(/'/g, "\\'")
      if (config.dev) {
        // The imported reads nothing here watches (`FJS-1340`), for the
        // devtools panel to show beside the component. Dev only, and only when
        // there are some, so a clean component emits what it did before.
        const _static = ctx.analysis?.armedElsewhere?.length
          ? ', ' + JSON.stringify(ctx.analysis.armedElsewhere.map(({ path, where, watchedHere }) => ({ path, where, watchedHere })))
          : ''
        w.write(true, `$$runtime.push_component('${_displayName}', '${_escFilename}'${_static});`)
      } else {
        w.write(true, '$$runtime.push_component();')
      }
      // NOTE: the body is deliberately NOT wrapped in try/finally to balance
      // push/pop_component. A block would make the component's `function`
      // declarations block-scoped in strict mode, which is the class of bug
      // async-decl-scope.test.js exists to prevent. Exception safety is handled
      // in the runtime instead — see _unwindComponents, which restores the
      // stacks from the flush loop and from mount().
      // $$option compat shim: props still passed as __props
      w.write(true, 'const $$option = { props: __props };')
      // Content handed to a component that neither declares the prop nor has a
      // `<slot>` for it is dropped, and was dropped in silence (`FJS-926`). The
      // declared names travel with the call: the caller cannot see which props
      // this component takes without resolving the import, so the one place
      // both facts meet is here, at construction.
      const _declared = Object.values(ctx.analysis?.vars ?? {}).filter((v) => v.isProp).map((v) => v.name)
      const _renders = ctx.slotRenders?.size ? `, ${JSON.stringify([...ctx.slotRenders])}` : ''
      w.write(true, `$$runtime.unclaimedContent(__props, ${JSON.stringify(_declared)}, '${_displayName}'${_renders});`)
      // `$slots.x` is whether the caller passed content for `x`, read off the
      // props the content arrived as. Fixed by the caller's markup, so not live.
      if (ctx.inuse.$slots) {
        w.write(true, "const $$slots = new Proxy({}, { get: (_, k) => __props?.[k === 'default' ? 'children' : k] != null });")
      }
      w.add(ctx.module.head)
      w.add(ctx.module.code)
      w.add(ctx.module.body)
      w.write(true, '$$runtime.pop_component();')
      w.indent--
      w.write(true, '}')
      // delegate call moves to module scope (after function)
      if (ctx.delegatedEvents.size > 0) {
        const names = [...ctx.delegatedEvents].map(e => `'${e}'`).join(', ')
        w.write(true, `$$runtime.$$delegate([${names}]);`)
      }
    })
    for (const k in ctx.glob ?? {}) resolveDependencies(ctx.glob[k])
    const adopts = ctx.config.hydratable && !TARGETS[ctx.config.target]
    const built = _renderGroup(_domTraversal(hoistTemplates(xBuild(root, { warning: config.warning }), adopts))).replace(/^const \$\$set_/mg, (m) => '  ' + m)
    return adopts ? _adoptRoots(built, ctx) : built
  })

  // Position markers are OFF unless asked for, and the caller that asks is the
  // one that strips them: they have to be read out of the text the browser will
  // actually load, after a warning block and an HMR wrap have moved every line,
  // so the compiler cannot read them itself without answering in coordinates
  // nobody else uses. `stripSourceMarks` is exported for that caller.
  if (!config.sourceMarks) ctx.result = stripSourceMarks(ctx.result)
  else if (config.writtenIn) ctx.result = ctx.result.replace(MARK, (_, at) => mark(config.writtenIn.at(+at)))
  else if (ctx.frontmatterCut) ctx.result = ctx.result.replace(MARK, (_, at) => mark(+at + ctx.frontmatterCut))

  await hook('build')
}

/** Stage of compile: reports the collected errors and warnings once, last. */
function reportAnalysis(ctx) {
  // Report ONCE, and last. This loop used to run immediately after
  // `analyzeScript`, which is before `parseHTML`'s own errors were merged and
  // before the template build has run at all — so `{@attach}` in text content,
  // `<mesa:frobnicate>`, `bind:this` on a non-`let` and `{@const}` with no
  // assignment all landed in `analysis.errors` after the only thing that reads
  // them had finished. `mesa-vite` re-reads the list afterwards and was the
  // entire safety net; every other caller saw silence.
  // Collected during the two rewrite passes, reported here because a template
  // expression is only rewritten once the build has run.
  readonlyPropWrites(ctx.accessors).forEach((name) => {
    ctx.analysis.errors.push(
      `'${name}' is declared \`export const\` — a read-only prop. Assigning to it ` +
      `in the child is refused (RULE 56); use \`export let ${name}\` if the ` +
      `component needs to change it.`
    )
  })

  // The script check already refused (and placed) a derived const it assigns.
  unwritableWrites(ctx.accessors).forEach((name) => {
    if (ctx.analysis.errors.some((e) => e.startsWith(`'${name}' is a derived 'const'`))) return
    ctx.analysis.errors.push(
      `'${name}' is read through a call here — a derived 'const', an {#each} item or a ` +
      `{@const} — and cannot be assigned. Assign the state it reads, or declare ` +
      `'let ${name}' for a writable value.`
    )
  })

  ctx.analysis.errors.forEach((e) => ctx.warning({ message: e }))
  ctx.analysis.warnings.forEach((w) => ctx.warning({ message: `Warning: ${w}` }))
}

export async function compile(source, config = {}) {
  const ctx = createCompileContext(source, config)

  const hook = async (name) => {
    for (const plugin of ctx.config.plugins) {
      const fn = plugin[name]
      if (fn) await use_context(ctx, () => fn.call(ctx, ctx))
    }
  }

  await parseTemplate(ctx, hook)
  collectBlocks(ctx)
  const slotReads = await lowerTemplateSlots(ctx, hook)

  const script = await parseScript(ctx, hook, slotReads)
  runAnalysis(ctx, script)
  requireRuntimeFeatures(ctx, script.rawScript, script.scriptAST)
  checkAsyncStateReads(ctx, script.scriptAST)
  await hook('js:after')

  detectStaticAndIslands(ctx)
  processStyles(ctx)
  emitInstanceScript(ctx)
  lowerTemplate(ctx)
  await buildTemplate(ctx, hook)
  await assembleOutput(ctx, hook)
  reportAnalysis(ctx)

  return ctx
}

// The elements where whitespace IS the content. Collapsing inside one destroys
// every code block and ASCII diagram, and a <textarea> also loses the initial
// value the source declared — and it happens in the compiler, so SSR and the
// client are wrong identically and no hydration mismatch can report it.
// The whole `mesa:` namespace, named once. The list used to live inside the
// error string that reports a typo, where nothing outside the compiler could
// ask what the namespace holds — a reader grepping for the names picked up
// `<mesa:frobnicate>` out of a comment and listed it as one.
export const MESA_ELEMENTS = ['boundary', 'mounted', 'element', 'window', 'document', 'body', 'portal', 'head']

export const PRESERVE_WHITESPACE = new Set(['pre', 'textarea'])

/**
 * `text` with each whitespace run outside a `{…}` made one space. Inside one the
 * whitespace is JavaScript — `{a.split('  ')}` — so it is copied as written. In
 * Markdown prose (`pathOnly`) a `{…}` holding whitespace is text, not an expression.
 */
// HTML's own white space. A no-break or an ideographic space is a character.
const HTML_SPACE = /[ \t\n\r\f]+/g

function collapseText(text, pathOnly) {
  if (pathOnly) return text.replace(HTML_SPACE, ' ')
  let out = ''
  let i = 0
  while (i < text.length) {
    const open = text.indexOf('{', i)
    if (open < 0) break
    let end
    try { end = scanExpression(text, open) } catch { break }   // parseText reports it
    out += text.slice(i, open).replace(HTML_SPACE, ' ') + text.slice(open, end)
    i = end
  }
  return out + text.slice(i).replace(HTML_SPACE, ' ')
}

function compactDOM(dom, full, pathOnly) {
  const walk = (node, preserve) => {
    if (!node.body) return
    if (preserve || (node.type === 'node' && PRESERVE_WHITESPACE.has(node.name))) {
      node.body.forEach((n) => walk(n, true))
      return
    }
    node.body = node.body.filter((n) => {
      if (n.type !== 'text') return true
      if (full) n.value = collapseText(n.value, pathOnly)
      // A text node carrying content: a newline between two words is
      // WHITESPACE, and the old rule (`/\n\s*/g` → '') welded them together.
      // `its 401s and its\n  400s from it` rendered as `its400s from it`, and
      // `one <code>two</code>\n  three` as `two three` with no space — every
      // wrapped paragraph in every .mesa file, with nothing wrong-looking in
      // the source. Collapse to a single space, which is what HTML says a run
      // of whitespace means.
      else if (/[^ \t\n\r\f]/.test(n.value)) n.value = collapseText(n.value, pathOnly)
      // Whitespace-only nodes keep the old rule exactly: a newline run goes
      // (that is the indentation between block elements), a bare space between
      // two inline elements stays. The DOM traversal counts these nodes, so
      // changing which of them survive is a desync bug — see refer() above.
      else n.value = n.value.replace(/\n\s*/g, '')
      return n.value.length > 0
    })
    node.body.forEach((n) => walk(n, false))
  }
  walk(dom, false)
}

// ─── 10. PLUGIN HOOKS ─────────────────────────────────────────────────────────

// ── Unified entry point ────────────────────────────────────────────────────────
//
// Route to compileMd when the filename ends in .md — otherwise use compile().
// This is the recommended import for any tool that handles both file types.
//
// Usage:
//   import { compileSource } from '@frontierjs/mesa-compiler'
//   const ctx = await compileSource(source, { filename: 'Post.md' })
//   const ctx = await compileSource(source, { filename: 'Counter.mesa' })

let _compileMd = null

async function _getCompileMd() {
  if (!_compileMd) {
    const mod = await import('./compiler-md.js')
    _compileMd = mod.compileMd
  }
  return _compileMd
}

/**
 * Unified compile function — routes to compileMd for .md files, compile() for
 * everything else. Uses config.filename or config.path to determine file type.
 *
 * @param {string} source
 * @param {object} [config]
 * @param {string} [config.filename] — file path (used for routing + error messages)
 * @param {string} [config.path]     — alias for filename (Rollup convention)
 * @returns {Promise<object>} ctx
 */
export async function compileSource(source, config = {}) {
  const filename = config.filename ?? config.path ?? ''

  // THE EXTENSION DECIDES THE LANGUAGE — nothing about the content does.
  //
  // This used to route any source beginning with `---` to the Markdown
  // compiler, whatever its extension. A frontmatter block is how every Sierra
  // route states its title and its render mode, so that heuristic said "this
  // .mesa component is Markdown" about most route files in existence — and
  // Markdown escapes what it does not recognize. `<CatalogList client:load
  // products={…} />` came out as a PARAGRAPH OF ESCAPED TEXT with the props
  // stringified into it, silently, while `<LiveStock />` beside it compiled as
  // a component.
  //
  // It stayed hidden because it only bites callers who hand the compiler a raw
  // file: Sierra's Vite path strips frontmatter before calling compile(), so
  // dev and the SPA build were right and only the prerenderer — which imports
  // the .mesa off disk through renderComponent — was wrong. One file, two
  // languages, depending on which build read it. VISION §"File types" always
  // said `.md` is the Markdown one.
  if (filename.endsWith('.md')) {
    const compileMd = await _getCompileMd()
    return compileMd(source, config)
  }
  return compile(source, config)
}

/**
 * Compile a file by path — reads the file and routes based on extension.
 * Convenience wrapper for Node.js build tools.
 *
 * @param {string} filepath — absolute or relative path to a .mesa or .md file
 * @param {object} [config]
 * @returns {Promise<object>} ctx
 */
export async function compileFile(filepath, config = {}) {
  const { readFile } = await import('fs/promises')
  const source = await readFile(filepath, 'utf8')
  return compileSource(source, { ...config, filename: filepath })
}

export function mesaVite(options = {}) {
  const cssCache = new Map()
  const ext = options.extensions || ['.mesa', '.md']
  return {
    name: 'mesa',
    async transform(code, id) {
      if (!ext.some((e) => id.endsWith(e))) return null
      try {
        // compileSource routes .md → compileMd, .mesa → compile
        const ctx = await compileSource(code, { ...options, filename: id, css: false })
        let js = ctx.result
        if (ctx.css?.result) {
          // The id carries a hash of the rules. Nothing on disk backs this
          // module, so Vite cannot invalidate it when the .mesa changes; an
          // edited block has to arrive under an id Vite has not cached.
          const cssId = `${id}.${cssHash(ctx.css.result)}.mesa.css`
          cssCache.set(cssId, ctx.css.result)
          js += `\nimport '${cssId}';`
        }
        return { code: js, map: null }
      } catch (e) {
        if (e.details) console.error(e.details)
        this.error(e)
      }
    },
    resolveId(id) {
      return cssCache.has(id) ? id : null
    },
    load(id) {
      return cssCache.get(id) ?? null
    }
  }
}

export function mesaRollup(options = {}) {
  const cssCache = {}
  const ext = options.extensions || ['.mesa', '.md']
  return {
    name: 'mesa',
    async transform(code, id) {
      if (!ext.some((e) => id.endsWith(e))) return null
      try {
        const opts = await loadMesaConfig(id, { ...options, path: id })
        const ctx = await compileSource(code, { ...opts, filename: id })
        let js = ctx.result
        if (ctx.css?.result) {
          // The hash keeps `/a/b.mesa` and `/ab.mesa` apart once the slashes go.
          const cssId = `${id.replace(/[^\w.\-]/g, '')}.${cssHash(id)}.css`
          cssCache[cssId] = ctx.css.result
          js += `\nimport '${cssId}';`
        }
        return { code: js }
      } catch (e) {
        if (e.details) console.error(e.details)
        throw e
      }
    },
    resolveId(id) {
      return cssCache[id] ? id : null
    },
    load(id) {
      return cssCache[id] ?? null
    }
  }
}

async function loadMesaConfig(filename, option) {
  const fs = await import('fs')
  const parts = filename.split(/[/\\]/)
  for (let i = parts.length - 1; i > 1; i--) {
    const local = parts.slice(0, i).join('/') + '/mesa.config.js'
    if (fs.existsSync(local)) {
      const confFn = (await import(local)).default
      return typeof confFn === 'function' ? confFn(option, filename) : confFn
    }
  }
  return option
}
