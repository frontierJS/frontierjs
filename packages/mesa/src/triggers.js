/**
 * triggers.js — what an expression re-runs on under Mesa's declared rule
 * (`IDEAS/mesa-declared-reactivity.md` § The rule, `FJS-D2372`).
 *
 * An expression re-runs when a reactive name or property path WRITTEN IN ITS
 * TEXT changes: a `let`, a prop, a derived `const`, a name the template bound
 * (an `{#each}` item, a snippet parameter, an `{@const}`), or a path on an
 * import or a local `const` that a `$:` here watches. A property read is
 * tracked when its root is one of those or a handle (`Q12`, `FJS-D2390`) — a Sierra import, a `.mesa` module's
 * export, or a `const`/`var` holding one or a call's result — and the runtime
 * resolves it to whatever signal its getter reads; a path through a plain
 * import or object is not. A call is a boundary: its receiver and arguments
 * are tracked and the callee's body is not. A free name inside a function
 * literal handed to a call IS in the text (`Q5`); a function literal that is
 * the whole expression is a value with no triggers (`Q11`, `FJS-D2389`). An
 * assignment target is a write and never a trigger (`Q7`).
 *
 * This is decided on the SOURCE AST, never on emitted text: a call the
 * compiler writes (`$$ctxRead`, a prop accessor) is not a boundary.
 *
 * Phase 0 measures the corpus with it; Phase 1 emits from it.
 */

import * as acorn from 'acorn'

// Names a component never binds and whose reads no signal stands behind.
const BROWSER_GLOBALS = new Set([
  'window', 'document', 'navigator', 'location', 'history', 'localStorage', 'sessionStorage',
  'console', 'undefined', 'NaN', 'Infinity', 'globalThis', 'self', 'performance', 'crypto',
  'requestAnimationFrame', 'cancelAnimationFrame', 'setTimeout', 'clearTimeout', 'setInterval',
  'clearInterval', 'queueMicrotask', 'structuredClone', 'fetch', 'alert', 'confirm', 'prompt',
  'getComputedStyle', 'matchMedia', 'innerWidth', 'innerHeight', 'scrollY', 'scrollX',
])

const REACTIVE_KINDS = new Set(['let', 'prop', 'derived', 'template', 'signal'])

/** Every name a binding pattern declares. */
export function patternNames(id, out = new Set()) {
  if (!id || typeof id !== 'object') return out
  if (id.type === 'Identifier') out.add(id.name)
  else if (id.type === 'ObjectPattern') id.properties.forEach((p) => patternNames(p.value ?? p.argument, out))
  else if (id.type === 'ArrayPattern') id.elements.forEach((e) => patternNames(e, out))
  else if (id.type === 'AssignmentPattern') patternNames(id.left, out)
  else if (id.type === 'RestElement') patternNames(id.argument, out)
  return out
}

/**
 * The array methods that run a callback before they return, so a helper the
 * callback calls reads now (`FJS-D2392`). A callee off this list is treated as
 * calling it later. Not compiler.js's VALUE_METHODS: that set is the callees
 * whose re-run is the value, callback or not, and it leaves out `sort` and
 * `forEach`, which run a callback now and mutate or return nothing.
 */
export const EAGER_CALLBACK_METHODS = new Set(['map', 'filter', 'find', 'findIndex', 'findLast', 'some', 'every', 'reduce', 'reduceRight', 'flatMap', 'sort', 'forEach'])

const isFunction = (n) => n?.type === 'ArrowFunctionExpression' || n?.type === 'FunctionExpression' || n?.type === 'FunctionDeclaration'

// Where a handle comes from when it is imported: Sierra's router, session,
// presence and resource factories, and a `.mesa` module's exports (a
// resource). An app's own `.js` module is opaque here; Q8's dev check is what
// sees a signal one reads.
const HANDLE_SOURCE = /^@frontierjs\/sierra(\/|$)|\.mesa$/

// What a resource holds that is set when it is built and never again. Only
// the helper-read hint asks: a `.mesa` module may export something else, and
// there a wrong answer costs a hint, never an update. `cachedAt` is the one
// that moves, so it is not here.
const RESOURCE_CONSTANTS = new Set(['service', 'fields', 'options', 'relations', 'collations', 'gate', 'context', 'labelField'])

/**
 * Whether a `const` or `var` initializer may hold a handle: a call's result
 * (`presence()`, `resource()`), a path through another handle, or an object
 * with a getter. A literal or a path through a plain import holds none, so a
 * path through it never fires. Nor does a call to a component's own function
 * whose every return is a plain object literal (`FJS-D2516`): `plainCall`
 * names those, and without it a `var RAIL = box(rail)` asked every helper
 * reading `RAIL.w` to pass a path that cannot change.
 */
function holdsHandle(n, isHandle, plainCall = () => false) {
  if (!n) return false
  const holds = (x) => holdsHandle(x, isHandle, plainCall)
  switch (n.type) {
    case 'CallExpression': return !plainCall(n)
    case 'NewExpression': case 'AwaitExpression': case 'TaggedTemplateExpression': return true
    case 'ChainExpression': return holds(n.expression)
    case 'ConditionalExpression': return holds(n.consequent) || holds(n.alternate)
    case 'LogicalExpression': return holds(n.left) || holds(n.right)
    case 'Identifier': return isHandle(n.name)
    case 'MemberExpression': { const sp = staticPath(n); return sp ? isHandle(sp.root, true) : holds(n.object) }
    // A handle one level down is a handle still: `{ here: presence() }`.
    case 'ObjectExpression': return n.properties.some((p) => p.kind === 'get' || holds(p.value ?? p.argument))
    case 'ArrayExpression': return n.elements.some((e) => e && holds(e.argument ?? e))
    default: return false
  }
}

