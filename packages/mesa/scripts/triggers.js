/**
 * triggers.js — Phase 0 of `IDEAS/mesa-declared-reactivity.md`: for one
 * compiled `.mesa` file, every expression whose trigger set differs between
 * today's compiler and the declared rule (`src/triggers.js`).
 *
 * TODAY is asked of the compiler where it decides: whether a text, attribute
 * or prop binding is written once is the IR's `live`, the verdict the DOM path
 * emits by, a script `const` is derived when `analyzeScript` says so. What a live
 * expression then tracks is a static estimate of what the runtime reads: the
 * names in its text, every inline callback's names (as if each ran
 * synchronously), the body of every local function it calls or passes, and
 * every import watch when the emitted code wraps a call in `$$watches(`
 * (`FJS-D404`). Bindings sharing one `render()` re-run together today; that
 * is the `sharedRender` flag, not a larger set.
 *
 * RULE is `triggersOf` over the source AST.
 */

import { triggersOf, helperReads, ruleScope, makeScope, parseExpression, staticPath, templateBindings, watchedImportPaths } from '../src/triggers.js'

const MUTATORS = new Set(['push', 'pop', 'shift', 'unshift', 'splice', 'sort', 'reverse', 'fill', 'copyWithin', 'set', 'add', 'delete', 'clear'])

/** Today's scope: the compiler's own derived set, a `const` arrow both a memo and a helper. */
function todayScope(ast, vars, watched, importedNames, moduleNames, templateNames) {
  const rule = ruleScope(ast, vars, watched, importedNames, moduleNames, templateNames)
  const kinds = new Map(rule.kinds)
  for (const v of Object.values(vars)) {
    if (v.isProp || v.kind === 'let' || v.isContextConsume || v.isAsync || v.kind === 'var') continue
    if (v.isDerived) kinds.set(v.name, 'derived')
    else if (kinds.get(v.name) === 'derived') kinds.set(v.name, v.kind === 'var' ? 'var' : 'const')
  }
  return makeScope({ kinds, watched, handles: rule.handles, functions: rule.functions, initOf: rule.initOf, fallback: 'global' })
}

const fmt = (set) => [...set].sort()

/** What a live expression tracks today, and where each read the text does not show comes from. */
function todaySet(node, scope, opts, emitted) {
  const { triggers, calls } = triggersOf(node, scope, { ...opts, argumentFunctionsOnly: true })
  const from = new Map()
  for (const p of triggers.keys()) if (!scope.functions.has(p)) from.set(p, 'text')
  for (const c of calls) {
    if (!scope.functions.has(c.name)) continue
    for (const [p, helper] of helperReads(c.name, scope)) if (!from.has(p) && !scope.functions.has(p)) from.set(p, `local helper ${helper}`)
  }
  if (emitted && emitted.includes('$$watches(')) for (const w of scope.watched) if (!from.has(w)) from.set(w, 'import watch (FJS-D404)')
  return from
}

function compare(row, today, rule, scope) {
  row.today = fmt(today.keys())
  row.rule = fmt(rule.triggers.keys())
  row.ruleVia = Object.fromEntries([...rule.triggers.values()].map((t) => [t.path, t.via]))
  row.missed = [...today].filter(([p]) => !rule.triggers.has(p)).map(([p, from]) => ({ path: p, from }))
  row.gained = row.rule.filter((p) => !today.has(p))
  row.handleOnly = rule.triggers.size > 0 && [...rule.triggers.values()].every((t) => t.via === 'handle')
  row.arrowOnly = rule.triggers.size > 0 && [...rule.triggers.values()].every((t) => t.inArrow)
  // Q4 (step 2.1): what a local helper the expression CALLS reads that its text does not name.
  const unnamed = []
  for (const c of rule.calls) {
    if (c.kind !== 'local') continue
    for (const [p, helper] of helperReads(c.name, scope)) if (!rule.triggers.has(p)) unnamed.push({ path: p, helper })
  }
  row.helperUnnamed = unnamed
}