/**
 * Whether a read of `keys` off a literal reaches past a handle it holds:
 * `X.here.count` over `{ here: presence(), size: f() }` does, and `X.size` and
 * `X.here` copy a value out. An initializer that is no literal is asked whole.
 */
function pastHandle(n, keys, holds) {
  if (n.type !== 'ObjectExpression' && n.type !== 'ArrayExpression') return holds(n)
  if (!keys.length) return false
  const loose = n.type === 'ArrayExpression'
    ? n.elements.some((e) => e?.type === 'SpreadElement')
    : n.properties.some((p) => p.type === 'SpreadElement' || p.computed)
  if (loose) return holds(n)
  const [key, ...rest] = keys
  const p = n.type === 'ArrayExpression' ? { value: n.elements[key] } : n.properties.findLast((q) => String(q.key.name ?? q.key.value) === key)
  return p?.kind === 'get' || (!!p?.value && rest.length > 0 && pastHandle(p.value, rest, holds))
}

/**
 * Whether every value a function returns is an object literal with no getter,
 * setter or method, and no value or spread that `holds` says may hold a
 * handle, so what it builds holds none. A literal that holds `presence()` is
 * still a handle one level down, and a helper reading `X.here.count` would
 * lose that trigger unwarned. A function with no `return`, a bare `return`,
 * or any other returned expression may hand one back. A function literal
 * inside the body is its own function, not searched.
 */
function returnsPlainObject(fn, holds) {
  const value = (e) => e.type === 'ObjectExpression' ? plain(e) : !holds(e)
  const plain = (e) => e?.type === 'ObjectExpression' &&
    e.properties.every((p) => p.type === 'SpreadElement' ? value(p.argument) : (p.kind === 'init' && !p.method && !isFunction(p.value) && value(p.value)))
  if (fn.type === 'ArrowFunctionExpression' && fn.expression) return plain(fn.body)
  const returns = []
  const visit = (n) => {
    if (!n || typeof n.type !== 'string' || (n !== fn && (isFunction(n) || n.type === 'ClassDeclaration' || n.type === 'ClassExpression'))) return
    if (n.type === 'ReturnStatement') returns.push(n.argument)
    for (const k in n) {
      if (k === 'type' || k === 'start' || k === 'end') continue
      const c = n[k]
      if (Array.isArray(c)) c.forEach(visit)
      else if (c && typeof c.type === 'string') visit(c)
    }
  }
  visit(fn.body)
  return returns.length > 0 && returns.every(plain)
}

/**
 * `isHandle` as the body of `fn` sees it for one `call`: a parameter holds what
 * the call hands it and a local what it is given, so `const p = presence();
 * return { here: p }` and `box(presence())` both hold one. A name that is
 * filled in a way not read here is taken to hold one. A field read off such a
 * name (`{ x: m.x }`) is a value copied out, and holds none.
 */
function handlesInside(fn, call, isHandle, plainCall) {
  const filled = new Map()
  const fill = (name, node, outer = false) => filled.set(name, [...(filled.get(name) ?? []), { node, outer }])
  const bind = (id, node, outer) => {
    if (id.type === 'AssignmentPattern') { bind(id.left, node, outer); bind(id.left, id.right); return }
    if (id.type === 'Identifier') { fill(id.name, node, outer); return }
    for (const name of patternNames(id)) fill(name, node?.type === 'ObjectExpression' ? null : node, outer)
  }
  const spread = call.arguments.findIndex((a) => a.type === 'SpreadElement')
  fn.params.forEach((p, i) => {
    if (p.type === 'RestElement' || (spread !== -1 && i >= spread)) for (const name of patternNames(p)) fill(name, null)
    else bind(p, call.arguments[i], true)
  })
  const visit = (n) => {
    if (!n || typeof n.type !== 'string') return
    if (n.type === 'FunctionDeclaration' && n.id) fill(n.id.name, null)
    if (isFunction(n)) return
    if (n.type === 'VariableDeclarator') bind(n.id, n.init ?? undefined)
    if (n.type === 'AssignmentExpression' && n.left.type === 'Identifier' && filled.has(n.left.name)) fill(n.left.name, n.right)
    if (n.type === 'ForOfStatement' && n.left.type === 'VariableDeclaration') bind(n.left.declarations[0].id, n.right)
    if (n.type === 'CatchClause' && n.param) for (const name of patternNames(n.param)) fill(name, null)
    for (const k in n) {
      if (k === 'type' || k === 'start' || k === 'end') continue
      const c = n[k]
      if (Array.isArray(c)) c.forEach(visit)
      else if (c && typeof c.type === 'string') visit(c)
    }
  }
  visit(fn.body)

  const asking = new Set()
  const holdsAny = (n, sees) => {
    if (n.type === 'ObjectExpression') return n.properties.some((p) => p.kind === 'get' || holdsAny(p.value ?? p.argument, sees))
    if (n.type === 'ArrayExpression') return n.elements.some((e) => e && holdsAny(e, sees))
    return holdsHandle(n, sees, plainCall)
  }
  const inside = (name, field = false) => {
    if (!filled.has(name)) return isHandle(name, field)
    if (field) return false
    if (asking.has(name)) return false
    asking.add(name)
    try {
      return filled.get(name).some(({ node, outer }) => node === null || (node !== undefined && holdsAny(node, outer ? isHandle : inside)))
    } finally { asking.delete(name) }
  }
  return inside
}

/**
 * The names a function literal or body declares for itself: its parameters,
 * and every `var`, `let`, `const`, `function` and `class` inside it, block
 * scope flattened. Flattening can only hide a trigger behind a same-named
 * inner binding, never invent one.
 */
export function declaredIn(fn) {
  const names = new Set()
  for (const p of fn.params ?? []) patternNames(p, names)
  if (fn.type === 'FunctionExpression' && fn.id) names.add(fn.id.name)
  const visit = (n) => {
    if (!n || typeof n.type !== 'string') return
    if (n !== fn && isFunction(n)) { if (n.type === 'FunctionDeclaration' && n.id) names.add(n.id.name); return }
    if (n.type === 'VariableDeclarator') patternNames(n.id, names)
    if (n.type === 'ClassDeclaration' && n.id) names.add(n.id.name)
    if (n.type === 'CatchClause' && n.param) patternNames(n.param, names)
    for (const k in n) {
      if (k === 'type' || k === 'start' || k === 'end') continue
      const c = n[k]
      if (Array.isArray(c)) c.forEach(visit)
      else if (c && typeof c.type === 'string') visit(c)
    }
  }
  visit(fn.body)
  return names
}

/**
 * The names one scope declares: every `var` under `body` (hoisted, nested
 * functions aside) and the `let`, `const`, `class` and `function` written
 * directly in it. A nested block's own names are its own, so a read outside
 * that block still reaches the component's.
 */
export function scopeNames(body, names = new Set()) {
  const vars = (n) => {
    if (!n || typeof n.type !== 'string' || isFunction(n) || n.type === 'StaticBlock') return
    if (n.type === 'VariableDeclaration' && n.kind === 'var') for (const d of n.declarations) patternNames(d.id, names)
    for (const k in n) {
      if (k === 'type' || k === 'start' || k === 'end') continue
      const c = n[k]
      if (Array.isArray(c)) c.forEach(vars)
      else if (c && typeof c.type === 'string') vars(c)
    }
  }
  for (const s of body) {
    vars(s)
    if (s?.type === 'VariableDeclaration') for (const d of s.declarations) patternNames(d.id, names)
    else if ((s?.type === 'FunctionDeclaration' || s?.type === 'ClassDeclaration') && s.id) names.add(s.id.name)
  }
  return names
}

/** The names in scope throughout a function: its parameters, its own name and its body's scope. */
export function functionNames(fn) {
  const names = new Set()
  for (const p of fn.params ?? []) patternNames(p, names)
  if (fn.type === 'FunctionExpression' && fn.id) names.add(fn.id.name)
  return fn.body.type === 'BlockStatement' ? scopeNames(fn.body.body, names) : names
}

/**
 * `a.b['c']` as `{ root, path, exact }`, the path ending before the first
 * computed key that is not a literal; `exact` when no such key cut it short.
 */
export function staticPath(n) {
  const segs = []
  let cur = n
  let exact = true
  while (cur.type === 'MemberExpression') {
    if (cur.computed && cur.property.type !== 'Literal') { segs.length = 0; exact = false }
    else segs.unshift(cur.computed ? String(cur.property.value) : cur.property.name)
    cur = cur.object
    if (cur.type === 'ChainExpression') cur = cur.expression
  }
  if (cur.type !== 'Identifier') return null
  return { root: cur.name, path: [cur.name, ...segs].join('.'), exact }
}

/**
 * A scope: what each name the component binds IS, and the import paths its
 * `$:` forms watch. `kinds` maps a name to `let`, `prop`, `derived`, `const`,
 * `var`, `function` or `import`; a free name absent from it is a template
 * binding unless it is a global. `bound` is asked first: a row's `{ name }`
 * shadows a script `const` and a `window.name` alike, and which globals exist
 * depends on the host the compiler runs in.
 */
export function makeScope({ kinds, watched = [], readable = new Set(), handles = new Set(), resources = new Set(), functions = new Map(), literals = new Map(), initOf = (v) => v.initNode, fallback = 'template' }) {
  const scope = {
    kinds,
    initOf,
    watched,
    readable,
    handles,
    resources,
    functions,
    literals,
    bound: () => false,
    kindOf(name) {
      if (scope.bound(name)) return 'template'
      if (kinds.has(name)) return kinds.get(name)
      if (BROWSER_GLOBALS.has(name) || name in globalThis) return 'global'
      return fallback
    },
    // The same names read from the script, where a name nobody declared is a global.
    inScript() {
      // A template binding is not in scope in the script, so its name is free there.
      const own = new Map([...kinds].filter(([, k]) => k !== 'template'))
      return makeScope({ kinds: own, watched, readable, handles, resources, functions, literals, initOf, fallback: 'global' })
    },
  }
  return scope
}

/** The watched path a read through an import touches, or null. */
function watchedPathsOf(path, watched, receiver = false) {
  const over = [...watched].find((w) => path === w || path.startsWith(w + '.'))
  if (over) return [over]
  // A value handed on whole carries every watched path inside it; a method's
  // receiver only looks the method up.
  return receiver ? [] : [...watched].filter((w) => w.startsWith(path + '.'))
}

/**
 * The rule's triggers for one expression or function body.
 *
 *   triggers  Map<path, { path, root, via, inArrow }> — `via` is `name` (a
 *             reactive name), `watch` (an import path a `$:` here watches),
 *             `import` (one a `$:` elsewhere on the page may arm) or `handle`
 *             (a property read through a binding whose getters the runtime
 *             resolves); `inArrow` is true when every occurrence sits inside
 *             an inline function literal
 *   calls     [{ name, kind, inArrow, later }] — every call whose callee is a bare
 *             name: `local` (a function this script declares), `import`, or
 *             another kind; a member call names its method as `.name`;
 *             `later` when it sits in a function literal held as data (an
 *             object or array member) rather than handed to a call
 *   refs      Set of every free name read, reactive or not
 *   nowRefs   the same, less those read only in a function held as data,
 *             which runs later and reads fresh
 *   writes    Set of every assignment target's root name
 *   assigned  Set of every name assigned whole, which is the write a `let`
 *             notifies on; a member write is in `writes` alone
 *
 * `opts.argumentFunctionsOnly` skips a function literal that is not a call's
 * argument (today's estimate: only a callback something calls is read now),
 * and drops what follows an `await` on every path: the caller has returned by
 * then, so the read is as fresh as a callback's, and a call there is `later`.
 * `opts.targetsRead` counts the read half of `+=` and `++` (what an
 * auto-tracked block subscribes to today); the rule never does (`Q7`).
 * `opts.renderTag` treats the outermost call as `{@render s(x)}`: not a call,
 * so it records no helper call.
 *
 * A function literal that IS the whole expression — a callback prop, a
 * handler — is a value (`Q11`): it has no triggers and calls nothing now, so
 * a helper it calls is never an unnamed read (`Q10`, `FJS-D2388`). `value`
 * says so.
 */