function classify(row) {
  const cls = []
  const ruleLive = row.rule.length > 0
  const named = Object.values(row.ruleVia ?? {}).some((v) => v !== 'handle')
  if (row.kind === 'block') {
    if (row.missed.length || row.gained.length) cls.push('block')
  } else if (row.liveToday && row.today.length && !ruleLive) cls.push('goes-static')
  else if (!row.liveToday && ruleLive) cls.push(row.kind === 'const' ? 'const-becomes-derived' : named ? 'goes-live' : 'goes-live-path')
  else if (row.liveToday) {
    if (row.missed.length) cls.push('loses-trigger')
    if (row.gained.length) cls.push('gains-trigger')
  }
  if (row.kind !== 'block' && row.arrowOnly) cls.push('arrow-only-triggers')
  if (row.helperUnnamed?.length) cls.push('helper-unnamed-read')
  return cls
}

/** Every IR expression a target re-runs, with where it sits and whether the DOM path writes it once. */
function templateExprs(ir, source) {
  const out = []
  let block = 0
  const lineAt = (off) => source.slice(0, off).split('\n').length
  const lineOfLoc = (loc) => Number(/:(\d+):\d+$/.exec(loc ?? '')?.[1] ?? 0)
  const SKIP = new Set(['handlers', 'binds', 'ref', 'directives', 'lines', 'diagnostics', 'node'])
  const visit = (n, ctx) => {
    if (!n || typeof n !== 'object') return
    if (Array.isArray(n)) { n.forEach((x) => visit(x, ctx)); return }
    let { at, where, blk, render } = ctx
    if (typeof n.start === 'number') at = n.start
    if (typeof n.at === 'number') at = n.at
    if (typeof n.loc === 'string' && !(typeof n.start === 'number')) at = { loc: n.loc }
    if (n.kind && ['each', 'if', 'key', 'await', 'snippet', 'boundary', 'portal'].includes(n.kind)) blk = ++block
    if (n.kind === 'render') render = true
    if (typeof n.raw === 'string' && typeof n.code === 'string') {
      let line = typeof at === 'number' ? lineAt(at) : lineOfLoc(at?.loc)
      if (typeof at === 'number') { const i = source.indexOf(n.raw, at); if (i >= 0 && i - at < 2000) line = lineAt(i) }
      out.push({ raw: n.raw, code: n.code, live: n.live, where, line, blk, render })
      return
    }
    for (const k of Object.keys(n)) {
      if (SKIP.has(k)) continue
      let w = where
      if (n.kind === 'binding' && k === 'expr') w = n.to
      else if (['classes', 'styles', 'attachments', 'items', 'key', 'test', 'value', 'expr', 'promise'].includes(k) && typeof n[k] === 'object') w = n.kind === 'const' ? '@const' : n.kind === 'html' ? '@html' : k === 'expr' ? where : k
      visit(n[k], { at, where: w, blk: n.kind === 'element' || n.kind === 'component' || n.kind === 'text' ? blk : ['each', 'if', 'key', 'await', 'snippet'].includes(n.kind) ? blk : blk, render })
    }
  }
  visit(ir, { at: 0, where: 'expr', blk: 0, render: false })
  return out
}

/**
 * The rows for one file: every expression whose triggers differ, plus the
 * Phase 2 warning shapes 2.4 and 2.5. `ctx` is a finished compile.
 */