export function triggersOf(node, scope, opts = {}) {
  const triggers = new Map()
  const calls = []
  const refs = new Set()
  const writes = new Set()
  const assigned = new Set()
  // Whether an `await` has certainly run by this point of the walk.
  let awaited = false
  // How deep the walk is inside a function literal held as data — an object
  // or array member, a returned closure — which runs later and reads fresh.
  let later = 0
  // How deep inside a function literal handed to a call off
  // EAGER_CALLBACK_METHODS: its names are still triggers (Q5), but a helper
  // it calls runs later, so its body's reads are not missed (`FJS-D2392`).
  let handedLater = 0
  const innerFns = new Map()
  const followed = new Set()
  const nowRefs = new Set()
  const ref = (name) => { refs.add(name); if (!later) nowRefs.add(name) }

  // Walks one branch that may not run, and answers whether it awaited.
  const branch = (n, shadow, inArrow) => {
    const before = awaited
    walk(n, shadow, inArrow)
    const after = awaited
    awaited = before
    return after
  }

  const isLater = () => later > 0 || handedLater > 0 || (awaited && !!opts.argumentFunctionsOnly)

  // `whole` marks a watched path read only as part of the value above it.
  const add = (path, root, via, inArrow, whole = false) => {
    if (awaited && opts.argumentFunctionsOnly) return
    const had = triggers.get(path)
    if (had) { had.inArrow = had.inArrow && inArrow; had.whole ||= whole }
    else triggers.set(path, { path, root, via, inArrow, ...(whole ? { whole } : {}) })
  }

  const readName = (name, shadow, inArrow, receiver = false) => {
    if (shadow.has(name)) return
    ref(name)
    const kind = scope.kindOf(name)
    if (REACTIVE_KINDS.has(kind)) add(name, name, 'name', inArrow)
    // A field written on a `let` fires the field's watch and not the name.
    if (REACTIVE_KINDS.has(kind) || kind === 'import' || kind === 'const') addWatched(name, name, inArrow, receiver)
  }

  const addWatched = (path, root, inArrow, receiver = false) => {
    const paths = watchedPathsOf(path, scope.watched, receiver)
    // A reactive name's own trigger already answers for the path itself.
    const named = REACTIVE_KINDS.has(scope.kindOf(root))
    for (const w of paths) if (!named || w.length > path.length) add(w, root, 'watch', inArrow, w.length > path.length)
    return paths.length > 0
  }

  const readPath = (member, shadow, inArrow) => {
    const sp = staticPath(member)
    if (!sp) return false
    if (shadow.has(sp.root)) return true
    ref(sp.root)
    const kind = scope.kindOf(sp.root)
    if (REACTIVE_KINDS.has(kind)) {
      add(sp.path, sp.root, 'name', inArrow)
      addWatched(sp.path, sp.root, inArrow)
    }
    else if (kind === 'import') {
      if (addWatched(sp.path, sp.root, inArrow)) return true
      if (scope.handles.has(sp.root)) add(sp.path, sp.root, 'handle', inArrow)
      // A `$:` in any mounted component arms the path for every reader
      // (`FJS-D2391`), so a read this file does not watch is still possible.
      else if (scope.readable.has(sp.root)) add(sp.path, sp.root, 'import', inArrow)
    } else if ((kind === 'const' || kind === 'var') && scope.handles.has(sp.root) && (scope.literals.get(sp.root)?.(sp, member) ?? true)) add(sp.path, sp.root, 'handle', inArrow)
    else if (kind === 'const') addWatched(sp.path, sp.root, inArrow)
    return true
  }

  const target = (t, shadow, inArrow) => {
    if (!t) return
    if (t.type === 'Identifier') { if (!shadow.has(t.name)) { writes.add(t.name); assigned.add(t.name) } return }
    if (t.type === 'MemberExpression') {
      const sp = staticPath(t)
      if (sp && !shadow.has(sp.root)) writes.add(sp.root)
      // A computed key is read even when the member is written.
      let cur = t
      while (cur.type === 'MemberExpression') { if (cur.computed) walk(cur.property, shadow, inArrow); cur = cur.object }
      if (!sp) walk(cur, shadow, inArrow)
      return
    }
    if (t.type === 'ObjectPattern' || t.type === 'ArrayPattern') {
      for (const p of t.type === 'ObjectPattern' ? t.properties : t.elements) {
        if (!p) continue
        if (p.type === 'Property') { if (p.computed) walk(p.key, shadow, inArrow); target(p.value, shadow, inArrow) }
        else if (p.type === 'RestElement') target(p.argument, shadow, inArrow)
        else if (p.type === 'AssignmentPattern') { target(p.left, shadow, inArrow); walk(p.right, shadow, inArrow) }
        else target(p, shadow, inArrow)
      }
      return
    }
    if (t.type === 'AssignmentPattern') { target(t.left, shadow, inArrow); walk(t.right, shadow, inArrow) }
  }

  const call = (n, shadow, inArrow, isRender) => {
    const callee = n.type === 'TaggedTemplateExpression' ? n.tag : n.callee
    const args = n.type === 'TaggedTemplateExpression' ? n.quasi.expressions : n.arguments
    let c = callee.type === 'ChainExpression' ? callee.expression : callee
    if (c.type === 'Identifier') {
      // A function the helper declares and calls itself runs now, so its
      // reads are the helper's own.
      const own = opts.argumentFunctionsOnly && shadow.has(c.name) && innerFns.get(c.name)
      if (own && !followed.has(own)) {
        followed.add(own)
        const inner = new Set([...shadow, ...functionNames(own)])
        for (const p of own.params) paramDefaults(p, inner)
        branch(own.body, inner, inArrow)
      }
      if (!shadow.has(c.name)) {
        const kind = scope.kindOf(c.name)
        // A function held in a reactive name (a prop, a `let`) is a value
        // written in the text, so the name itself is a trigger.
        if (REACTIVE_KINDS.has(kind)) {
          readName(c.name, shadow, inArrow)
          if (!isRender) calls.push({ name: c.name, kind, inArrow, later: isLater() })
        } else {
          ref(c.name)
          if (!isRender) calls.push({ name: c.name, kind: kind === 'function' ? 'local' : kind, inArrow, later: isLater() })
        }
      }
    } else if (c.type === 'MemberExpression') {
      // The receiver is read; the method is the callee, not a path.
      const obj = c.object.type === 'ChainExpression' ? c.object.expression : c.object
      if (c.computed) walk(c.property, shadow, inArrow)
      if (obj.type === 'Identifier') readName(obj.name, shadow, inArrow, true)
      else walk(obj, shadow, inArrow)
      if (!isRender) calls.push({ name: '.' + (c.computed ? '[]' : c.property.name), kind: 'member', inArrow, later: isLater() })
    } else if (isFunction(c)) {
      // An IIFE runs now: its body is the expression's own text, not a callback.
      const inner = new Set([...shadow, ...functionNames(c)])
      for (const p of c.params) paramDefaults(p, inner)
      branch(c.body, inner, inArrow)
    } else walk(c, shadow, inArrow)
    // A callback handed to anything but an array method that runs it at once
    // (a subscription, a timer, `.then`) runs later and reads fresh (`FJS-D2392`).
    const eager = c.type === 'MemberExpression' && !c.computed && EAGER_CALLBACK_METHODS.has(c.property.name)
    for (const a of args) {
      // `rows.map(fmt)` runs `fmt` now, as `rows.map(r => fmt(r))` does; a
      // helper handed by name to any other callee is held and run later.
      if (eager && !isRender && a.type === 'Identifier' && !shadow.has(a.name) && scope.kindOf(a.name) === 'function') {
        calls.push({ name: a.name, kind: 'local', inArrow, later: isLater() })
      }
      const deferred = !eager && isFunction(a)
      if (deferred && opts.argumentFunctionsOnly) continue
      if (deferred) handedLater++
      walk(a, shadow, inArrow, false, true)
      if (deferred) handedLater--
    }
  }

  const walk = (n, shadow, inArrow, isRender = false, asArg = false) => {
    if (!n || typeof n.type !== 'string') return
    switch (n.type) {
      case 'Identifier': readName(n.name, shadow, inArrow); return
      case 'MemberExpression': if (!readPath(n, shadow, inArrow)) { walk(n.object, shadow, inArrow); if (n.computed) walk(n.property, shadow, inArrow) } else {
        let cur = n
        while (cur.type === 'MemberExpression') { if (cur.computed && cur.property.type !== 'Literal') walk(cur.property, shadow, inArrow); cur = cur.object.type === 'ChainExpression' ? cur.object.expression : cur.object }
      } return
      case 'ChainExpression': walk(n.expression, shadow, inArrow, isRender); return
      case 'CallExpression': case 'NewExpression': case 'TaggedTemplateExpression': call(n, shadow, inArrow, isRender); return
      case 'AwaitExpression': walk(n.argument, shadow, inArrow); awaited = true; return
      case 'IfStatement': case 'ConditionalExpression': {
        walk(n.test, shadow, inArrow)
        const yes = branch(n.consequent, shadow, inArrow)
        const no = branch(n.alternate, shadow, inArrow)
        awaited ||= yes && no
        return
      }
      case 'LogicalExpression': walk(n.left, shadow, inArrow); branch(n.right, shadow, inArrow); return
      case 'ForStatement': {
        const inner = new Set([...shadow, ...scopeNames([n.init])])
        walk(n.init, inner, inArrow); walk(n.test, inner, inArrow); branch(n.body, inner, inArrow); branch(n.update, inner, inArrow)
        return
      }
      case 'ForOfStatement': case 'ForInStatement': {
        const inner = new Set([...shadow, ...scopeNames([n.left])])
        walk(n.right, inner, inArrow)
        const before = awaited
        if (n.await) awaited = true
        walk(n.left, inner, inArrow)
        walk(n.body, inner, inArrow)
        awaited = before
        return
      }
      case 'WhileStatement': walk(n.test, shadow, inArrow); branch(n.body, shadow, inArrow); return
      case 'SwitchStatement': {
        walk(n.discriminant, shadow, inArrow)
        const inner = new Set([...shadow, ...scopeNames(n.cases.flatMap((c) => c.consequent))])
        for (const c of n.cases) branch(c, inner, inArrow)
        return
      }
      // A throw before the block's `await` reaches the handler and what follows.
      case 'TryStatement': {
        const done = branch(n.block, shadow, inArrow)
        const caught = n.handler ? branch(n.handler, shadow, inArrow) : true
        walk(n.finalizer, shadow, inArrow)
        awaited ||= done && caught
        return
      }
      case 'AssignmentExpression':
        if (n.operator !== '=' && opts.targetsRead) walk(n.left, shadow, inArrow)
        target(n.left, shadow, inArrow)
        // `a ??= await b` awaits only when `a` was empty.
        if (/^(\?\?|&&|\|\|)=$/.test(n.operator)) branch(n.right, shadow, inArrow)
        else walk(n.right, shadow, inArrow)
        return
      case 'UpdateExpression':
        if (opts.targetsRead) walk(n.argument, shadow, inArrow)
        target(n.argument, shadow, inArrow)
        return
      case 'ArrowFunctionExpression': case 'FunctionExpression': case 'FunctionDeclaration': {
        // Today's runtime reads a function literal's names only when a call
        // it is handed to runs it; one that is merely the value runs later.
        if (opts.argumentFunctionsOnly && !asArg) return
        const inner = new Set([...shadow, ...functionNames(n)])
        for (const p of n.params) paramDefaults(p, inner)
        if (!asArg) later++
        branch(n.body, inner, true)
        if (!asArg) later--
        return
      }
      case 'VariableDeclarator': target(n.id, shadow, inArrow); walk(n.init, shadow, inArrow); return
      case 'Property': case 'MethodDefinition': case 'PropertyDefinition':
        if (n.computed) walk(n.key, shadow, inArrow)
        walk(n.value, shadow, inArrow)
        return
      case 'LabeledStatement': walk(n.body, shadow, inArrow); return
      case 'BlockStatement': case 'StaticBlock': case 'Program': {
        const inner = new Set([...shadow, ...scopeNames(n.body)])
        for (const b of n.body) {
          if (b.type === 'FunctionDeclaration' && b.id) innerFns.set(b.id.name, b)
          else if (b.type === 'VariableDeclaration') for (const d of b.declarations) if (d.id.type === 'Identifier' && isFunction(d.init)) innerFns.set(d.id.name, d.init)
        }
        for (const b of n.body) walk(b, inner, inArrow)
        return
      }
      case 'BreakStatement': case 'ContinueStatement': case 'MetaProperty': case 'Literal': case 'TemplateElement': return
      case 'CatchClause': { const inner = new Set([...shadow, ...patternNames(n.param)]); walk(n.body, inner, inArrow); return }
      case 'ClassDeclaration': case 'ClassExpression': walk(n.superClass, shadow, inArrow); walk(n.body, shadow, true); return
    }
    for (const k in n) {
      if (k === 'type' || k === 'start' || k === 'end' || k === 'loc') continue
      const c = n[k]
      if (Array.isArray(c)) c.forEach((x) => walk(x, shadow, inArrow))
      else if (c && typeof c.type === 'string') walk(c, shadow, inArrow)
    }
  }

  const paramDefaults = (p, shadow) => {
    if (!p) return
    if (p.type === 'AssignmentPattern') { walk(p.right, shadow, true); paramDefaults(p.left, shadow) }
    else if (p.type === 'ObjectPattern') p.properties.forEach((q) => { if (q.computed) walk(q.key, shadow, true); paramDefaults(q.value ?? q.argument, shadow) })
    else if (p.type === 'ArrayPattern') p.elements.forEach((e) => paramDefaults(e, shadow))
  }

  // A function body handed in on its own — a helper's — is analyzed as the
  // statements it holds, its own parameters shadowing.
  if (isFunction(node) && !opts.body) return { triggers, calls, refs, nowRefs, writes, assigned, value: true }
  if (isFunction(node) && opts.body) {
    const inner = functionNames(node)
    for (const p of node.params) paramDefaults(p, inner)
    walk(node.body, inner, false)
  } else walk(node, new Set(opts.shadow ?? []), false, opts.renderTag)

  return { triggers, calls, refs, nowRefs, writes, assigned, value: false }
}

/**
 * The reactive reads a local helper's body makes, through every local helper
 * it calls in turn: what Q4 names when the calling expression does not.
 * `Map<path, helper>` — the helper the read was made in. `keep` is asked of
 * each read's trigger (`{ path, root, via }`) and drops the ones it refuses.
 * @param {string} name
 * @param {any} scope
 * @param {Set<string>} [seen]
 * @param {(trigger: any) => boolean} [keep]
 * @returns {Map<string, string>}
 */
export function helperReads(name, scope, seen = new Set(), keep = () => true) {
  const out = new Map()
  if (seen.has(name)) return out
  seen.add(name)
  const fn = scope.functions.get(name)
  if (!fn) return out
  // A helper is script code: a name it reads that the script never declared
  // is a global (`$.sleep`, `instanceof Element`), not a template binding.
  // A function it returns or stores runs later and reads fresh then
  // (FJS-D2388); one it hands to a call may run now.
  const { triggers, calls } = triggersOf(fn, scope.inScript(), { body: true, argumentFunctionsOnly: true })
  for (const [t, trig] of triggers) if (keep(trig)) out.set(t, name)
  for (const c of calls) {
    if (c.kind !== 'local' || c.later) continue
    for (const [t, via] of helperReads(c.name, scope, seen, keep)) if (!out.has(t)) out.set(t, via)
  }
  return out
}