export function measure(file, source, ctx) {
  const rows = []
  const analysis = ctx.analysis
  const ast = ctx.script?.ast
  if (!analysis || !ast) return rows
  const vars = analysis.vars
  const importedNames = new Set(analysis.imports.flatMap((i) => i.specifiers.map((s) => s.local.name)).filter((n) => !vars[n]))
  const moduleNames = [...(ctx._moduleScopeNames ?? []), ...Object.keys(ctx.script.rootVariables ?? {}), ...Object.keys(ctx.script.rootFunctions ?? {})]
    .filter((n) => !vars[n] && !importedNames.has(n))
  const watched = watchedImportPaths(analysis, importedNames)
  const templateNames = [...templateBindings(source)].filter((n) => !vars[n] && !importedNames.has(n))
  const rule = ruleScope(ast, vars, watched, importedNames, moduleNames, templateNames)
  const today = todayScope(ast, vars, watched, importedNames, moduleNames, templateNames)
  const scriptLine = (off) => Number(/:(\d+):\d+$/.exec(ctx.script.posOf?.(off) ?? '')?.[1] ?? 0)
  const templateRefs = new Set()

  // ── the template ──
  const exprs = templateExprs(ctx.ir, source)
  const liveIn = new Map()
  for (const e of exprs) {
    const writeOnce = e.where === 'text' || e.where === 'attr' || e.where === 'prop'
    e.liveToday = writeOnce ? !!e.live : true
    if (e.liveToday && (e.where === 'text' || e.where === 'attr')) liveIn.set(e.blk, (liveIn.get(e.blk) ?? 0) + 1)
  }
  for (const e of exprs) {
    const node = parseExpression(e.raw)
    if (!node) continue
    const opts = { renderTag: e.render }
    const r = triggersOf(node, rule, opts)
    r.refs.forEach((n) => templateRefs.add(n))
    const t = e.liveToday ? todaySet(node, today, opts, e.code) : new Map()
    const row = { file, line: e.line, kind: e.where, raw: e.raw, liveToday: e.liveToday, sharedRender: e.liveToday && (liveIn.get(e.blk) ?? 0) > 1 && (e.where === 'text' || e.where === 'attr') }
    compare(row, t, r, rule)
    row.classes = classify(row)
    if (row.classes.length) rows.push(row)
  }

  // ── script consts ──
  const ruleScript = rule.inScript()
  const todayScript = today.inScript()
  const derivedRefs = new Set()
  for (const v of Object.values(vars)) {
    const initNode = rule.initOf(v)
    if (v.kind !== 'const' || v.isProp || v.isAsync || v.isContextConsume || !initNode) continue
    if (rule.functions.has(v.name)) continue
    const r = triggersOf(initNode, ruleScript, { shadow: [v.name] })
    const ruleDerived = rule.kinds.get(v.name) === 'derived'
    if (ruleDerived) r.refs.forEach((n) => derivedRefs.add(n))
    const t = v.isDerived ? todaySet(initNode, todayScript, { shadow: [v.name] }, null) : new Map()
    // FJS-D404 reaches a synchronous derived `const` too.
    if (v.isDerived && watched.length && r.calls.some((c) => c.kind === 'import' || (c.kind === 'local' && reachesImport(c.name, rule)))) for (const w of watched) if (!t.has(w)) t.set(w, 'import watch (FJS-D404)')
    const init = initNode.type === 'AwaitExpression' ? initNode.argument : initNode
    const row = { file, line: scriptLine(initNode.start), kind: 'const', raw: `const ${v.name} = ${short(ctx.script.source, initNode)}`, liveToday: !!v.isDerived, initCallOrNew: ['CallExpression', 'NewExpression', 'TaggedTemplateExpression'].includes(init.type) || (init.type === 'ChainExpression' && init.expression.type === 'CallExpression') }
    compare(row, t, r, rule)
    if (!ruleDerived) { row.rule = []; row.arrowOnly = false }
    row.classes = classify(row)
    if (row.classes.length) rows.push(row)
  }

  // ── $: blocks and expressions ──
  for (const eff of analysis.effects) {
    if (!eff.node) continue
    const r = triggersOf(eff.node, ruleScript)
    const t = todaySet(eff.node, todayScript, { targetsRead: true }, null)
    const row = { file, line: scriptLine(eff.node.start), kind: 'block', raw: short(ctx.script.source, eff.node), liveToday: true }
    compare(row, t, r, rule)
    row.classes = classify(row)
    if (row.classes.length) rows.push(row)
  }

  rows.push(...staleVars(file, ast, vars, templateRefs, derivedRefs, scriptLine, ctx.script.source))
  rows.push(...unannouncedMutations(file, ast, vars, templateRefs, analysis, scriptLine, ctx.script.source))
  return rows
}

/** Whether a local helper calls an import, through the helpers it calls: `FJS-D404`'s local half. */
function reachesImport(name, scope, seen = new Set()) {
  if (seen.has(name)) return false
  seen.add(name)
  const fn = scope.functions.get(name)
  if (!fn) return false
  const { calls } = triggersOf(fn, scope.inScript(), { body: true })
  return calls.some((c) => c.kind === 'import' || (c.kind === 'local' && reachesImport(c.name, scope, seen)))
}

function short(src, node) {
  const text = (src ?? '').slice(node.start, node.end).replace(/\s+/g, ' ')
  return text.length > 140 ? text.slice(0, 137) + '...' : text
}