/**
 * Every name a local helper assigns whole, through every local helper it
 * calls, after an `await` or not. A `$:` calling it is never woken by its own
 * writes, and one naming state the helper fills after an `await` reloads
 * forever, so such a name is no miss there.
 */
export function helperAssigns(name, scope, seen = new Set()) {
  const out = new Set()
  const fn = scope.functions.get(name)
  if (!fn || seen.has(name)) return out
  seen.add(name)
  const { assigned, calls } = triggersOf(fn, scope.inScript(), { body: true, argumentFunctionsOnly: true })
  for (const n of assigned) out.add(n)
  for (const c of calls) if (c.kind === 'local') for (const n of helperAssigns(c.name, scope, seen)) out.add(n)
  return out
}

/**
 * Whether a trigger reads what cannot change: a resource's own constant
 * (`leads.service`), a `.mesa` import read whole or by key (`TONES[k]`), or a
 * `const` computed from nothing else (`const idField = leads.context.idField`).
 */
export function constantRead({ path, root, via }, scope, vars = {}, seen = new Set()) {
  if (via === 'handle') return scope.resources.has(root) && (path === root || RESOURCE_CONSTANTS.has(path.split('.')[1]))
  const v = vars[root]
  if (via !== 'name' || seen.has(root) || v?.kind !== 'const' || v.isWritableDerived || scope.kindOf(root) !== 'derived') return false
  const from = [...triggersOf(scope.initOf(v), scope.inScript(), { shadow: [root] }).triggers.values()]
  return from.length > 0 && from.every((t) => constantRead(t, scope, vars, new Set([...seen, root])))
}