/** Visit every node with the stack of enclosing functions. */
function walkScript(ast, fn) {
  const stack = [ast]
  const visit = (n, parent) => {
    if (!n || typeof n.type !== 'string') return
    fn(n, stack[stack.length - 1], parent)
    const isFn = n.type.includes('Function')
    if (isFn) stack.push(n)
    for (const k in n) {
      if (k === 'type' || k === 'start' || k === 'end') continue
      const c = n[k]
      if (Array.isArray(c)) c.forEach((x) => visit(x, n))
      else if (c && typeof c.type === 'string') visit(c, n)
    }
    if (isFn) stack.pop()
  }
  visit(ast, null)
}

/** Step 2.4: a top-level `var` assigned after its declaration and read in a binding or a derived `const`. */
function staleVars(file, ast, vars, templateRefs, derivedRefs, scriptLine, src) {
  const rows = []
  const candidates = new Set(Object.values(vars).filter((v) => v.kind === 'var' && !v.isProp).map((v) => v.name))
  if (!candidates.size) return rows
  const firstWrite = new Map()
  walkScript(ast, (n) => {
    const t = n.type === 'AssignmentExpression' ? n.left : n.type === 'UpdateExpression' ? n.argument : null
    if (t?.type === 'Identifier' && candidates.has(t.name) && !firstWrite.has(t.name)) firstWrite.set(t.name, n)
  })
  for (const [name, at] of firstWrite) {
    const inTemplate = templateRefs.has(name)
    const inDerived = derivedRefs.has(name)
    if (!inTemplate && !inDerived) continue
    rows.push({ file, line: scriptLine(at.start), kind: 'var', raw: short(src, at), liveToday: null, today: [], rule: [], missed: [], gained: [], name, readIn: [inTemplate && 'template', inDerived && 'derived const'].filter(Boolean), classes: ['var-assigned-after-init'] })
  }
  return rows
}

/** Step 2.5: a `let` a binding reads, mutated in place with no `$:` on its path and no reassignment in the same function. */
function unannouncedMutations(file, ast, vars, templateRefs, analysis, scriptLine, src) {
  const rows = []
  const lets = new Set(Object.values(vars).filter((v) => v.kind === 'let' && templateRefs.has(v.name)).map((v) => v.name))
  if (!lets.size) return rows
  const watchedRoots = new Set([
    ...analysis.watchPaths.map((w) => w.path),
    ...analysis.watchHandlers.flatMap((h) => h.deps ?? []),
    ...analysis.watchGroups.flatMap((g) => g.entries.flatMap((e) => e.deps ?? [])),
  ].filter((p) => typeof p === 'string').map((p) => p.split(/[.?[]/)[0]))
  const reassigned = new Map()
  const sites = []
  walkScript(ast, (n, fn) => {
    if (n.type === 'AssignmentExpression' && n.left.type === 'Identifier' && lets.has(n.left.name)) {
      if (!reassigned.has(fn)) reassigned.set(fn, new Set())
      reassigned.get(fn).add(n.left.name)
    }
    let root = null
    let how = null
    if (n.type === 'CallExpression' && n.callee.type === 'MemberExpression' && !n.callee.computed && MUTATORS.has(n.callee.property.name)) {
      const obj = n.callee.object
      root = obj.type === 'Identifier' ? obj.name : obj.type === 'MemberExpression' ? staticPath(obj)?.root : null
      how = `.${n.callee.property.name}()`
    }
    const t = n.type === 'AssignmentExpression' ? n.left : n.type === 'UpdateExpression' ? n.argument : null
    if (t?.type === 'MemberExpression') { root = staticPath(t)?.root ?? null; how = 'member write' }
    if (root && lets.has(root)) sites.push({ root, how, n, fn })
  })
  for (const s of sites) {
    if (watchedRoots.has(s.root)) continue
    if (reassigned.get(s.fn)?.has(s.root)) continue
    rows.push({ file, line: scriptLine(s.n.start), kind: 'let', raw: short(src, s.n), liveToday: null, today: [], rule: [], missed: [], gained: [], name: s.root, how: s.how, classes: ['let-mutated-in-place'] })
  }
  return rows
}