/**
 * The names template syntax binds — an `{#each}` item and index, a snippet's
 * parameters, an `{@const}`, an `{#await}` value or error, a `let:` — read
 * off the source. Each is a signal getter or a memo, so each is reactive.
 */
export function templateBindings(source) {
  const names = new Set()
  const take = (text) => {
    const node = parseExpression(`(${text}) => 0`)
    if (node?.type === 'ArrowFunctionExpression') for (const p of node.params) patternNames(p, names)
  }
  for (const m of source.matchAll(/\{#each\s[\s\S]*?\sas\s+([\s\S]*?)(?:\s*\(|\})/g)) take(m[1])
  for (const m of source.matchAll(/\{#snippet\s+[\w$]+\s*\(([\s\S]*?)\)\s*\}/g)) take(m[1])
  for (const m of source.matchAll(/\{@const\s+([\s\S]*?)\s*=/g)) take(m[1])
  for (const m of source.matchAll(/\{(?::then|:catch|#await\s[\s\S]*?\sthen|#await\s[\s\S]*?\scatch)\s+([\w$]+|\{[^}]*\}|\[[^\]]*\])\s*\}/g)) take(m[1])
  for (const m of source.matchAll(/\blet:([\w$]+)(?:=\{([\w$]+)\})?/g)) names.add(m[2] ?? m[1])
  return names
}

/** Parse one template expression's source, or null. */
export function parseExpression(raw) {
  try {
    return acorn.parseExpressionAt(raw, 0, { ecmaVersion: 'latest', allowAwaitOutsideFunction: true })
  } catch (_) {
    return null
  }
}

/**
 * The scope a component's script declares, under the rule: a `const` is
 * derived when its initializer has a trigger, to a fixed point, and a
 * `const` whose initializer IS a function literal is a local helper.
 * `signals` are the imports the build declares in `externalSignals`: reactive
 * as a `let` is, read through the `.get()` the compiler writes.
 */
export function ruleScope(ast, vars, watched, importedNames, moduleNames = [], templateNames = null, signals = new Set(), readable = new Set()) {
  const kinds = new Map()
  for (const name of templateNames ?? []) kinds.set(name, 'template')
  const functions = new Map()
  const handles = new Set()
  // What a read off a `const X = { … }` or `[ … ]` reaches, by name.
  const literals = new Map()
  const resources = new Set()
  const consts = []
  // A destructured name's analysis entry carries no initializer of its own,
  // so each pattern name is mapped to its declarator's.
  const initOf = new Map()
  for (const s of ast?.body ?? []) {
    const d = s.type === 'ExportNamedDeclaration' ? s.declaration : s
    if (d?.type === 'VariableDeclaration') for (const x of d.declarations) for (const n of patternNames(x.id)) initOf.set(n, x.init)
  }
  // A destructured name reads its own property off the value (`Q6`): `const
  // { rows } = list` is `list.rows`, which a whole-of-`list` reading misses.
  const synthetic = new Map()
  const destructured = (v) => {
    if (!v._syntheticInit) return null
    if (!synthetic.has(v.name)) {
      const src = v._syntheticInit.replace(/\$\$items_\w+/g, (t) => vars[t]?.takesFrom ?? t).replace(/\$\$pattern_\d+/g, (t) => (vars[t] && !vars[t].isAsync ? `(${vars[t].initRaw})` : t))
      synthetic.set(v.name, parseExpression(src))
    }
    return synthetic.get(v.name)
  }
  const init = (v) => v.initNode ?? destructured(v) ?? initOf.get(v.name)
  for (const name of moduleNames) kinds.set(name, 'const')
  for (const name of importedNames) kinds.set(name, 'import')
  for (const name of signals) kinds.set(name, 'signal')
  for (const s of ast?.body ?? []) {
    if (s.type !== 'ImportDeclaration' || !HANDLE_SOURCE.test(s.source.value)) continue
    for (const x of s.specifiers) if (importedNames.has(x.local.name)) {
      handles.add(x.local.name)
      if (s.source.value.endsWith('.mesa')) resources.add(x.local.name)
    }
  }
  const isHandle = (name) => handles.has(name)
  for (const s of ast?.body ?? []) {
    const d = s.type === 'ExportNamedDeclaration' ? s.declaration : s
    if (d?.type === 'FunctionDeclaration' && d.id) { kinds.set(d.id.name, 'function'); functions.set(d.id.name, d) }
  }
  // A helper declared below the `var` that calls it is not in `functions` yet
  // when the loop reaches that `var`, so the lookup also reads `vars`.
  const localFunction = (name) => functions.get(name) ?? (vars[name] && !vars[name].isProp && vars[name].kind !== 'let' && isFunction(init(vars[name])) ? init(vars[name]) : null)
  // A function whose literal calls itself is asked again before it is
  // answered; not plain, so the recursion ends and a handle is never lost.
  const asking = new Set()
  const plainCallIn = (sees) => (call) => {
    if (call.callee.type !== 'Identifier' || call.optional) return false
    const fn = localFunction(call.callee.name)
    if (!fn || fn.async || fn.generator || asking.has(fn)) return false
    asking.add(fn)
    try {
      const plainCall = plainCallIn(sees)
      const inside = handlesInside(fn, call, sees, plainCall)
      return returnsPlainObject(fn, (x) => holdsHandle(x, inside, plainCallIn(inside)))
    } finally { asking.delete(fn) }
  }
  const plainCall = plainCallIn(isHandle)
  for (const v of Object.values(vars)) {
    // An `export var` is a prop read once, at mount: a snapshot, as any `var`.
    if (v.isProp) { kinds.set(v.name, v.kind === 'var' ? 'var' : 'prop'); continue }
    if (v.kind === 'let') { kinds.set(v.name, 'let'); continue }
    // A `var` from `$context` is emitted as a snapshot taken at mount, so its
    // reads are the one-time read any `var` is (`FJS-D2516`).
    if (v.isContextConsume && v.kind === 'var') { kinds.set(v.name, 'var'); continue }
    if (v.isContextConsume || v.isAsync) { kinds.set(v.name, 'let'); continue }
    if (isFunction(init(v))) { kinds.set(v.name, 'function'); functions.set(v.name, init(v)); continue }
    kinds.set(v.name, v.kind === 'var' ? 'var' : 'const')
    const node = init(v)
    const holds = (n) => holdsHandle(n, isHandle, plainCall)
    if (holds(node)) {
      handles.add(v.name)
      if (/^(Object|Array)Expression$/.test(node.type)) literals.set(v.name, (sp, member) => sp.exact ? pastHandle(node, sp.path.split('.').slice(1), holds)
        // `X[k]` copies a value out as `X.size` does; `X[k].count` may read past one.
        : member.object.type !== 'Identifier' || !!node.properties?.some((p) => p.kind === 'get'))
    }
    if (v.kind === 'const') consts.push(v)
  }
  const scope = makeScope({ kinds, watched, readable, handles, resources, functions, literals, initOf: init, fallback: templateNames ? 'global' : 'template' })
  const script = scope.inScript()
  for (let changed = true; changed;) {
    changed = false
    for (const v of consts) {
      if (kinds.get(v.name) === 'derived' || !init(v)) continue
      const { triggers } = triggersOf(init(v), script, { shadow: [v.name] })
      // `script` holds its own copy of the kinds, so a `const` over another
      // derived `const` is seen only if both maps learn of it.
      if (triggers.size) { kinds.set(v.name, 'derived'); script.kinds.set(v.name, 'derived'); changed = true }
    }
  }
  return scope
}

/**
 * The import paths a `$:` here watches, from every `$:` form, and the paths on
 * a local one proxies: a `const` bare, or a dotted dep on a `const` or `let`. A
 * bare `$: u, fn` on a local registers no proxy, so it is no trigger.
 */
export function watchedImportPaths(analysis, importedNames) {
  const out = new Set()
  // A bare `let` is its own trigger; a field of one is heard only through its watch.
  const isLocal = (p) => { const v = analysis.vars?.[p.split(/[.?[]/)[0]]; return v?.kind === 'let' ? p.includes('.') : v?.kind === 'const' && !v.isProp }
  const takeLocal = (p, bare) => { if (typeof p === 'string' && (bare || p.includes('.')) && isLocal(p)) out.add(p.replace(/\?\./g, '.')) }
  for (const w of analysis.watchPaths ?? []) takeLocal(w.path, true)
  for (const h of analysis.watchHandlers ?? []) h.deps?.forEach((p) => takeLocal(p, false))
  for (const g of analysis.watchGroups ?? []) g.entries.forEach((e) => e.deps?.forEach((p) => takeLocal(p, false)))
  const take = (p) => { if (typeof p === 'string' && importedNames.has(p.split(/[.?[]/)[0])) out.add(p.replace(/\?\./g, '.')) }
  for (const w of analysis.watchPaths ?? []) take(w.path)
  for (const h of analysis.watchHandlers ?? []) h.deps?.forEach(take)
  for (const g of analysis.watchGroups ?? []) g.entries.forEach((e) => e.deps?.forEach(take))
  return [...out]
}

/**
 * Where each of `paths` is read in the expression, outside every function
 * literal: `[{ start, end, path }]`, the longest read at each site. The
 * emitter reads such a path once, tracked, and hands the value in, so a
 * getter behind it does not run a second time inside the untracked value. A
 * method is left where it is called, since its receiver is its `this`, and so
 * is a path past a `?.` that the chain reads on from: handed in by itself, the
 * rest of the chain no longer stops at a nullish link.
 */
export function pathSites(node, paths) {
  const want = new Set(paths)
  const out = []
  const guarded = (n) => {
    for (let c = n; c.type === 'MemberExpression' || c.type === 'CallExpression'; c = c.object ?? c.callee) if (c.optional) return true
    return false
  }
  const visit = (n, parent) => {
    if (!n || typeof n.type !== 'string' || isFunction(n)) return
    const called = parent?.type === 'CallExpression' && parent.callee === n
    const readOn = parent?.type === 'MemberExpression' && parent.object === n
    if (n.type === 'MemberExpression' && !called && !(readOn && guarded(n))) {
      const sp = staticPath(n)
      if (sp?.exact && want.has(sp.path) && !n.computed) { out.push({ start: n.start, end: n.end, path: sp.path }); return }
    }
    if (n.type === 'AssignmentExpression' || n.type === 'UpdateExpression') return
    for (const k in n) {
      if (k === 'type' || k === 'start' || k === 'end' || k === 'loc') continue
      const c = n[k]
      if (Array.isArray(c)) c.forEach((x) => visit(x, n))
      else if (c && typeof c.type === 'string') visit(c, n)
    }
  }
  visit(node)
  return out
}
