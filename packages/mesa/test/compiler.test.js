/**
 * @frontierjs/mesa-compiler — test suite
 *
 * Run with:
 *   npx vitest run --environment happy-dom compiler.test.js
 *
 * Sections
 *   1.  rewriteExpr           — expression identifier rewriting
 *   2.  rewriteAssignments    — assignment / update operator patching
 *   3.  rewriteTextResult     — template literal expression rewriting
 *   4.  analyzeScript         — Mesa script analyzer
 *   5.  compile() output shape — unit-level assertions on emitted JS strings
 *   6.  end-to-end            — compile + execute against real runtime
 *   7.  isStatic detection
 */

import { describe, it, expect, beforeEach } from 'vitest'
import * as acorn from 'acorn'
import { types } from 'node:util'
import {
  rewriteExpr, rewriteAssignments, rewriteTextResult,
  analyzeScript, parseText, compile, scopeCSS, compileSource,
} from '../src/compiler.js'
import { setRenderEnvironment, bindMask } from '../src/runtime.js'
import * as rt from '../src/runtime.js'

setRenderEnvironment(true)

// ── helpers ───────────────────────────────────────────────────────────────────

const parseProgram = src =>
  acorn.parse(src, { sourceType: 'module', ecmaVersion: 'latest' })

const makeRewriteCtx = (setters, accessors, source) => ({
  setters, accessors, script: { source },
})

function execCompiled(compiledJs, runtime, userImports = {}) {
  let code = compiledJs
  const importNames = [], importValues = []
  const importRe = /^import\s+(.+?)\s+from\s+'([^']+)';$/gm
  let m
  while ((m = importRe.exec(compiledJs)) !== null) {
    const spec = m[1].trim(), src = m[2]
    if (src === '@frontierjs/mesa/runtime') continue
    const mock = userImports[src] || {}
    if (spec.startsWith('* as ')) {
      importNames.push(spec.slice(5).trim())
      importValues.push(mock)
    } else if (!spec.startsWith('{')) {
      // Default import: `import Foo from './foo'` — use mock.default or mock itself
      importNames.push(spec.trim())
      importValues.push(mock?.default ?? mock)
    } else {
      spec.replace(/^\{|\}$/g, '').trim().split(',').forEach(b => {
        const [o, a] = b.trim().split(/\s+as\s+/)
        importNames.push((a || o).trim())
        importValues.push(mock[o.trim()])
      })
    }
  }
  code = code.replace(/^import\s+.+?from\s+'[^']+';$/gm, '').trim()
  code = code.replace(/^export default\s+/m, 'const __component = ')
  code += '\nreturn __component'
  // eslint-disable-next-line no-new-func
  return new Function('$$runtime', ...importNames, code)(runtime, ...importValues)
}

async function compileAndExec(source, runtime, userImports = {}) {
  const ctx = await compile(source, { debug: false, css: false })
  if (ctx.analysis.errors.length) throw new Error(ctx.analysis.errors[0])
  return execCompiled(ctx.result, runtime, userImports)
}

function mount(componentFn, runtime, props = {}) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const anchor = document.createComment('')
  container.appendChild(anchor)
  runtime.flushSync()
  componentFn(anchor, props, null)
  runtime.flushSync()
  return {
    container, el: container,
    text:    () => container.textContent,
    find:    sel => container.querySelector(sel),
    findAll: sel => [...container.querySelectorAll(sel)],
    destroy() {
      container.innerHTML = ''
      container.parentNode?.removeChild(container)
    },
  }
}

const cx        = src => compile(src, { debug: false, css: false }).then(c => c.result)
const cxDevMode = src => compile(src, { debug: false, css: false, dev: true, filename: 'Counter.mesa' }).then(c => c.result)

// The output-shape section below asserts what a construct DOES rather than how
// its emission is spelled: a substring of the output passes over a compiler that
// emits the right word with the wrong arguments, in the wrong effect, or in the
// wrong order (`FJS-888`).

// Compiles, refuses an error, parses (Invariant 15) and evaluates a component.
async function load(src, { imports = {}, runtime = rt, options = {} } = {}) {
  const ctx = await compile(src, { debug: false, css: false, ...options })
  if (ctx.analysis.errors.length) throw new Error(ctx.analysis.errors[0])
  parseProgram(ctx.result)
  return execCompiled(ctx.result, runtime, imports)
}

// Mounts through the runtime's own mount(), so a click bubbles to a delegation
// root the way it does in a browser; a component called directly never answers one.
function mountLive(fn, props = {}) {
  const host = document.createElement('div')
  const label = document.createComment('')
  host.appendChild(label)
  document.body.appendChild(host)
  const app = rt.mount(label, fn, { props })
  rt.flushSync()
  return {
    host,
    text: () => host.textContent,
    find: sel => host.querySelector(sel),
    click(sel = 'button') {
      host.querySelector(sel).dispatchEvent(new MouseEvent('click', { bubbles: true }))
      rt.flushSync()
    },
    destroy() { app.destroy(); host.remove() },
  }
}

const run = async (src, { props, ...rest } = {}) => mountLive(await load(src, rest), props)

// An awaited const settles on a later task, and the effects it wakes on a flush.
const settle = async () => {
  for (let i = 0; i < 4; i++) await new Promise(r => setTimeout(r, 0))
  rt.flushSync()
}

// Counts the calls compiled code makes into the runtime, for a claim that a
// construct costs nothing at run time.
function counting(names) {
  const calls = Object.fromEntries(names.map(n => [n, 0]))
  const runtime = { ...rt }
  for (const n of names) runtime[n] = (...a) => { calls[n]++; return rt[n](...a) }
  return { runtime, calls }
}

// A signal shaped like the router's: read with .get(), tracked by the runtime.
function extSignal(value) {
  const s = rt.track(value)
  return { get: () => rt.get(s), set: v => { rt.set(s, v); rt.flushSync() } }
}

// A promise the test settles by hand, for a construct that shows a wait.
const deferred = () => {
  const d = {}
  d.promise = new Promise((resolve, reject) => Object.assign(d, { resolve, reject }))
  return d
}

const logger = () => {
  const seen = []
  return { seen, imports: { './log.js': { log: (...a) => seen.push(a.length === 1 ? a[0] : a) } } }
}

// ── §1  rewriteExpr ──────────────────────────────────────────────────────────

describe('rewriteExpr', () => {
  const accessors = {
    count:  '$$runtime.get($$sig_count)',
    double: '$$runtime.get(double)',
    name:   '$$runtime.get($$sig_name)',
    user:   '$$proxy_user',
    items:  '$$runtime.get($$sig_items)',
    MAX:    'MAX',
  }

  it('shorthand property { x } expands to { x: getter() } not { getter() }', () => {
    const accessors = { username: '$$runtime.get($$sig_username)', password: '$$runtime.get($$sig_password)' }
    const result = rewriteExpr('JSON.stringify({ username, password })', accessors)
    expect(result).toBe('JSON.stringify({ username: $$runtime.get($$sig_username), password: $$runtime.get($$sig_password) })')
  })

  it('shorthand property with non-reactive var left as-is', () => {
    const accessors = { count: '$$runtime.get($$sig_count)' }
    // `name` is not reactive — should stay as shorthand or just plain name
    const result = rewriteExpr('fn({ name, count })', accessors)
    expect(result).toContain('name')
    expect(result).toContain('count: $$runtime.get($$sig_count)')
  })

  it('rewrites a simple identifier', () => {
    expect(rewriteExpr('count', accessors)).toBe('$$runtime.get($$sig_count)')
  })
  it('rewrites an identifier in a binary expression', () => {
    expect(rewriteExpr('count * 2', accessors)).toBe('$$runtime.get($$sig_count) * 2')
  })
  it('rewrites multiple different identifiers', () => {
    expect(rewriteExpr('count + double', accessors))
      .toBe('$$runtime.get($$sig_count) + $$runtime.get(double)')
  })
  it('skips non-computed object property names', () => {
    expect(rewriteExpr('obj.count', accessors)).toBe('obj.count')
  })
  it('rewrites computed member keys', () => {
    const acc = { size: '$$runtime.get($$sig_size)' }
    expect(rewriteExpr('map[size]', acc)).toBe('map[$$runtime.get($$sig_size)]')
  })
  it('skips static constants (same value as key)', () => {
    expect(rewriteExpr('MAX', accessors)).toBe('MAX')
  })
  it('skips identifiers in arrow function params', () => {
    expect(rewriteExpr('items.map(count => count * 2)', accessors))
      .toBe('$$runtime.get($$sig_items).map(count => count * 2)')
  })
  it('rewrites inside template literal', () => {
    expect(rewriteExpr('`value: ${count}`', accessors))
      .toBe('`value: ${$$runtime.get($$sig_count)}`')
  })
  it('rewrites proxy reference', () => {
    expect(rewriteExpr('user', accessors)).toBe('$$proxy_user')
  })
  it('rewrites value in object shorthand', () => {
    // {count} shorthand expands to {count: rewritten}
    expect(rewriteExpr('({count})', accessors)).toContain('$$runtime.get($$sig_count)')
  })
  it('handles nested expressions', () => {
    const result = rewriteExpr('count > 0 ? count : 0', accessors)
    expect(result).toContain('$$runtime.get($$sig_count)')
  })
  it('rewrites inside function call arguments', () => {
    expect(rewriteExpr('Math.max(count, 0)', accessors))
      .toBe('Math.max($$runtime.get($$sig_count), 0)')
  })
  it('leaves non-reactive identifiers alone', () => {
    expect(rewriteExpr('Math.PI', accessors)).toBe('Math.PI')
  })
  it('rewrites inside array literal', () => {
    expect(rewriteExpr('[count, double]', accessors))
      .toBe('[$$runtime.get($$sig_count), $$runtime.get(double)]')
  })
  it('skips destructuring patterns in arrow params', () => {
    expect(rewriteExpr('items.map(({name}) => name)', accessors))
      .toBe('$$runtime.get($$sig_items).map(({name}) => name)')
  })
  it('rewrites ternary all three branches', () => {
    const result = rewriteExpr('count ? name : double', accessors)
    expect(result).toBe('$$runtime.get($$sig_count) ? $$runtime.get($$sig_name) : $$runtime.get(double)')
  })
})

// ── §2  rewriteAssignments ───────────────────────────────────────────────────

describe('rewriteAssignments', () => {
  const setters   = { count: '$$set_count', name: '$$set_name' }
  const accessors = {
    count: '$$runtime.get($$sig_count)',
    name:  '$$runtime.get($$sig_name)',
  }
  const rewrite = src => {
    const ast  = parseProgram(src)
    const node = ast.body[0]
    return rewriteAssignments(src, node, makeRewriteCtx(setters, accessors, src))
  }

  it('rewrites simple assignment', () => {
    expect(rewrite('count = 5;')).toBe('$$set_count(5);')
  })
  it('rewrites assignment to a string', () => {
    expect(rewrite("name = 'Alice';")).toBe("$$set_name('Alice');")
  })
  it('rewrites += operator', () => {
    expect(rewrite('count += 2;')).toBe('$$set_count($$runtime.get($$sig_count) + (2));')
  })
  it('rewrites -= operator', () => {
    expect(rewrite('count -= 1;')).toBe('$$set_count($$runtime.get($$sig_count) - (1));')
  })
  it('rewrites *= operator', () => {
    expect(rewrite('count *= 3;')).toBe('$$set_count($$runtime.get($$sig_count) * (3));')
  })
  // Postfix holds the OLD value across the write, because that is what it
  // evaluates to. It compiled to the prefix form for as long as either did, so
  // `const b = n++` would have answered the new value — and answered `undefined`
  // in fact, since `set` returned nothing until the same pass.
  //
  // A runtime CALL and not an inlined arrow: this house writes no semicolons,
  // and a statement beginning `(` continues the line above it. Inlined, a
  // `done++` under a `throw new Error('x')` parsed as a call on the Error and
  // never ran — measured in @frontierjs/ui's own form fixture.
  it('rewrites ++ postfix, keeping the value it evaluates to', () => {
    expect(rewrite('count++;')).toBe('$$runtime.postUpdate($$sig_count, $$set_count, +1);')
  })
  it('rewrites -- postfix', () => {
    expect(rewrite('count--;')).toBe('$$runtime.postUpdate($$sig_count, $$set_count, -1);')
  })
  it('rewrites ++ prefix', () => {
    expect(rewrite('++count;')).toBe('$$set_count($$runtime.get($$sig_count) + 1);')
  })
  it('rewrites assignment inside function body', () => {
    const src = 'function inc() { count++; }'
    const ast  = parseProgram(src)
    const result = rewriteAssignments(src, ast.body[0], makeRewriteCtx(setters, accessors, src))
    expect(result).toBe('function inc() { $$runtime.postUpdate($$sig_count, $$set_count, +1); }')
  })
  it('rewrites assignment inside arrow function', () => {
    const src = 'const inc = () => { count = count + 1; };'
    const ast  = parseProgram(src)
    const result = rewriteAssignments(src, ast.body[0], makeRewriteCtx(setters, accessors, src))
    expect(result).toContain('$$set_count')
  })
  // `rewriteAssignments` rewrites ASSIGNMENTS and leaves identifiers alone —
  // its callers all apply `rewriteExpr` to the whole statement afterwards, and
  // doing it here as well meant handing `rewriteExpr` the right-hand side
  // sliced out on its own, blind to the scope around it (`FJS-465`).
  it('leaves RHS identifiers to rewriteExpr', () => {
    expect(rewrite('count = count + 1;')).toBe('$$set_count(count + 1);')
  })

  // …and the composition every caller performs still lands where it did. The
  // pair is what matters; neither half is used alone anywhere.
  it('composes with rewriteExpr into the read the caller gets', () => {
    expect(rewriteExpr(rewrite('count = count + 1;'), accessors))
      .toBe('$$set_count($$runtime.get($$sig_count) + 1);')
  })

  // A compound operator builds its own read of the signal rather than going
  // through the accessor map, which is why it was never affected.
  it('a compound operator still emits its own read', () => {
    expect(rewrite('count += 2;')).toBe('$$set_count($$runtime.get($$sig_count) + (2));')
  })
  it('does NOT rewrite non-reactive variable assignments', () => {
    expect(rewrite('other = 5;')).toBe('other = 5;')
  })
  it('handles multiple assignments in one statement', () => {
    const src = 'count = 0; name = "x";'
    const ast  = parseProgram(src)
    const result = rewriteAssignments(src, ast, makeRewriteCtx(setters, accessors, src))
    expect(result).toContain('$$set_count(0)')
    expect(result).toContain('$$set_name("x")')
  })

  it('assignment inside nested callback inside outer assignment is rewritten', async () => {
    // Regression: outer assignment _interval = setInterval(() => { time = ... })
    // was patching the full range before visiting nested assignments, so the inner
    // `time = ...` was never rewritten.
    const timers = { tick: null, cleared: [] }
    const imports = { './timers.js': {
      setInterval: (fn) => { timers.tick = fn; return 'handle-1' },
      clearInterval: (h) => { timers.cleared.push(h) },
    } }
    const src = `
<script>
import { setInterval, clearInterval } from './timers.js'
let time = '00:00'
let _interval = null
let n = 0
$.onMount(() => {
  _interval = setInterval(() => {
    time = new Date(Date.UTC(2026, 0, 1, 0, 0, ++n)).toISOString().slice(14, 19)
  }, 1000)
})
$.onDestroy(() => {
  clearInterval(_interval)
})
</script>
<p>{time}</p><i>{_interval}</i>`
    // Must NOT produce the invalid `get(...) = ...` pattern
    expect(await cx(src)).not.toMatch(/\.get\([^)]+\)\s*=/)
    const app = await run(src, { imports })
    await settle()
    // the outer write reached the template, so it went through the setter
    expect(app.find('i').textContent).toBe('handle-1')
    expect(app.find('p').textContent).toBe('00:00')
    // the inner write, nested inside the outer one, did too
    timers.tick(); rt.flushSync()
    expect(app.find('p').textContent).toBe('00:01')
    timers.tick(); rt.flushSync()
    expect(app.find('p').textContent).toBe('00:02')
    app.destroy()
    expect(timers.cleared).toEqual(['handle-1'])
  })

})

// ── §3  rewriteTextResult ────────────────────────────────────────────────────

describe('rewriteTextResult', () => {
  const accessors = {
    count:  '$$runtime.get($$sig_count)',
    name:   '$$runtime.get($$sig_name)',
    double: '$$runtime.get(double)',
  }

  it('rewrites single expression binding', () => {
    const pe = parseText('{count}')
    expect(rewriteTextResult(pe, accessors)).toBe('`${$$runtime.get($$sig_count)}`')
  })
  it('rewrites expression mixed with text', () => {
    const pe = parseText('{count} items')
    expect(rewriteTextResult(pe, accessors)).toBe('`${$$runtime.get($$sig_count)} items`')
  })
  it('rewrites multiple expressions', () => {
    const pe = parseText('{name}: {count}')
    expect(rewriteTextResult(pe, accessors))
      .toBe('`${$$runtime.get($$sig_name)}: ${$$runtime.get($$sig_count)}`')
  })
  it('rewrites derived const read', () => {
    const pe = parseText('{double}')
    expect(rewriteTextResult(pe, accessors)).toBe('`${$$runtime.get(double)}`')
  })
  it('leaves static text unchanged', () => {
    const pe = parseText('hello world')
    expect(rewriteTextResult(pe, accessors)).toBe('`hello world`')
  })
  it('returns original result when no accessors', () => {
    const pe = parseText('{count}')
    const original = pe.result
    expect(rewriteTextResult(pe, null)).toBe(original)
  })
  it('rewrites complex expressions', () => {
    const pe = parseText('{count > 0 ? count : 0}')
    const result = rewriteTextResult(pe, accessors)
    expect(result).toContain('$$runtime.get($$sig_count)')
  })
})

// ── §4  analyzeScript ────────────────────────────────────────────────────────

describe('analyzeScript', () => {
  const analyze = src => {
    const ast = parseProgram(src)
    return analyzeScript(src, ast)
  }

  describe('variable classification', () => {
    it('classifies export let as reactive prop', () => {
      const { vars } = analyze(`export let count = 0;`)
      expect(vars.count.isProp).toBe(true)
      expect(vars.count.kind).toBe('let')
    })
    it('classifies export const as immutable prop', () => {
      const { vars } = analyze(`export const MAX = 100;`)
      expect(vars.MAX.isProp).toBe(true)
      expect(vars.MAX.kind).toBe('const')
    })
    it('classifies export var as snapshot prop (isProp:true, kind:var)', () => {
      const { vars } = analyze(`export var taxRate = 0.08;`)
      expect(vars.taxRate.isProp).toBe(true)
      expect(vars.taxRate.kind).toBe('var')
      expect(vars.taxRate.isExport).toBe(true)
    })
    it('classifies plain let as reactive signal', () => {
      const { vars } = analyze(`let count = 0;`)
      expect(vars.count.kind).toBe('let')
      expect(vars.count.isProp).toBe(false)
    })
    it('classifies plain const as static or derived', () => {
      const { vars } = analyze(`const MAX = 100;`)
      expect(vars.MAX.kind).toBe('const')
    })
    it('classifies var as non-reactive sampler', () => {
      const { vars } = analyze(`let price = 10; var snapshot = price;`)
      expect(vars.snapshot.kind).toBe('var')
    })
    it('detects await expression as async', () => {
      const { vars } = analyze(`const states = await getStates();`)
      expect(vars.states.isAsync).toBe(true)
    })
  })

  describe('dependency detection', () => {
    it('detects simple dep in derived const', () => {
      const { vars } = analyze(`let count = 0; const double = count * 2;`)
      expect(vars.double.isDerived).toBe(true)
      expect(vars.double.deps).toContain('count')
    })
    it('detects dep in async derived', () => {
      const { vars } = analyze(`let state = 'TX'; const cities = await getCities(state);`)
      expect(vars.cities.isDerived).toBe(true)
      expect(vars.cities.deps).toContain('state')
    })
    it('does NOT count var as a reactive dep', () => {
      const { vars } = analyze(`var x = 0; const y = x + 1;`)
      expect(vars.y.isDerived).toBe(false)
      expect(vars.y.deps).toHaveLength(0)
    })
    it('does not include self-reference in deps', () => {
      const { vars } = analyze(`let count = 0; const x = count + count;`)
      expect(vars.x.deps.filter(d => d === 'count')).toHaveLength(1)
    })
  })

  describe('$: label dispatch', () => {
    it('classifies $: path as watchPath', () => {
      const { watchPaths } = analyze(`import { user } from './store.js'; $: user.name`)
      expect(watchPaths).toHaveLength(1)
      expect(watchPaths[0].path).toBe('user.name')
    })
    it('classifies $: root identifier as watchPath', () => {
      const { watchPaths } = analyze(`import { user } from './store.js'; $: user`)
      expect(watchPaths[0].path).toBe('user')
    })
    it('classifies multi-path as multiple watchPaths', () => {
      const { watchPaths } = analyze(`import { cart } from './store.js'; $: (cart.items, cart.total)`)
      expect(watchPaths).toHaveLength(2)
      expect(watchPaths.map(p => p.path)).toContain('cart.items')
      expect(watchPaths.map(p => p.path)).toContain('cart.total')
    })
    it('classifies $: dep, handler as watchHandler', () => {
      const { watchHandlers } = analyze(`let count = 0; $: count, () => console.log(count)`)
      expect(watchHandlers).toHaveLength(1)
      expect(watchHandlers[0].deps).toContain('count')
    })
    it('$_name: stores debugName on watchHandler', () => {
      const { watchHandlers } = analyze(`let count = 0; $_saveCount: count, () => console.log(count)`)
      expect(watchHandlers[0].debugName).toBe('saveCount')
    })
    it('$_name: stores debugName on watchPath', () => {
      const { watchPaths } = analyze(`import { user } from './store.js'; $_userWatch: user.name`)
      expect(watchPaths[0].debugName).toBe('userWatch')
    })
    it('$: block with bare expressions is an auto-tracked effect', () => {
      const { errors, effects } = analyze(`let count = 0; $: { console.log(count); }`)
      expect(errors).toHaveLength(0)
      expect(effects.some(e => e.type === 'block')).toBe(true)
    })
    it('$: block with watch+handler pairs produces a watchGroup', () => {
      const { errors, watchGroups } = analyze(
        `let a = 0; let b = 0; $: { a, () => { b = a * 2 }\n b, () => { console.log(b) } }`
      )
      expect(errors).toHaveLength(0)
      expect(watchGroups).toHaveLength(1)
      expect(watchGroups[0].entries).toHaveLength(2)
      expect(watchGroups[0].entries[0].deps).toContain('a')
      expect(watchGroups[0].entries[1].deps).toContain('b')
    })
    it('$: block with debug label stores debugName on group', () => {
      const { errors, watchGroups } = analyze(
        `let a = 0; let b = 0; $_pipeline: { a, () => { b = a * 2 } }`
      )
      expect(errors).toHaveLength(0)
      expect(watchGroups[0].debugName).toBe('pipeline')
    })
    it('$: bare expression is an auto-tracked effect', () => {
      const { errors, effects } = analyze(`let count = 0; $: console.log(count)`)
      expect(errors).toHaveLength(0)
      expect(effects.some(e => e.type === 'expression')).toBe(true)
    })
    it('$: if statement is a compiler error — must use $: { if } block form', () => {
      const { errors } = analyze(
        `let count = 0; $: if (count > 10) { document.title = 'high' }`
      )
      expect(errors.some(e => e.includes('not a valid Mesa reactive form'))).toBe(true)
      expect(errors.some(e => e.includes('if'))).toBe(true)
    })
    it('$: for loop is a compiler error — must use $: { for } block form', () => {
      const { errors } = analyze(
        `let count = 0; $: for (let i = 0; i < count; i++) { console.log(i) }`
      )
      expect(errors.some(e => e.includes('not a valid Mesa reactive form'))).toBe(true)
    })
    it('$: { if } block form is valid and produces an auto-tracked effect', () => {
      const { errors, effects } = analyze(
        `let role = 'user'; $: { if (role === 'admin') { console.log('ok') } }`
      )
      expect(errors).toHaveLength(0)
      expect(effects.some(e => e.type === 'block')).toBe(true)
    })
    it('$watch: is a compiler error', () => {
      const { errors } = analyze(`let count = 0; $watch: count, () => save()`)
      expect(errors.some(e => e.includes('reserved'))).toBe(true)
    })
    it('$effect: is a compiler error', () => {
      const { errors } = analyze(`let count = 0; $effect: { console.log(count) }`)
      expect(errors.some(e => e.includes('reserved'))).toBe(true)
    })
    it('$anyname: without underscore is a compiler error', () => {
      const { errors } = analyze(`let count = 0; $myEffect: count, () => save()`)
      expect(errors.some(e => e.includes('reserved'))).toBe(true)
    })
  })

  describe('imports', () => {
    it('collects import declarations', () => {
      const { imports } = analyze(`import { a } from './a.js'; import { b } from './b.js';`)
      expect(imports).toHaveLength(2)
    })
  })

  describe('reactive names set', () => {
    it('includes let and const but not var', () => {
      const { reactiveNames } = analyze(`let x = 0; const y = x; var z = x;`)
      expect(reactiveNames).toContain('x')
      expect(reactiveNames).toContain('y')
      expect(reactiveNames).not.toContain('z')
    })
  })
})

// ── §5  compile() output shape ───────────────────────────────────────────────

describe('compile() output shape', () => {

  describe('component shape', () => {
    it('imports @frontierjs/mesa/runtime', async () => {
      expect(await cx(`<p>hi</p>`)).toContain("from '@frontierjs/mesa/runtime'")
    })
    it('exports a named function, not makeComponent', async () => {
      const out = await cx(`<p>hi</p>`)
      expect(out).not.toContain('makeComponent')
      expect(out).toMatch(/export default function \w+\(/)
    })
    it('mounts its nodes before the anchor and hands back no element', async () => {
      const fn = await load(`<p>hi</p>`)
      const host = document.createElement('div')
      const anchor = document.createComment('a')
      host.appendChild(anchor)
      const returned = fn(anchor, {})
      rt.flushSync()
      expect(returned).toBeUndefined()
      expect(host.innerHTML).toBe('<p>hi</p><!--a-->')
    })
    it('runs in a component frame of its own, so $.onMount fires once the markup is in the document', async () => {
      const { seen, imports } = logger()
      mountLive(await load(`<script>import { log } from './log.js'\n$.onMount(() => log(document.querySelector('#frame-mounted')?.textContent))</script><p id="frame-mounted">hi</p>`, { imports }))
      expect(seen).toEqual([])
      await settle()
      expect(seen).toEqual(['hi'])
    })
    it('uses var (not const) for template declarations', async () => {
      const out = await cx(`<p>hello</p>`)
      expect(out).toMatch(/^var \$\$tpl0 = /m)
      expect(out).not.toMatch(/^const \$\$tpl0 = /m)
    })
    it('script module — emitted at module scope before component fn', async () => {
      const scriptMod = '<script module>\n  let instanceCount = 0\n  export function getCount() { return instanceCount }\n</' + 'script>'
      const scriptInst = '<script>instanceCount++</' + 'script>'
      const out = await cx(scriptMod + '\n' + scriptInst + '\n<p>hi</p>')
      const modIdx  = out.indexOf('instanceCount = 0')
      const fnIdx   = out.indexOf('export default function')
      const compIdx = out.indexOf('instanceCount++')
      expect(modIdx).toBeGreaterThan(-1)
      expect(modIdx).toBeLessThan(fnIdx)
      expect(compIdx).toBeGreaterThan(fnIdx)
    })
    it('script module — named export appears before default export', async () => {
      const scriptMod = '<script module>\n  let shared = 0\n  export function getShared() { return shared }\n</' + 'script>'
      const out = await cx(scriptMod + '\n<p>hi</p>')
      const exportFnIdx = out.indexOf('export function getShared')
      const compFnIdx   = out.indexOf('export default function')
      expect(exportFnIdx).toBeGreaterThan(-1)
      expect(exportFnIdx).toBeLessThan(compFnIdx)
    })
    it('builds its markup from a template, a separate copy per instance', async () => {
      const fn = await load(`<p class="t">hi</p>`)
      const a = mountLive(fn), b = mountLive(fn)
      expect(a.find('p.t').textContent).toBe('hi')
      expect(a.find('p')).not.toBe(b.find('p'))
      a.find('p').textContent = 'changed'
      expect(b.text()).toBe('hi')
    })
    it('a real click reaches the handler, through the delegation the module installs', async () => {
      const { seen, imports } = logger()
      const app = await run(`<script>import { log } from './log.js'\nfunction fn(){ log('hit') }</script><button onclick={fn}>x</button>`, { imports })
      app.click()
      expect(seen).toEqual(['hit'])
    })
  })

  describe('export let prop', () => {
    const counter = `<script>export let count = 0\nfunction inc(){ count++ }</script><p>{count}</p><button onclick={inc}>+</button>`
    // A parent whose `n` starts at 1 and whose #bump button increments it.
    const parentOf = async (childSrc, use) => {
      const Child = await load(childSrc)
      return run(`<script>import Child from './Child.mesa'\nlet n = 1\nfunction bump(){ n++ }</script>${use}<button id="bump" onclick={bump}>bump</button>`,
        { imports: { './Child.mesa': { default: Child } } })
    }

    it('an export let is a signal the component writes and its text follows', async () => {
      const app = await run(counter)
      app.click()
      expect(app.find('p').textContent).toBe('1')
    })
    it("a parent's later value reaches an export let", async () => {
      const app = await parentOf(counter, `<Child count={n} />`)
      expect(app.find('p').textContent).toBe('1')
      app.click('#bump')
      expect(app.find('p').textContent).toBe('2')
    })
    it('reads the prop the caller passes, and the initializer when it passes none', async () => {
      const fn = await load(counter)
      expect(mountLive(fn, { count: 5 }).find('p').textContent).toBe('5')
      expect(mountLive(fn).find('p').textContent).toBe('0')
    })
    // export const is a prop the child may not write (FJS-D209). The registration
    // is what carries the parent's LATER values in — a plain const froze the prop
    // at mount and a re-rendering parent showed a stale child.
    it("export const — a parent's later value reaches it, and the child may not write it", async () => {
      const app = await parentOf(`<script>export const MAX = 100</script><p>{MAX}</p>`, `<Child MAX={n} />`)
      expect(app.find('p').textContent).toBe('1')
      app.click('#bump')
      expect(app.find('p').textContent).toBe('2')
      const ctx = await compile(`<script>export const MAX = 100; function f(){ MAX = 3 }</script><p>{MAX}</p>`, { debug: false, css: false })
      expect(ctx.analysis.errors.some(e => e.includes('read-only prop'))).toBe(true)
    })
    it('export const for callback — the caller\'s function is called, and the initializer stands in for none', async () => {
      const src = `<script>export const onchange = null\nfunction go(){ onchange?.('picked') }</script><button onclick={go}>x</button>`
      const fn = await load(src)
      const seen = []
      mountLive(fn, { onchange: v => seen.push(v) }).click()
      expect(seen).toEqual(['picked'])
      expect(() => mountLive(fn).click()).not.toThrow()
    })
    it('a text read and an attribute read both follow the prop', async () => {
      const app = await parentOf(`<script>export let count = 0</script><p title={count}>{count}</p>`, `<Child count={n} />`)
      app.click('#bump')
      expect(app.find('p').textContent).toBe('2')
      expect(app.find('p').getAttribute('title')).toBe('2')
    })
  })

  describe('reactive let', () => {
    it('a let is a signal: a write re-renders the text that reads it', async () => {
      const app = await run(`<script>let count = 0; function set(){ count = 5 }</script><p>{count}</p><button onclick={set}>x</button>`)
      expect(app.find('p').textContent).toBe('0')
      app.click()
      expect(app.find('p').textContent).toBe('5')
    })
    it("a plain let is not a prop, so a caller's value of the same name does not reach it", async () => {
      const fn = await load(`<script>let count = 0;</script><p>{count}</p>`)
      expect(mountLive(fn, { count: 9 }).find('p').textContent).toBe('0')
    })
    it('every template read of a let follows it', async () => {
      const app = await run(`<script>let count = 0; function inc(){ count++ }</script><p>{count}</p><span title={count}>{count}</span><button onclick={inc}>x</button>`)
      app.click()
      expect(app.find('p').textContent).toBe('1')
      expect(app.find('span').textContent).toBe('1')
      expect(app.find('span').getAttribute('title')).toBe('1')
    })
    it('count++ in a function writes the signal and answers the old value', async () => {
      const app = await run(`<script>let count = 0; let last = -1; function inc(){ last = count++ }</script><p>{count}/{last}</p><button onclick={inc}>x</button>`)
      app.click()
      expect(app.find('p').textContent).toBe('1/0')
      app.click()
      expect(app.find('p').textContent).toBe('2/1')
    })
  })

  describe('derived const', () => {
    it('a derived const follows the let it reads', async () => {
      const app = await run(`<script>let count = 0; const double = count * 2; function inc(){ count++ }</script><p>{double}</p><button onclick={inc}>x</button>`)
      expect(app.find('p').textContent).toBe('0')
      app.click()
      app.click()
      expect(app.find('p').textContent).toBe('4')
    })
    it('a derived const read in an attribute follows too', async () => {
      const app = await run(`<script>let count = 1; const double = count * 2; function inc(){ count++ }</script><p data-d={double}>x</p><button onclick={inc}>x</button>`)
      expect(app.find('p').dataset.d).toBe('2')
      app.click()
      expect(app.find('p').dataset.d).toBe('4')
    })
    it('a static const renders its value and makes no signal', async () => {
      const { runtime, calls } = counting(['track', 'trackDerived'])
      const app = mountLive(await load(`<script>const MAX = 100;</script><p>{MAX}</p>`, { runtime }))
      expect(app.find('p').textContent).toBe('100')
      expect(calls).toEqual({ track: 0, trackDerived: 0 })
    })
  })

  describe('var sampler', () => {
    it('a var samples its initializer once, so a later write to the let does not move it', async () => {
      const app = await run(`<script>let price = 10; var snap = price; function up(){ price = 20 }</script><p>{price}</p><i>{snap}</i><button onclick={up}>x</button>`)
      app.click()
      expect(app.find('p').textContent).toBe('20')
      expect(app.find('i').textContent).toBe('10')
    })
    it('a var in the template is written once, with no render effect', async () => {
      const { runtime, calls } = counting(['render'])
      const app = mountLive(await load(`<script>let x=0; var snap=x</script><p>{snap}</p>`, { runtime }))
      expect(app.find('p').textContent).toBe('0')
      expect(calls.render).toBe(0)
    })
  })

  describe('async const', () => {
    it('a one-shot awaited const is pending until its promise settles', async () => {
      const d = deferred()
      const app = await run(`<script>import { getStates } from './a.js'; const states = await getStates();</script><p>{$async.states.pending}|{$async.states.error}</p><i>{states}</i>`,
        { imports: { './a.js': { getStates: () => d.promise } } })
      expect(app.find('p').textContent).toBe('true|')
      d.resolve(['CA'])
      await settle()
      expect(app.find('p').textContent).toBe('false|')
    })
    it('the settled value of a one-shot awaited const re-renders the text that reads it', async () => {
      const d = deferred()
      const app = await run(`<script>import { getStates } from './a.js'; const states = await getStates();</script><p>{#if !$async.states.loading}{states}{/if}</p><i>{$async.states.error}</i>`,
        { imports: { './a.js': { getStates: () => d.promise } } })
      expect(app.find('p').textContent).toBe('')
      d.resolve('CA')
      await settle()
      expect(app.find('p').textContent).toBe('CA')
    })

    const reactive = `<script>import { search } from './a.js'; let q = 'a'; const results = await search(q); function next(){ q = 'b' }</script><p>{#if !$async.results.loading}{results}{/if}</p><i>{$async.results.error}</i><button onclick={next}>x</button>`
    const searching = (answer = q => Promise.resolve(q.toUpperCase())) => {
      const asked = []
      return { asked, imports: { './a.js': { search: q => { asked.push(q); return answer(q) } } } }
    }

    it('a reactive awaited const shows the load for the let it reads', async () => {
      const { imports } = searching()
      const app = await run(reactive, { imports })
      await settle()
      expect(app.find('p').textContent).toBe('A')
      app.click()
      await settle()
      expect(app.find('p').textContent).toBe('B')
    })
    it('a write to the let it reads starts a new load', async () => {
      const { asked, imports } = searching()
      const app = await run(reactive, { imports })
      await settle()
      expect(asked).toHaveLength(1)
      app.click()
      await settle()
      expect(asked).toHaveLength(2)
    })
    it("the load is handed the let's current value", async () => {
      const { asked, imports } = searching()
      const app = await run(reactive, { imports })
      await settle()
      app.click()
      await settle()
      expect(asked).toEqual(['a', 'b'])
    })
    it('an awaited const that reads another is pending while that one is, and shows its failure (FJS-3390)', async () => {
      const a = deferred()
      const app = await run(`<script>import { f, g } from './a.js'; let x = 1; const a = await f(x); const b = await g(a);</script><p>{$async.b.pending}|{b}|{$async.b.error?.message}</p>`,
        { imports: { './a.js': { f: () => a.promise, g: v => Promise.resolve(v + '!') } } })
      await settle()
      expect(app.find('p').textContent).toBe('true||')
      a.reject(new Error('upstream down'))
      await settle()
      expect(app.find('p').textContent).toBe('false||upstream down')
    })
    describe('an awaited const is handed every awaited const it reads, through derived values', () => {
      const upstreamOf = async (script, name) => {
        const out = await cx(`<script>${script}</script><p>{${name}}</p>`)
        acorn.parse(out, { ecmaVersion: 'latest', sourceType: 'module' })
        return out.match(new RegExp(`const \\$\\$async_${name} = \\$\\$runtime\\.makeAsyncState\\((?:\\[([^\\]]*)\\])?`))[1] ?? ''
      }
      it('one hop through a $: writable derived (Places)', async () => {
        expect(await upstreamOf(`const states = await getStates()\n$: selectedState = states?.[0]\nconst cities = await getCities(selectedState)`, 'cities')).toBe('$$async_states')
      })
      it('one hop through a derived const', async () => {
        expect(await upstreamOf(`const a = await f()\nconst d = a?.x\nconst b = await g(d)`, 'b')).toBe('$$async_a')
      })
      it('two hops', async () => {
        expect(await upstreamOf(`const a = await f()\nconst d = a?.x\nconst e = d + 1\nconst b = await g(e)`, 'b')).toBe('$$async_a')
      })
      it('stops at an awaited const, and lists a direct and a hopped read once each', async () => {
        const script = `const a = await f()\nconst b = await g(a)\nconst d = b?.x\nconst c = await h(d, b)`
        expect(await upstreamOf(script, 'c')).toBe('$$async_b')
        expect(await upstreamOf(`const a = await f()\nconst d = a?.x\nconst b = await g(a, d)`, 'b')).toBe('$$async_a')
      })
      it('a chain with no awaited const upstream passes none', async () => {
        expect(await upstreamOf(`let q = 1\nconst d = q * 2\n$: e = d + 1\nconst b = await g(e)`, 'b')).toBe('')
      })
      it('a let written by a $: watch is not followed (FJS-D2395)', async () => {
        expect(await upstreamOf(`const a = await f()\nlet x = 0\n$: a, () => { x = a.n }\nconst b = await g(x)`, 'b')).toBe('')
      })
    })
    it('a load that settles after a newer one does not replace the newer value', async () => {
      const slow = deferred()
      const { imports } = searching(q => (q === 'a' ? slow.promise : Promise.resolve('B')))
      const app = await run(reactive, { imports })
      app.click()
      await settle()
      expect(app.find('p').textContent).toBe('B')
      slow.resolve('A')
      await settle()
      expect(app.find('p').textContent).toBe('B')
    })
  })

  describe('$: watch groups', () => {
    it('a $: block re-runs when a let it reads changes', async () => {
      const { seen, imports } = logger()
      const app = await run(`<script>import { log } from './log.js'; let count = 0; function inc(){ count++ } $: { log(count); }</script><p>{count}</p><button onclick={inc}>x</button>`, { imports })
      expect(seen).toEqual([0])
      app.click()
      expect(seen).toEqual([0, 1])
    })
    it('a $: block of pairs runs its handlers in order, each seeing the write before it', async () => {
      const { seen, imports } = logger()
      const app = await run(`<script>import { log } from './log.js'\nlet a = 1\nlet b = 0\nfunction inc(){ a++ }\n$: {\na, () => { b = a * 2 }\nb, () => { log(b) }\n}</script><p>{a} {b}</p><button onclick={inc}>x</button>`, { imports })
      expect(seen).toEqual([2])
      app.click()
      await settle()
      expect(seen).toEqual([2, 4])
      expect(app.find('p').textContent).toBe('2 4')
    })
    it('$_name: debug label emits comment', async () => {
      const ctx = await compile(
        `<script>let x = 0\n$_pipeline: {\nx, () => { console.log(x) }\n}</script><p>{x}</p>`,
        { debug: false, css: false }
      )
      expect(ctx.result).toContain('/* $_pipeline */')
    })
  })

  describe('$: watch+handler', () => {
    const watching = async (watch) => {
      const { seen, imports } = logger()
      const app = await run(`<script>import { log } from './log.js'; let count = 0; let other = 0; function inc(){ count++ } function poke(){ other++ } ${watch}</script><p>{count}</p><button id="inc" onclick={inc}>+</button><button id="poke" onclick={poke}>o</button>`, { imports })
      return { seen, app }
    }

    it('a bare $: expression runs at mount and again when what it reads changes', async () => {
      const { seen, app } = await watching(`$: log(count)`)
      expect(seen).toEqual([0])
      app.click('#inc')
      expect(seen).toEqual([0, 1])
    })
    it('$: dep, handler runs on a change of the dep alone, not at mount and not on what the handler reads', async () => {
      const { seen, app } = await watching(`$: count, () => log(count, other)`)
      expect(seen).toEqual([])
      app.click('#poke')
      expect(seen).toEqual([])
      app.click('#inc')
      expect(seen).toEqual([[1, 1]])
    })
    it('dep read uses get() not raw variable', async () => {
      const out = await cx(`<script>let count = 0; $: count, () => save(count)</script><p>{count}</p>`)
      expect(out).toMatch(/createEffect\(\(\) => \{ \$\$runtime\.get\(/)
      expect(out).not.toMatch(/createEffect\(\(\) => \{ count;/)
    })
    it('a named $_name: watch fires on its dep like an unnamed one', async () => {
      const { seen, app } = await watching(`$_saveCount: count, () => log(count)`)
      expect(seen).toEqual([])
      app.click('#inc')
      expect(seen).toEqual([1])
    })
    it('$_name: stores debugName in analysis', async () => {
      const ctx = await compile(
        `<script>let count = 0; $_saveCount: count, () => save(count)</script><p>{count}</p>`,
        { debug: false, css: false }
      )
      expect(ctx.analysis.watchHandlers[0].debugName).toBe('saveCount')
    })
    it('$watch: is a compiler error', async () => {
      const ctx = await compile(
        `<script>let count = 0; $watch: count, () => save()</script><p>{count}</p>`,
        { debug: false, css: false }
      )
      expect(ctx.analysis.errors.some(e => e.includes('reserved'))).toBe(true)
    })
    it('$effect: is a compiler error', async () => {
      const ctx = await compile(
        `<script>let count = 0; $effect: { console.log(count) }</script><p>{count}</p>`,
        { debug: false, css: false }
      )
      expect(ctx.analysis.errors.some(e => e.includes('reserved'))).toBe(true)
    })
    it('$myCustom: is a compiler error', async () => {
      const ctx = await compile(
        `<script>let count = 0; $myCustom: count, () => save()</script><p>{count}</p>`,
        { debug: false, css: false }
      )
      expect(ctx.analysis.errors.some(e => e.includes('reserved'))).toBe(true)
    })
  })

  // A local declaration that shares its name with a reactive top-level `let`
  // used to be rewritten as a read of that signal — inside its own
  // declaration, giving `const $$runtime.get($$sig_d) = new Date(ts)`. The
  // compiler reported no error, so it shipped a module the browser refuses to
  // parse: Invariant 15 exactly, and the reason these tests parse the output
  // rather than reading it. Parameters were already handled, which is why the
  // hole only opened when the shadow was DECLARED.
  describe('a local declaration shadows a reactive top-level let', () => {
    const emitted = async (script, body = '<p>{d}</p>') => {
      const ctx = await compile(`<script>${script}</script>${body}`, { debug: false, css: false })
      return ctx.result
    }
    const parses = (code) => {
      acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module' })
      return true
    }

    it('emits valid JS for a local const', async () => {
      const code = await emitted(`let d = 1; function f(ts) { const d = new Date(ts); return d.getTime() }`)
      expect(parses(code)).toBe(true)
      expect(code).not.toMatch(/const \$\$runtime\.get/)
    })

    it('emits valid JS for a local let', async () => {
      const code = await emitted(`let d = 1; function f(ts) { let d = ts; return d }`)
      expect(parses(code)).toBe(true)
      expect(code).not.toMatch(/let \$\$runtime\.get/)
    })

    it('emits valid JS for a `for (const x of …)` head', async () => {
      const code = await emitted(`let row = 1; function f(rows) { for (const row of rows) { if (row) return row } }`)
      expect(parses(code)).toBe(true)
    })

    it('still rewrites the outer signal where nothing shadows it', async () => {
      // The half a blunt fix loses: skipping the rewrite for the whole
      // function because a nested block happens to declare the name would
      // leave a real reactive read reading a stale local binding.
      const code = await emitted(`let d = 1; function f() { const before = d; { const d = 2; return d + before } }`)
      expect(parses(code)).toBe(true)
      expect(code).toMatch(/const before = \$\$runtime\.get\(\$\$sig_d\)/)
    })

    it('a parameter shadow keeps working', async () => {
      const code = await emitted(`let d = 1; function f(d) { return d + 1 }`)
      expect(parses(code)).toBe(true)
      expect(code).toMatch(/function f\(d\) \{ return d \+ 1 \}/)
    })
  })

  // VISION RULE 23 (`FJS-D1078`): one event spelling, the DOM's own name, with
  // modifiers piped on. A second spelling compiled on one path and not another
  // is how `on:` reached a component as a prop no child declared.
  describe('one event spelling (RULE 23)', () => {
    const onComponent = (body) =>
      compile(`<script>import Child from './Child.mesa'; function go() {}</script>${body}`,
        { debug: false, css: false })

    it.each([
      ['on:click on an element', '<button on:click={go}>x</button>', 'onclick={handler}'],
      ['@click on an element', '<button @click={go}>x</button>', 'onclick={handler}'],
      ['on:paid on a component', '<Child on:paid={go} />', 'onpaid={handler}'],
      ['a modifier carried across', '<form on:submit|preventDefault={go}></form>', 'onsubmit|preventDefault={handler}'],
      ['on:keydown on mesa:window', '<mesa:window on:keydown={go} />', 'onkeydown={handler}'],
    ])('refuses %s, naming the spelling to write', async (_, body, written) => {
      await expect(onComponent(body)).rejects.toThrow(written)
    })

    // A stand-in child that keeps the props it was handed.
    const handed = () => {
      const got = {}
      return { got, imports: { './Child.mesa': { default: (anchor, props) => Object.assign(got, props) } } }
    }

    it('compiles a guard modifier on a component into the value it hands over', async () => {
      const { seen, imports: logImports } = logger()
      const { got, imports } = handed()
      await run(`<script>import Child from './Child.mesa'; import { log } from './log.js'; function go(e) { log(e.defaultPrevented) }</script><Child onclick|preventDefault={go} />`,
        { imports: { ...imports, ...logImports } })
      got.onclick(new Event('click', { cancelable: true }))
      expect(seen).toEqual([true])
    })

    it('refuses a listener option on a component by name, and hands the child no handler', async () => {
      const ctx = await onComponent(`<Child onclick|once={go} />`)
      expect(ctx.analysis.errors.some(e => e.includes("'once' is an addEventListener option"))).toBe(true)
      parseProgram(ctx.result)
      const { got, imports } = handed()
      mountLive(execCompiled(ctx.result, rt, imports))
      expect(got).not.toHaveProperty('onclick')
    })

    it('leaves an element, a callback prop and mesa:window alone', async () => {
      for (const body of [`<button onclick|once={go}>x</button>`, `<Child onclick={go} />`, `<mesa:window onkeydown|capture={go} />`]) {
        const ctx = await onComponent(body)
        expect(ctx.analysis.errors).toHaveLength(0)
      }
    })
  })

  describe('$: watch proxy', () => {
    const profile = async (watch, imports = {}) => {
      const user = { name: 'Al', age: 1 }
      const app = await run(`<script>import { user } from './s.js'; import { log } from './log.js'; ${watch}\nfunction rename(){ user.name = 'Bo' } function age(){ user.age++ }</script><p>{user.name}</p><button id="rename" onclick={rename}>r</button><button id="age" onclick={age}>a</button>`,
        { imports: { './s.js': { user }, './log.js': { log: () => {} }, ...imports } })
      return { user, app }
    }

    it('a write to the watched path of an import re-renders the template read of it', async () => {
      const { app } = await profile(`$: user.name`)
      expect(app.find('p').textContent).toBe('Al')
      app.click('#rename')
      expect(app.find('p').textContent).toBe('Bo')
    })
    it('a path watch wakes on its own path and not on a sibling', async () => {
      const { seen, imports } = logger()
      const { app } = await profile(`$: user.name, () => log(user.name)`, imports)
      app.click('#age')
      expect(seen).toEqual([])
      app.click('#rename')
      expect(seen).toEqual(['Bo'])
    })
    it('a whole-object watch wakes on a write to any property', async () => {
      const { seen, imports } = logger()
      const { app } = await profile(`$: user, () => log('changed')`, imports)
      app.click('#age')
      expect(seen).toEqual(['changed'])
    })
    it('a write through the shared proxy from outside the component re-renders it', async () => {
      const { user, app } = await profile(`$: user.name`)
      rt.watchProxy(user).name = 'Cy'
      rt.flushSync()
      expect(app.find('p').textContent).toBe('Cy')
    })
  })

  describe('externalSignals', () => {
    const runExt = (src, externalSignals, imports) =>
      run(src, { imports, options: { externalSignals } })

    it('a text node reads an imported signal and follows it', async () => {
      const activeRoute = extSignal('/a')
      const app = await runExt(`<script>import { activeRoute } from 'sierra/router'</script><p>{activeRoute}</p>`,
        { 'sierra/router': ['activeRoute'] }, { 'sierra/router': { activeRoute } })
      expect(app.find('p').textContent).toBe('/a')
      activeRoute.set('/b')
      expect(app.find('p').textContent).toBe('/b')
    })

    it('an attribute expression follows an imported signal', async () => {
      const pendingRoute = extSignal(false)
      const app = await runExt(`<script>import { pendingRoute } from 'sierra/router'</script><div class:loading={pendingRoute}></div>`,
        { 'sierra/router': ['pendingRoute'] }, { 'sierra/router': { pendingRoute } })
      expect(app.find('div').classList.contains('loading')).toBe(false)
      pendingRoute.set(true)
      expect(app.find('div').classList.contains('loading')).toBe(true)
    })

    it('member access on a signal reads the member of its current value', async () => {
      const params = extSignal({ id: 1 })
      const app = await runExt(`<script>import { params } from 'sierra/router'</script><p>{params.id}</p>`,
        { 'sierra/router': ['params'] }, { 'sierra/router': { params } })
      expect(app.find('p').textContent).toBe('1')
      params.set({ id: 2 })
      expect(app.find('p').textContent).toBe('2')
    })

    it('an {#if} condition follows an imported signal', async () => {
      const activeRoute = extSignal(false)
      const app = await runExt(`<script>import { activeRoute } from 'sierra/router'</script>{#if activeRoute}<span>ok</span>{/if}`,
        { 'sierra/router': ['activeRoute'] }, { 'sierra/router': { activeRoute } })
      expect(app.find('span')).toBeNull()
      activeRoute.set(true)
      expect(app.find('span').textContent).toBe('ok')
    })

    // An unlisted import is a plain value with no .get(), so reading it as a signal throws.
    it('leaves an import that is not listed as the plain value it is', async () => {
      const activeRoute = extSignal('/a')
      const app = await runExt(`<script>import { activeRoute, params } from 'sierra/router'</script><p>{activeRoute} {params.x}</p>`,
        { 'sierra/router': ['activeRoute'] }, { 'sierra/router': { activeRoute, params: { x: 'px' } } })
      expect(app.find('p').textContent).toBe('/a px')
    })

    it('leaves an import alone when its module is not in the map', async () => {
      const activeRoute = { get: () => 'read as a signal', toString: () => 'plain' }
      const app = await runExt(`<script>import { activeRoute } from 'sierra/router'</script><p>{activeRoute}</p>`,
        { 'some/other': ['activeRoute'] }, { 'sierra/router': { activeRoute } })
      expect(app.find('p').textContent).toBe('plain')
    })

    it('an aliased import of a listed signal is read as one: import { params as p }', async () => {
      const params = extSignal({ id: 1 })
      const app = await runExt(`<script>import { params as p } from 'sierra/router'</script><p>{p.id}</p>`,
        { 'sierra/router': ['params'] }, { 'sierra/router': { params } })
      expect(app.find('p').textContent).toBe('1')
      params.set({ id: 3 })
      expect(app.find('p').textContent).toBe('3')
    })

    it('a watch proxy keeps a listed name, so the template reads the object and follows its writes', async () => {
      const user = { name: 'Al' }
      const app = await runExt(`<script>import { user } from './s.js'; $: user.name</script><p>{user.name}</p>`,
        { './s.js': ['user'] }, { './s.js': { user } })
      expect(app.find('p').textContent).toBe('Al')
      rt.watchProxy(user).name = 'Bo'
      rt.flushSync()
      expect(app.find('p').textContent).toBe('Bo')
    })

    it('with no externalSignals config an import renders as the plain value it is', async () => {
      const app = await run(`<script>import { x } from './m.js'</script><p>{x}</p>`, { imports: { './m.js': { x: 'plain' } } })
      expect(app.find('p').textContent).toBe('plain')
    })

    it('a function body reads a listed signal as one, so a call answers its current value', async () => {
      const params = extSignal({ id: 1 })
      const app = await runExt(`<script>
import { params } from 'sierra/router'
let shown = ''
function getKey() { return params.id }
function show() { shown = getKey() }
</script><p>{shown}</p><button onclick={show}>x</button>`,
        { 'sierra/router': ['params'] }, { 'sierra/router': { params } })
      app.click()
      expect(app.find('p').textContent).toBe('1')
      params.set({ id: 2 })
      app.click()
      expect(app.find('p').textContent).toBe('2')
    })
  })

  describe('snippet accessor injection', () => {
    it('a snippet name in a template expression is the snippet', async () => {
      const { seen, imports } = logger()
      await run(
        `<script>
import { log } from './log.js'
function provideSlot(name, fn) { log(name, typeof fn); return null }
</script>
{#snippet sidebar()}<p>hi</p>{/snippet}
{provideSlot('sidebar', sidebar)}`, { imports })
      expect(seen[0]).toEqual(['sidebar', 'function'])
    })

    it('snippet accessor does not shadow a let/prop with the same name', async () => {
      const { seen, imports } = logger()
      await run(
        `<script>
import { log } from './log.js'
export let sidebar = null
function provideSlot(name, fn) { log(fn); return null }
</script>
{provideSlot('sidebar', sidebar)}`, { imports, props: { sidebar: 'the prop' } })
      expect(seen[0]).toBe('the prop')
    })

    // FJS-D2400: one name with two resolution rules resolved, in silence, to the
    // one the author did not mean -- `{@attach track}` attached the snippet.
    const errorsOf = async (src) => (await compile(src, { css: false })).analysis.errors
    it('a snippet sharing its name with a script const is refused, naming both', async () => {
      const errors = await errorsOf(
        `<script>
const track = (el) => () => {}
</script>
{#snippet track()}<div {@attach track}></div>{/snippet}
{@render track()}`
      )
      expect(errors.join('\n')).toMatch(/\{#snippet track\(\)\} and the script's `const track` share one name/)
    })

    it('a snippet sharing its name with a prop, an import or a boundary snippet is refused', async () => {
      expect((await errorsOf(`<script>export let header = null</script>{#snippet header()}<h1></h1>{/snippet}{@render header()}`)).join('\n'))
        .toMatch(/`export let header`/)
      expect((await errorsOf(`<script>import { row } from './x.js'</script><div>{#snippet row()}<b></b>{/snippet}{@render row()}</div>`)).join('\n'))
        .toMatch(/`import row`/)
      expect((await errorsOf(`<script>let failed = 1</script><mesa:boundary>{#snippet failed()}<b></b>{/snippet}<p>x</p></mesa:boundary>`)).join('\n'))
        .toMatch(/`let failed`/)
    })

    it("a snippet passed to a child component is the child's slot and may share a script name", async () => {
      const src = `<script>import Card from './Card.mesa'
export let actions = null</script><Card>{#snippet actions()}<b></b>{/snippet}</Card>`
      expect(await errorsOf(src)).toHaveLength(0)
      expect(await cx(src)).toMatch(/\$\$snip\d+_actions/)
    })

    it('multiple snippets each get their own accessor', async () => {
      const { seen, imports } = logger()
      await run(
        `<script>
import { log } from './log.js'
function provide(n, f) { log(n, f); return null }
</script>
{#snippet header()}<h1>H</h1>{/snippet}
{#snippet footer()}<footer>F</footer>{/snippet}
{provide('header', header)}{provide('footer', footer)}`, { imports })
      const [[n1, header], [n2, footer]] = seen
      expect([n1, n2]).toEqual(['header', 'footer'])
      expect(typeof header).toBe('function')
      expect(typeof footer).toBe('function')
      expect(header).not.toBe(footer)
    })
  })

  describe('assignment rewriting', () => {
    it('count++ in a function re-renders the text', async () => {
      const app = await run(`<script>let count = 0; function inc() { count++; }</script><p>{count}</p><button onclick={inc}>x</button>`)
      app.click()
      expect(app.find('p').textContent).toBe('1')
    })
    it('count = x in a function re-renders the text', async () => {
      const app = await run(`<script>let count = 5; function reset() { count = 0; }</script><p>{count}</p><button onclick={reset}>x</button>`)
      app.click()
      expect(app.find('p').textContent).toBe('0')
    })
    it('count += n in a function adds to the current value', async () => {
      const app = await run(`<script>let count = 0; function add(n) { count += n; }</script><p>{count}</p><button onclick={() => add(3)}>x</button>`)
      app.click()
      app.click()
      expect(app.find('p').textContent).toBe('6')
    })
  })

  describe('let init from prop', () => {
    it('static prop default — the initializer stands in for a missing prop', async () => {
      const fn = await load(`<script>export let price = 49.99</script><p>{price}</p>`)
      expect(mountLive(fn).find('p').textContent).toBe('49.99')
      expect(mountLive(fn, { price: 10 }).find('p').textContent).toBe('10')
    })
    it('reactive prop default — reads a derived declared before it', async () => {
      const fn = await load(`<script>let count = 2\nconst double = count * 2\nexport let test = double</script><p>{test}</p>`)
      expect(mountLive(fn).find('p').textContent).toBe('4')
      expect(mountLive(fn, { test: 7 }).find('p').textContent).toBe('7')
    })
  })

  describe('DOM traversal', () => {
    it('a binding inside nested markup writes the node it names', async () => {
      const app = await run(`<script>let x=0; function inc(){ x++ }</script><div><span>a</span><p>{x}</p></div><button onclick={inc}>+</button>`)
      app.click()
      expect(app.find('div').innerHTML).toMatch(/^<span[^>]*>a<\/span><p[^>]*>1<\/p>$/)
    })
    it('a binding in a later sibling writes that sibling, not the first', async () => {
      const app = await run(`<script>let x=0; function inc(){ x++ }</script><p>a</p><p>{x}</p><button onclick={inc}>+</button>`)
      app.click()
      expect(app.host.querySelectorAll('p')[0].textContent).toBe('a')
      expect(app.host.querySelectorAll('p')[1].textContent).toBe('1')
    })
    it('a write re-renders only the binding that reads it', async () => {
      const { runtime, calls } = counting(['set_text'])
      const app = mountLive(await load(`<script>let a=0\nlet b=0\nfunction inc(){ b++ }</script><p>{a}</p><p>{b}</p><button onclick={inc}>+</button>`, { runtime }))
      calls.set_text = 0
      app.click()
      const [pa, pb] = app.host.querySelectorAll('p')
      expect([pa.textContent, pb.textContent]).toEqual(['0', '1'])
      expect(calls.set_text).toBe(1)
    })
  })

  describe('bind:value', () => {
    it('bind:value carries typing into the let and a write to the let back into the box', async () => {
      const app = await run(`<script>let q = ''; function clear(){ q = 'reset' }</script><input bind:value={q}/><p>{q}</p><button onclick={clear}>x</button>`)
      const input = app.find('input')
      input.value = 'hi'
      input.dispatchEvent(new Event('input', { bubbles: true }))
      rt.flushSync()
      expect(app.find('p').textContent).toBe('hi')
      app.click()
      expect(input.value).toBe('reset')
    })
  })

  describe('style:', () => {
    const styled = (script, attrs, inc) =>
      run(`<script>${script}\nfunction inc(){ ${inc} }</script><div ${attrs}>x</div><button onclick={inc}>+</button>`)

    it('pure expression — style:color={expr} follows the expression', async () => {
      const app = await styled(`let c = 'red'`, `style:color={c}`, `c = 'blue'`)
      expect(app.find('div').style.color).toBe('red')
      app.click()
      expect(app.find('div').style.color).toBe('blue')
    })
    it('mixed template literal — style:font-size="{size}px" follows the value with its unit', async () => {
      const app = await styled(`let size = 16`, `style:font-size="{size}px"`, `size = 20`)
      expect(app.find('div').style.fontSize).toBe('16px')
      app.click()
      expect(app.find('div').style.fontSize).toBe('20px')
    })
    it('shorthand — style:display (no value) reads the let of that name', async () => {
      const app = await styled(`let display = 'none'`, `style:display`, `display = 'block'`)
      expect(app.find('div').style.display).toBe('none')
      app.click()
      expect(app.find('div').style.display).toBe('block')
    })
    it('shorthand reads the signal named for the property (FJS-2177)', async () => {
      const app = await run(`<script>let fontSize = '2px'; const b = () => fontSize = '3px'</script><div style:font-size onclick={b}>x</div>`)
      expect(app.find('div').style.fontSize).toBe('2px')
      app.click('div')
      expect(app.find('div').style.fontSize).toBe('3px')
    })
    it('multiple on same element each follow their own signal', async () => {
      const app = await styled(`let size = 16; let color = 'red'`, `style:font-size="{size}px" style:color={color}`, `color = 'blue'`)
      const { style } = app.find('div')
      expect([style.fontSize, style.color]).toEqual(['16px', 'red'])
      app.click()
      expect([style.fontSize, style.color]).toEqual(['16px', 'blue'])
    })
  })

  describe('component instantiation', () => {
    const Qty = () => load(`<script>export let qty = 0</script><b>{qty}</b>`)
    const ClassChild = () => load(`<span {class}>x</span>`)

    it('a child renders at its own place among the parent\'s nodes', async () => {
      const app = await run(
        `<script>import Child from './Child.mesa'\nlet n = 0;</script><p>a</p><Child qty={n}/><p>z</p>`,
        { imports: { './Child.mesa': { default: await Qty() } } })
      expect([...app.host.children].map(e => e.outerHTML).join('')).toBe('<p>a</p><b>0</b><p>z</p>')
    })
    it('a reactive prop carries the parent\'s write into the child', async () => {
      const app = await run(
        `<script>import Child from './Child.mesa'\nlet n = 0;</script><Child qty={n}/><button onclick={() => n++}>+</button>`,
        { imports: { './Child.mesa': { default: await Qty() } } })
      expect(app.find('b').textContent).toBe('0')
      app.click()
      app.click()
      expect(app.find('b').textContent).toBe('2')
    })
    it('a static prop reaches the child and costs no prop push', async () => {
      const { runtime, calls } = counting(['pushProps'])
      const Child = await load(`<script>export let label = ''</script><b>{label}</b>`, { runtime })
      const app = mountLive(await load(`<script>import Child from './Child.mesa'</script><Child label="hello"/>`,
        { runtime, imports: { './Child.mesa': { default: Child } } }))
      expect(app.find('b').textContent).toBe('hello')
      expect(calls.pushProps).toBe(0)
    })
    it('onclick as plain prop reaches the child as a callable', async () => {
      const Child = await load(`<script>export let onclick = null</script><button onclick={onclick}>x</button>`)
      const app = await run(
        `<script>import Child from './Child.mesa'\nlet n = 0\nfunction fn(){ n++ }</script><Child onclick={fn}/><p>{n}</p>`,
        { imports: { './Child.mesa': { default: Child } } })
      app.click()
      expect(app.find('p').textContent).toBe('1')
    })
    it('class prop on component arrives as the child\'s {class}', async () => {
      const app = await run(`<script>import Btn from './Btn.mesa'</script><Btn class="active" />`,
        { imports: { './Btn.mesa': { default: await ClassChild() } } })
      expect(app.find('span').className).toBe('active')
    })
    it('dynamic class prop on component follows the parent\'s write', async () => {
      const app = await run(
        `<script>import Btn from './Btn.mesa'\nlet cls = 'active'</script><Btn class={cls} /><button onclick={() => cls = 'idle'}>x</button>`,
        { imports: { './Btn.mesa': { default: await ClassChild() } } })
      expect(app.find('span').className).toBe('active')
      app.click()
      expect(app.find('span').className).toBe('idle')
    })
    it('{class} shorthand in child takes the $class a parent hands it', async () => {
      const fn = await ClassChild()
      expect(mountLive(fn, { $class: 'given' }).find('span').className).toBe('given')
      expect(mountLive(fn).find('span').className).toBe('')
    })
    // Was: `bind:class` auto-wires $class, asserted by the presence of
    // `bindInput`. That WAS the defect — `bindInput`'s generic branch is
    // `el[name] = v` and there is no `class` DOM property, so the binding
    // wrote a JS expando and neither direction reached the element
    // (`FJS-478`). The test passed for as long as the feature was broken.
    it('refuses bind:class on an element', async () => {
      await expect(cx(`<input bind:class />`)).rejects.toThrow(/is not a DOM property/)
    })
    it('class on HTML elements is the element\'s own attribute and follows a write', async () => {
      const app = await run(`<script>let cls='a'</script><div class={cls}>x</div><button onclick={() => cls = 'b'}>x</button>`)
      expect(app.find('div').getAttribute('class')).toBe('a')
      app.click()
      expect(app.find('div').getAttribute('class')).toBe('b')
    })

    // A dynamic class attribute used to be emitted as
    // `set_attribute(el, 'class', …)`, which REPLACES the attribute — and the
    // scope class RULE 55's selectors match lives in the template. So an
    // element whose class contained an interpolation lost every style its own
    // component declared for it. Nothing threw and nothing warned: the
    // component rendered, with the author's classes and none of their CSS.
    it('a dynamic class keeps the component scope class', async () => {
      const ctx = await compile(
        `<script>let theme='blue'</script><div class="card {theme}">x</div>` +
        `<button onclick={() => theme = 'red'}>x</button>` +
        `<style>.card { color: red } .blue { background: blue }</style>`,
        // css:false hands the scoped CSS back on ctx.css.result instead of
        // emitting an addStyles call — the same option the REPL uses.
        { debug: false, css: false })
      const id = ctx.css.id
      expect(id).toBeTruthy()
      parseProgram(ctx.result)
      const app = mountLive(execCompiled(ctx.result, rt))
      const div = app.find('div')
      expect(div.matches(`.card.${id}`) && div.matches(`.blue.${id}`)).toBe(true)
      // A write re-runs the binder, and the scope class must outlive it.
      app.click()
      expect(div.matches(`.card.${id}`)).toBe(true)
      expect(div.classList.contains('red')).toBe(true)
      expect(div.classList.contains('blue')).toBe(false)
      // The CSS is scoped onto the selector's subject, so it only matches if
      // the element still carries the class after the binder has run.
      expect(ctx.css.result).toContain(`.card.${id}`)
      expect(ctx.css.result).toContain(`.blue.${id}`)
    })

    // <style> is extracted from the top level only. A nested one was neither
    // collected as component CSS nor left in the template — it vanished, with
    // no error and no warning, and a REPL example shipped a spinner whose
    // @keyframes never existed.
    // {@debug n} and {@nonsense n} compiled to byte-identical output — the tag
    // was dropped at a branch whose comment read "other @directives fall
    // through silently". A typo cost you markup and told you nothing.
    it('warns on an unknown {@tag} and names the known ones', async () => {
      const typo = await compile(
        `<script>let n = 1</script>{@rendr thing()}<p>{n}</p>`, { debug: false, css: false })
      expect(typo.analysis.warnings.join(' ')).toMatch(/Unknown template tag \{@rendr/)
      expect(typo.analysis.warnings.join(' ')).toMatch(/\{@render\}/)

      // A Svelte habit gets pointed at Mesa's actual inspector.
      const dbg = await compile(
        `<script>let n = 1</script>{@debug n}<p>{n}</p>`, { debug: false, css: false })
      expect(dbg.analysis.warnings.join(' ')).toMatch(/\$\.inspect/)
    })

    it('stays silent for every tag Mesa does support', async () => {
      const cases = [
        `<script>let h = '<b>x</b>'</script>{@html h}`,
        `<script>let n = 1</script>{#snippet row(x)}<p>{x}</p>{/snippet}{@render row(n)}`,
        `<script>let n = 2</script>{@const d = n * 2}<p>{d}</p>`,
        // {@attach} lives inside a tag, so it is an attribute and never reaches
        // the systag branch — the warning must not fire for it either.
        `<script>let n = 1; function f(el) {}</script><div {@attach f}>{n}</div>`,
      ]
      for (const src of cases) {
        const out = await compile(src, { debug: false, css: false })
        expect(out.analysis.warnings, src).toEqual([])
      }
    })

    it('warns when a <style> block is nested inside a block', async () => {
      const nested = await compile(
        `{#if true}<style>div { color: red }</style>{/if}`, { debug: false, css: false })
      expect(nested.analysis.warnings.join(' ')).toMatch(/top level of the component/)
      expect(nested.css.result).toBeFalsy()

      const snippet = await compile(
        `{#snippet s()}<style>div { color: red }</style>{/snippet}`, { debug: false, css: false })
      expect(snippet.analysis.warnings.join(' ')).toMatch(/top level of the component/)

      // Top level is the supported position and stays silent.
      const ok = await compile(
        `<div>x</div><style>div { color: red }</style>`, { debug: false, css: false })
      expect(ok.analysis.warnings).toEqual([])
      expect(ok.css.result).toContain('color: red')
    })

    it('a dynamic class still carries the scope class in the DOM', async () => {
      const runtime = await import('../src/runtime.js')
      const ctx = await compile(
        `<script>let theme='blue'</script><div class="card {theme}">x</div>` +
        `<style>.card { color: red }</style>`,
        { debug: false, css: false })
      const Comp = execCompiled(ctx.result, runtime)
      const div = mount(Comp, runtime).find('div')
      expect(div.classList.contains('card')).toBe(true)
      expect(div.classList.contains('blue')).toBe(true)
      expect(div.classList.contains(ctx.css.id)).toBe(true)
    })

    // RULE 55's cross-component consequence, and the reason the REPL's
    // classSystem example had to change: passing a class into a child delivers
    // the NAME, but the parent's rule is scoped to the PARENT's hash and the
    // child's elements never carry it. The markup looks right and nothing is
    // styled. `:global(...)` is the documented escape.
    it('a class handed to a child is NOT reached by the parent\'s scoped rule', async () => {
      const runtime = await import('../src/runtime.js')
      const Chip = await compileAndExec(
        `<script>export let label = ''</script><span {class}>{label}</span>`, runtime)

      const scoped = await compile(
        `<script>import Chip from './Chip.mesa'</script><Chip label="x" class="chip" />` +
        `<style>.chip { background: #dcfce7 }</style>`,
        { debug: false, css: false })
      const id = scoped.css.id
      expect(scoped.css.result).toBe(`.chip.${id} { background: #dcfce7 }`)

      const P = execCompiled(scoped.result, runtime, { './Chip.mesa': { default: Chip } })
      const span = mount(P, runtime).find('span')
      expect(span.className).toBe('chip')             // the name arrives…
      expect(span.matches(`.chip.${id}`)).toBe(false) // …the rule cannot match it

      // :global drops the hash, so the same rule reaches the child.
      const global_ = await compile(
        `<script>import Chip from './Chip.mesa'</script><Chip label="x" class="chip" />` +
        `<style>:global(.chip) { background: #dcfce7 }</style>`,
        { debug: false, css: false })
      expect(global_.css.result).toBe('.chip { background: #dcfce7 }')
      const P2 = execCompiled(global_.result, runtime, { './Chip.mesa': { default: Chip } })
      expect(mount(P2, runtime).find('span').matches('.chip')).toBe(true)
    })
  })

  describe('event modifiers', () => {
    const counter = `let n = 0\nfunction fn(e){ n++ }`
    const fire = (el, type, init = {}) => {
      const ev = new Event(type, { bubbles: true, cancelable: true, ...init })
      el.dispatchEvent(ev)
      rt.flushSync()
      return ev
    }
    // A debounce or throttle waits on the runtime clock; a virtual one moves
    // only when the test says so.
    const withClock = async (start, body) => {
      const v = rt.virtualClock(start)
      rt.clock.use(v)
      try { await body(async ms => { await v.advance(ms); rt.flushSync() }) } finally { rt.clock.use(null) }
    }

    it('preventDefault — the default is cancelled and the handler runs', async () => {
      const app = await run(`<script>${counter}</script><form onsubmit|preventDefault={fn}><button>go</button></form><p>{n}</p>`)
      const ev = fire(app.find('form'), 'submit')
      expect(ev.defaultPrevented).toBe(true)
      expect(app.find('p').textContent).toBe('1')
    })
    it('stopPropagation — an outer handler never hears the event', async () => {
      const app = await run(
        `<script>let outer = 0\nlet inner = 0</script>` +
        `<section onclick={() => outer++}><div onclick|stopPropagation={() => inner++}>x</div></section><p>{inner}/{outer}</p>`)
      fire(app.find('div'), 'click')
      expect(app.find('p').textContent).toBe('1/0')
    })
    it('self — a click on a child does not run it, a click on the element does', async () => {
      const app = await run(`<script>${counter}</script><div onclick|self={fn}><span>in</span></div><p>{n}</p>`)
      fire(app.find('span'), 'click')
      expect(app.find('p').textContent).toBe('0')
      fire(app.find('div'), 'click')
      expect(app.find('p').textContent).toBe('1')
    })
    it('once — the handler runs on the first event only', async () => {
      const app = await run(`<script>${counter}</script><button onclick|once={fn}>x</button><p>{n}</p>`)
      app.click()
      app.click()
      expect(app.find('p').textContent).toBe('1')
    })
    it('passive + capture — heard on the way down, and cannot cancel', async () => {
      const app = await run(
        `<script>let n = 0\nfunction fn(e){ n++; e.preventDefault() }</script>` +
        `<div onscroll|passive|capture={fn}><span>x</span></div><p>{n}</p>`)
      // scroll does not bubble, so only a capturing listener on the div hears
      // one dispatched at the span.
      const ev = fire(app.find('span'), 'scroll', { bubbles: false })
      expect(app.find('p').textContent).toBe('1')
      expect(ev.defaultPrevented).toBe(false)
    })
    it('debounce — a burst runs the handler once, after the quiet period', async () => {
      await withClock(0, async advance => {
        const app = await run(`<script>${counter}</script><input oninput|debounce(300)={fn}/><p>{n}</p>`)
        for (let i = 0; i < 3; i++) fire(app.find('input'), 'input')
        await advance(299)
        expect(app.find('p').textContent).toBe('0')
        await advance(1)
        expect(app.find('p').textContent).toBe('1')
      })
    })
    it('throttle — a burst runs the handler once per window', async () => {
      await withClock(1000, async advance => {
        const app = await run(`<script>${counter}</script><div onscroll|throttle(100)={fn}>x</div><p>{n}</p>`)
        for (let i = 0; i < 3; i++) fire(app.find('div'), 'scroll')
        expect(app.find('p').textContent).toBe('1')
        await advance(100)
        fire(app.find('div'), 'scroll')
        expect(app.find('p').textContent).toBe('2')
      })
    })
    it('debounce with reactive arg — the delay is read at each event', async () => {
      await withClock(0, async advance => {
        const app = await run(
          `<script>let delay = 300\n${counter}</script>` +
          `<input oninput|debounce({delay})={fn}/><button onclick={() => delay = 50}>x</button><p>{n}</p>`)
        fire(app.find('input'), 'input')
        await advance(50)
        expect(app.find('p').textContent).toBe('0')
        await advance(250)
        app.click()
        fire(app.find('input'), 'input')
        await advance(50)
        expect(app.find('p').textContent).toBe('2')
      })
    })
    it('multiple modifiers — the guards run at dispatch, the handler after the quiet period', async () => {
      await withClock(0, async advance => {
        const app = await run(`<script>${counter}</script><form onsubmit|preventDefault|debounce(200)={fn}><b>x</b></form><p>{n}</p>`)
        const ev = fire(app.find('form'), 'submit')
        expect(ev.defaultPrevented).toBe(true)
        expect(app.find('p').textContent).toBe('0')
        await advance(200)
        expect(app.find('p').textContent).toBe('1')
      })
    })
    it('multiple modifiers — self filters at dispatch, so a child event never restarts the wait', async () => {
      await withClock(0, async advance => {
        const app = await run(`<script>${counter}</script><div onclick|self|debounce(100)={fn}><span>in</span></div><p>{n}</p>`)
        fire(app.find('div'), 'click')
        await advance(60)
        fire(app.find('span'), 'click')
        await advance(40)
        expect(app.find('p').textContent).toBe('1')
      })
    })
    it('unknown modifier — compiler error', async () => {
      const ctx = await compile(`<div onclick|magic={fn}>x</div>`, { debug: false, css: false })
      expect(ctx.analysis.errors.some(e => e.includes('magic'))).toBe(true)
    })
    it('delegated click — answered through a delegation root, not by the button', async () => {
      const fn = await load(`<script>${counter}</script><button onclick={fn}>x</button><p>{n}</p>`)
      // Called directly, the component registers no root, so nothing answers.
      const bare = mount(fn, rt)
      fire(bare.find('button'), 'click')
      expect(bare.find('p').textContent).toBe('0')
      const app = mountLive(fn)
      app.click()
      expect(app.find('p').textContent).toBe('1')
    })
    it('focus — a listener on the element hears an event that does not bubble', async () => {
      const app = await run(`<script>${counter}</script><input onfocus={fn}/><p>{n}</p>`)
      fire(app.find('input'), 'focus', { bubbles: false })
      expect(app.find('p').textContent).toBe('1')
    })
    // Delegating one of these registers the handler on a root the event never
    // reaches: the element renders, the browser does its half, and the
    // component's half silently never runs. `<dialog onclose>` was delegated,
    // so Escape closed the dialog and `bind:open` was never written back —
    // the caller's state said "open" forever and the overlay could not reopen.
    // Bubbling is measured in a real browser by
    // `@frontierjs/ui`'s `test/browser/specs/events.spec.mjs`.
    it.each(['close', 'cancel', 'toggle', 'beforetoggle', 'invalid'])(
      '%s does not bubble — its handler hears it on the element',
      async (event) => {
        const app = await run(`<script>${counter}</script><dialog on${event}={fn}>x</dialog><p>{n}</p>`)
        fire(app.find('dialog'), event, { bubbles: false })
        expect(app.find('p').textContent).toBe('1')
      }
    )
  })

  describe('$.context', () => {
    // A provider with a button that writes `v`, and a child reading the
    // context through the declaration `decl`.
    const family = async (decl, provide, write) => {
      const Child = await load(`<script>${decl}</script><b>{theme}</b>`)
      return run(
        `<script>import Child from './Child.mesa'\n${provide}</script><button onclick={() => ${write}}>+</button><Child />`,
        { imports: { './Child.mesa': { default: Child } } })
    }

    it('provide — a signal reaches the child and follows the provider', async () => {
      const app = await family(`const theme = $.context.theme`, `let dark=false\n$.context.theme=dark`, `dark = !dark`)
      expect(app.find('b').textContent).toBe('false')
      app.click()
      expect(app.find('b').textContent).toBe('true')
    })
    it('provide — derived expr: the child reads the expression\'s current value', async () => {
      const app = await family(`const theme = $.context.color`, `let h=220\n$.context.color='hsl('+h+')'`, `h++`)
      expect(app.find('b').textContent).toBe('hsl(220)')
      app.click()
      expect(app.find('b').textContent).toBe('hsl(221)')
    })
    it('const consume — the child renders the provided value', async () => {
      const app = await family(`const theme=$.context.theme`, `let t='dark'\n$.context.theme=t`, `t = 'light'`)
      expect(app.find('b').textContent).toBe('dark')
      app.click()
      expect(app.find('b').textContent).toBe('light')
    })
    it('let consume — creates reactive signal from context', async () => {
      const out = await cx(`<script>let theme=$.context.theme</script><p>{theme}</p>`)
      expect(out).toContain("$$ctxRead('theme')")
      expect(out).toContain('$$sig_theme')
    })
    it('var consume — snapshots the provided value at mount', async () => {
      const app = await family(`var theme=$.context.theme`, `let t='dark'\n$.context.theme=t`, `t = 'light'`)
      expect(app.find('b').textContent).toBe('dark')
      app.click()
      expect(app.find('b').textContent).toBe('dark')
    })
    // The original `const theme = $.context.theme` was once emitted beside the
    // generated one and overwrote it with undefined.
    it('const consume — the read is not overwritten by the source declaration (regression)', async () => {
      const app = await family(`const theme=$.context.theme`, `$.context.theme='dark'`, `0`)
      expect(app.find('b').textContent).toBe('dark')
    })
    // Every other test in this block asserts on emitted TEXT, and that is
    // precisely why this survived: $.context reads worked on the first render
    // and returned `undefined` on every one after it. `contextRead` walks a
    // stack that only exists between push_component and pop_component, and a
    // derived recomputes later — from an effect — when that stack is empty. So
    // the lookup is hoisted out of the derived body and only the CALL stays
    // inside it. Reactive context, the headline feature of $.context, had never
    // actually worked end to end.
    //
    // `mount()` is used deliberately rather than the file's mount() helper:
    // that one calls the component directly, which registers no delegation
    // root, so no click would ever fire.
    const mountLive = (Comp, runtime) => {
      const c = document.createElement('div')
      document.body.appendChild(c)
      const anchor = document.createComment('')
      c.appendChild(anchor)
      runtime.mount(anchor, Comp, { props: {}, root: c })
      runtime.flushSync()
      return c
    }

    it('a child re-reads $.context when the provider changes', async () => {
      const runtime = await import('../src/runtime.js')
      const Child = await compileAndExec(`<script>const n = $.context.n</script><b>{n}</b>`, runtime)
      const parent = await compile(
        `<script>
           import Child from './Child.mesa'
           let n = 0
           $.context.n = n
         </script><button onclick={() => n++}>+</button><Child />`,
        { debug: false, css: false })
      const c = mountLive(
        execCompiled(parent.result, runtime, { './Child.mesa': { default: Child } }), runtime)

      expect(c.querySelector('b').textContent).toBe('0')
      c.querySelector('button').click(); runtime.flushSync()
      expect(c.querySelector('b').textContent).toBe('1')
      c.querySelector('button').click(); runtime.flushSync()
      expect(c.querySelector('b').textContent).toBe('2')
    })

    it('two instances of a provider hold independent context', async () => {
      const runtime = await import('../src/runtime.js')
      const Child = await compileAndExec(
        `<script>const n = $.context.n\nconst inc = $.context.inc</script>` +
        `<i>{n}</i><button onclick={inc}>+</button>`, runtime)
      const box = await compile(
        `<script>
           import Child from './Child.mesa'
           let n = 0
           $.context.n = n
           $.context.inc = () => n++
         </script><div class="box"><Child /></div>`,
        { debug: false, css: false })
      const Box = execCompiled(box.result, runtime, { './Child.mesa': { default: Child } })
      const app = await compile(
        `<script>import Box from './Box.mesa'</script><Box /><Box />`,
        { debug: false, css: false })
      const c = mountLive(
        execCompiled(app.result, runtime, { './Box.mesa': { default: Box } }), runtime)

      const vals = () => [...c.querySelectorAll('i')].map((e) => e.textContent)
      expect(vals()).toEqual(['0', '0'])
      c.querySelectorAll('button')[0].click(); runtime.flushSync()
      c.querySelectorAll('button')[0].click(); runtime.flushSync()
      expect(vals()).toEqual(['2', '0'])          // the second instance is untouched
      c.querySelectorAll('button')[1].click(); runtime.flushSync()
      expect(vals()).toEqual(['2', '1'])
    })

    it('a provider and its reader reach the runtime\'s context stack once each', async () => {
      const { runtime, calls } = counting(['contextProvide', 'contextRead'])
      const Child = await load(`<script>const x = $.context.x</script><b>{x}</b>`, { runtime })
      const app = mountLive(await load(`<script>import Child from './Child.mesa'\nlet x=1\n$.context.x=x</script><Child />`,
        { runtime, imports: { './Child.mesa': { default: Child } } }), runtime)
      expect(app.querySelector('b').textContent).toBe('1')
      expect(calls).toEqual({ contextProvide: 1, contextRead: 1 })
    })
    it('a component that never names $.context costs no context call', async () => {
      const { runtime, calls } = counting(['contextProvide', 'contextRead'])
      mountLive(await load(`<script>let count=0</script><p>{count}</p>`, { runtime }), runtime)
      expect(calls).toEqual({ contextProvide: 0, contextRead: 0 })
    })
    it('error — $.context provide inside a function', async () => {
      const ctx = await compile(
        `<script>function init() { $.context.theme = 'dark' }</script><div></div>`,
        { debug: false, css: false }
      )
      expect(ctx.analysis.errors.some(e => e.includes('$context') && e.includes('function'))).toBe(true)
    })
  })

  describe('bind:this', () => {
    it('bind:this writes the element into the let', async () => {
      const app = await run(`<script>let el = null</script><div bind:this={el}></div><p>{el ? el.tagName : 'none'}</p>`)
      expect(app.find('p').textContent).toBe('DIV')
    })
    it('error on non-let', async () => {
      const ctx = await compile(`<script>const el = null</script><div bind:this={el}></div>`, { debug: false, css: false })
      expect(ctx.analysis.errors.some(e => e.includes('let'))).toBe(true)
    })
  })

  // A global target outlives the component, so each test removes what it mounted.
  const counted = target => `<script>let n = 0\nfunction fn(){ n++ }</script><mesa:${target} onclick={fn} /><output>{n}</output>`

  describe('mesa:window', () => {
    // The two templates are one HTML string, an element and a fragment.
    it('mounts beside a component whose template is the same HTML, in either order (FJS-4776)', async () => {
      for (const [tag, windowFirst] of [['dfn', false], ['samp', true]]) {
        const lone   = `<script>let n = 1</script><${tag}>{n}</${tag}>`
        const behind = `<script>let n = 2\nfunction fn(){ n++ }</script><mesa:window onresize={fn} /><${tag}>{n}</${tag}>`
        const apps = []
        for (const src of windowFirst ? [behind, lone] : [lone, behind]) apps.push(await run(src))
        expect(apps.map(app => app.find(tag).textContent)).toEqual(windowFirst ? ['2', '1'] : ['1', '2'])
        apps.forEach(app => app.destroy())
      }
    })
    it('onevent — a window event runs the handler', async () => {
      const app = await run(`<script>let n = 0\nfunction fn(){ n++ }</script><mesa:window onresize={fn} /><output>{n}</output>`)
      window.dispatchEvent(new Event('resize'))
      rt.flushSync()
      expect(app.find('output').textContent).toBe('1')
      app.destroy()
    })
    it('bind:prop — the let reads the window property and follows its event', async () => {
      const was = window.innerWidth
      const app = await run(`<script>let w=0</script><mesa:window bind:innerWidth={w} /><output>{w}</output>`)
      try {
        expect(app.find('output').textContent).toBe(String(was))
        Object.defineProperty(window, 'innerWidth', { value: was + 123, configurable: true, writable: true })
        window.dispatchEvent(new Event('resize'))
        rt.flushSync()
        expect(app.find('output').textContent).toBe(String(was + 123))
      } finally {
        app.destroy()
        delete window.innerWidth
      }
    })
    it('error — children in mesa:window', async () => {
      const ctx = await compile(
        `<script>let w=0</script><mesa:window bind:innerWidth={w}><p>bad</p></mesa:window><p>{w}</p>`,
        { debug: false, css: false }
      )
      expect(ctx.analysis.errors.some(e => e.includes('mesa:window'))).toBe(true)
    })
    it('error — a prop bindWindow does not listen for', async () => {
      const ctx = await compile(
        `<script>let on=true</script><mesa:window bind:online={on} /><p>{on}</p>`,
        { debug: false, css: false }
      )
      expect(ctx.analysis.errors.some(e => e.includes('bind:online') && e.includes('innerWidth'))).toBe(true)
    })
    it('self-closing mesa:window is fine', async () => {
      const ctx = await compile(
        `<script>let w=0</script><mesa:window bind:innerWidth={w} /><p>{w}</p>`,
        { debug: false, css: false }
      )
      expect(ctx.analysis.errors.length).toBe(0)
    })
  })

  describe('mesa:head', () => {
    it('its children land in document.head and leave with the component', async () => {
      const app = await run(`<mesa:head><title>mesa-head-probe</title></mesa:head><p>x</p>`)
      const probe = () => [...document.head.querySelectorAll('title')].filter(t => t.textContent === 'mesa-head-probe')
      expect(probe()).toHaveLength(1)
      expect(app.find('title')).toBe(null)
      app.destroy()
      expect(probe()).toHaveLength(0)
    })
  })

  describe('mesa:document', () => {
    it('onevent — a document event runs the handler', async () => {
      const app = await run(counted('document'))
      document.dispatchEvent(new Event('click'))
      rt.flushSync()
      expect(app.find('output').textContent).toBe('1')
      app.destroy()
    })
    it('error — children in mesa:document', async () => {
      const ctx = await compile(
        `<mesa:document onclick={fn}><p>bad</p></mesa:document><p>x</p>`,
        { debug: false, css: false }
      )
      expect(ctx.analysis.errors.some(e => e.includes('mesa:document'))).toBe(true)
    })
  })

  describe('mesa:body', () => {
    it('onevent — a body event runs the handler', async () => {
      const app = await run(counted('body'))
      document.body.dispatchEvent(new Event('click'))
      rt.flushSync()
      expect(app.find('output').textContent).toBe('1')
      app.destroy()
    })
    it('error — children in mesa:body', async () => {
      const ctx = await compile(
        `<mesa:body onclick={fn}><p>bad</p></mesa:body><p>x</p>`,
        { debug: false, css: false }
      )
      expect(ctx.analysis.errors.some(e => e.includes('mesa:body'))).toBe(true)
    })
  })

  describe('mesa:portal', () => {
    it('its content renders in the target, not in place', async () => {
      const app = await run(`<mesa:portal to={document.body}><div class="portal-probe-a">hello</div></mesa:portal><p>x</p>`)
      const moved = document.querySelectorAll('.portal-probe-a')
      expect(moved).toHaveLength(1)
      expect(moved[0].parentNode).toBe(document.body)
      expect(app.find('.portal-probe-a')).toBe(null)
      app.destroy()
      expect(document.querySelector('.portal-probe-a')).toBe(null)
    })
    it('reactive to expression — content waits for a target and moves when it arrives', async () => {
      const dest = document.createElement('section')
      document.body.appendChild(dest)
      const imports = { './dest.js': { dest } }
      const app = await run(
        `<script>import { dest } from './dest.js'\nlet target = null</script>` +
        `<mesa:portal to={target}><div class="portal-probe-b">x</div></mesa:portal><button onclick={() => target = dest}>go</button>`,
        { imports })
      expect(document.querySelector('.portal-probe-b')).toBe(null)
      app.click()
      expect(dest.querySelector('.portal-probe-b')).not.toBe(null)
      app.destroy()
      dest.remove()
    })
    it('static content lands in the target once', async () => {
      const app = await run(`<mesa:portal to={document.body}><div class="portal-probe-c">static</div></mesa:portal><p>x</p>`)
      expect(document.querySelectorAll('.portal-probe-c')).toHaveLength(1)
      app.destroy()
    })
  })

  describe('bind:group', () => {
    const change = (app, sel) => {
      const el = app.find(sel)
      el.checked = !el.checked
      el.dispatchEvent(new Event('change', { bubbles: true }))
      rt.flushSync()
    }

    it('checkbox — a tick adds its value, an untick removes it, a write ticks the box', async () => {
      const app = await run(
        `<script>let s=[]</script><input type="checkbox" bind:group={s} value="a"><p>{s.join(',')}</p>` +
        `<button onclick={() => s = ['a']}>x</button>`)
      change(app, 'input')
      expect(app.find('p').textContent).toBe('a')
      change(app, 'input')
      expect(app.find('p').textContent).toBe('')
      app.click()
      expect(app.find('input').checked).toBe(true)
    })
    it('radio — the chosen box writes its value, a write chooses the box', async () => {
      const app = await run(
        `<script>let size='M'</script><input type="radio" bind:group={size} value="S"><input type="radio" bind:group={size} value="M">` +
        `<p>{size}</p><button onclick={() => size = 'S'}>x</button>`)
      const [s, m] = app.host.querySelectorAll('input')
      expect([s.checked, m.checked]).toEqual([false, true])
      app.click()
      expect([s.checked, m.checked]).toEqual([true, false])
      m.checked = true
      m.dispatchEvent(new Event('change', { bubbles: true }))
      rt.flushSync()
      expect(app.find('p').textContent).toBe('M')
    })
    it('multiple checkboxes — each box drives its own value in the one array', async () => {
      const app = await run(
        `<script>let s=[]</script><input type="checkbox" bind:group={s} value="a"><input type="checkbox" bind:group={s} value="b"><p>{s.join(',')}</p>`)
      change(app, 'input[value="b"]')
      change(app, 'input[value="a"]')
      expect(app.find('p').textContent).toBe('b,a')
      change(app, 'input[value="b"]')
      expect(app.find('p').textContent).toBe('a')
    })
    it('error on non-let', async () => {
      const ctx = await compile(
        `<script>const s=[]</script><input type="checkbox" bind:group={s} value="a">`,
        { debug: false, css: false }
      )
      expect(ctx.analysis.errors.some(e => e.includes('let'))).toBe(true)
    })
  })

  describe('$.transition and $.entrance', () => {
    it('$.transition in script — runs the update it wraps, from a module-scope $', async () => {
      const src = `<script>let show = true\nfunction toggle() { $.transition(() => show = !show) }</script>` +
        `<button onclick={toggle}>x</button>{#if show}<p>on</p>{/if}`
      const app = await run(src)
      expect(app.find('p')).not.toBe(null)
      app.click()
      await settle()
      expect(app.find('p')).toBe(null)

      const out = await cx(src)
      // The five animation helpers are instance-independent, so they live on a
      // module-scope object the per-instance `$` inherits — mounting allocates
      // one object and copies nothing (FJS-D132). No run-time read tells one
      // object from a copy, so the allocation claim stays on the output.
      expect(out).toContain('const $$shared = {')
      expect(out).toContain('transition: $$runtime.transition')
      expect(out).toContain('const $ = Object.create($$shared);')
      // and the shared half is declared once, outside the component function
      expect(out.indexOf('const $$shared = {')).toBeLessThan(out.indexOf('export default function'))
    })
    it('$ not injected when not used', async () => {
      const out = await cx(`<script>let count = 0</script><p>{count}</p>`)
      expect(out).not.toContain('const $ =')
    })
  })

  describe('{@attach}', () => {
    // An attachment that stamps its argument on the element and records its cleanup.
    const tooltipImports = () => {
      const cleaned = []
      return {
        cleaned,
        imports: { './t.js': { tooltip: c => el => { el.dataset.tip = c; return () => cleaned.push(c) } } },
      }
    }

    it('DOM element — the attachment receives the element and re-runs on its argument', async () => {
      const { cleaned, imports } = tooltipImports()
      const app = await run(
        `<script>import {tooltip} from './t.js'; let c = 'hi'</script><div {@attach tooltip(c)}>x</div><button onclick={() => c = 'yo'}>x</button>`,
        { imports })
      expect(app.find('div').dataset.tip).toBe('hi')
      app.click()
      expect(app.find('div').dataset.tip).toBe('yo')
      expect(cleaned).toEqual(['hi'])
    })
    it('DOM element — inline arrow function runs on the element', async () => {
      const app = await run(`<div {@attach (el) => el.setAttribute('data-on', 'yes')}>x</div>`)
      expect(app.find('div').getAttribute('data-on')).toBe('yes')
    })
    it('DOM element — multiple on same element each run', async () => {
      const app = await run(
        `<script>function foo(el){ el.dataset.a = '1' }\nfunction bar(el){ el.dataset.b = '2' }</script><div {@attach foo} {@attach bar}>x</div>`)
      expect({ ...app.find('div').dataset }).toEqual({ a: '1', b: '2' })
    })
    // The test names once said a component took attachments; the compiler
    // refuses them, since a component has no element of its own to hand one.
    it('component — an attachment on a component is refused', async () => {
      const ctx = await compile(`<script>import Btn from './Btn.mesa'\nlet c = 'hi'</script><Btn {@attach tooltip(c)} />`,
        { debug: false, css: false })
      expect(ctx.analysis.errors.join(' ')).toMatch(/\{@attach\} is not valid on <Btn>/)
    })
    it('component — each of multiple attachments is refused', async () => {
      const ctx = await compile(`<script>import Btn from './Btn.mesa'</script><Btn {@attach foo} {@attach bar} />`,
        { debug: false, css: false })
      expect(ctx.analysis.errors.filter(e => /\{@attach\} is not valid on <Btn>/.test(e))).toHaveLength(2)
    })
    it('{@attach} in text content is a compiler error', async () => {
      const ctx = await compile('<h2>{@attach fn} title</h2>', { css: false })
      expect(ctx.analysis.errors.some(e => e.includes('@attach'))).toBe(true)
    })
  })

  describe('{@html}', () => {
    it('reactive expression — the markup is parsed in place and replaced on a write', async () => {
      const app = await run(
        `<script>let h = '<b>hi</b>'</script><i>a</i>{@html h}<i>z</i><button onclick={() => h = '<em>yo</em><s>!</s>'}>x</button>`)
      const between = () => app.host.innerHTML.match(/<i>a<\/i>(.*)<i>z<\/i>/)[1].replace(/<!--.*?-->/g, '')
      expect(between()).toBe('<b>hi</b>')
      app.click()
      expect(between()).toBe('<em>yo</em><s>!</s>')
      expect(app.find('b')).toBe(null)
    })
    it('static string — the markup is parsed, not escaped', async () => {
      const app = await run(`{@html '<em>hello</em>'}`)
      expect(app.find('em').textContent).toBe('hello')
    })
  })

  describe('Rule 22 — bind: on export const/var is a compiler error', () => {
    it('bind: on export const is an error', async () => {
      const ctx = await compile(
        `<script>export const label = 'x'</script><input bind:value={label} />`,
        { css: false, debug: false }
      )
      expect(ctx.analysis.errors.some(e => e.includes('export const') && e.includes('bind:'))).toBe(true)
    })
    it('bind: on export var is an error', async () => {
      const ctx = await compile(
        `<script>export var rate = 0.08</script><input bind:value={rate} />`,
        { css: false, debug: false }
      )
      expect(ctx.analysis.errors.some(e => e.includes('export var') && e.includes('bind:'))).toBe(true)
    })
    it('bind: on export let is OK', async () => {
      const ctx = await compile(
        `<script>export let val = 'x'</script><input bind:value={val} />`,
        { css: false, debug: false }
      )
      expect(ctx.analysis.errors).toHaveLength(0)
    })
  })

  describe('#if', () => {
    it('the branch follows its condition', async () => {
      const app = await run(`<script>let show = true;</script>{#if show}<p>yes</p>{/if}<button onclick={() => show = !show}>x</button>`)
      expect(app.find('p').textContent).toBe('yes')
      app.click()
      expect(app.find('p')).toBe(null)
      app.click()
      expect(app.find('p').textContent).toBe('yes')
    })
  })

  describe('#each', () => {
    const texts = (app, sel) => app.host.querySelectorAll(sel).length
      ? [...app.host.querySelectorAll(sel)].map(e => e.textContent) : []

    it('a row per item, following a write to the array', async () => {
      const app = await run(
        `<script>let items = [];</script>{#each items as item}<li>{item}</li>{/each}<button onclick={() => items = [...items, items.length]}>x</button>`)
      expect(texts(app, 'li')).toEqual([])
      app.click()
      app.click()
      expect(texts(app, 'li')).toEqual(['0', '1'])
    })
    it('array destructure in as clause — the parts render and the key keeps a row\'s node', async () => {
      const app = await run(
        `<script>let pairs = [['a', 1], ['b', 2]]</script>{#each pairs as [k, v] (k)}<dt>{k}</dt><dd>{v}</dd>{/each}` +
        `<button onclick={() => pairs = [['b', 3], ['a', 1]]}>x</button>`)
      expect(texts(app, 'dd')).toEqual(['1', '2'])
      const a = app.find('dt')
      app.click()
      expect(texts(app, 'dt')).toEqual(['b', 'a'])
      expect(texts(app, 'dd')).toEqual(['3', '1'])
      expect(app.host.querySelectorAll('dt')[1]).toBe(a)
    })
    it.each([
      ['in place', `[{ id: 1, name: 'z' }, { id: 2, name: 'b' }]`, ['z', 'b'], [0, 1]],
      ['reordered', `[{ id: 2, name: 'b' }, { id: 1, name: 'z' }]`, ['b', 'z'], [1, 0]],
    ])('object destructure in as clause — a new object under a kept key redraws its row, %s', async (_, next, names, order) => {
      const app = await run(
        `<script>let users = [{ id: 1, name: 'a' }, { id: 2, name: 'b' }]</script>{#each users as {name, id} (id)}<li>{name}</li>{/each}` +
        `<button onclick={() => users = ${next}}>x</button>`)
      const rows = [...app.host.querySelectorAll('li')]
      expect(texts(app, 'li')).toEqual(['a', 'b'])
      app.click()
      expect(texts(app, 'li')).toEqual(names)
      expect([...app.host.querySelectorAll('li')]).toEqual(order.map(i => rows[i]))
    })
    // `location` is a global in Node and in a DOM both, and `shade` is a script
    // const: a name the template binds shadows either, and follows its value.
    it.each([
      ['an item', n => `{#each rows as ${n}}<p>{${n}.v}</p>{/each}`],
      ['a destructured item', n => `{#each rows as { v: ${n} }}<p title={${n}}>{${n}}</p>{/each}`],
      ['a {@const}', n => `{#each rows as r}{@const ${n} = r.v}<p>{${n}}</p>{/each}`],
      ['a snippet parameter', n => `{#snippet s(${n})}<p>{${n}}</p>{/snippet}{@render s(rows[0].v)}`],
    ])('%s named for a global or a script const follows its value', async (_, markup) => {
      for (const name of ['location', 'shade']) {
        const app = await run(
          `<script>const shade = 'script'\nlet rows = [{ v: 'a' }]</script>${markup(name)}` +
          `<button onclick={() => rows = [{ v: 'z' }]}>{shade}</button>`)
        const p = app.find('p')
        expect(p.textContent).toBe('a')
        app.click()
        expect(app.find('p')).toBe(p)
        expect(p.textContent).toBe('z')
        if (p.hasAttribute('title')) expect(p.title).toBe('z')
        expect(app.find('button').textContent).toBe('script')
      }
    })
    it('destructure with index — each row reads its position', async () => {
      const app = await run(
        `<script>let items = [{ name: 'a' }, { name: 'b' }]</script>{#each items as {name}, i}<p>{i}: {name}</p>{/each}` +
        `<button onclick={() => items = items.slice(1)}>x</button>`)
      expect(texts(app, 'p')).toEqual(['0: a', '1: b'])
      app.click()
      expect(texts(app, 'p')).toEqual(['0: b'])
    })
    it('a destructured key is the row\'s value, not a let of the same name', async () => {
      const app = await run(
        `<script>let id = 'outer'
let items = [{ id: 1 }, { id: 2 }]</script>{#each items as { id } (id)}<p>{id}</p>{/each}` +
        `<button onclick={() => items = [items[1], items[0]]}>{id}</button>`)
      const [one, two] = app.host.querySelectorAll('p')
      app.click()
      expect([...app.host.querySelectorAll('p')]).toEqual([two, one])
      expect(texts(app, 'p')).toEqual(['2', '1'])
    })
  })

  describe('#key', () => {
    it('a key change remounts the block with the new value', async () => {
      const app = await run(`<script>let id = 1</script>{#key id}<p>{id}</p>{/key}<button onclick={() => id++}>x</button>`)
      const first = app.find('p')
      app.click()
      expect(app.find('p').textContent).toBe('2')
      expect(app.find('p')).not.toBe(first)
    })
    it('key expression is tracked — static content is rebuilt on a key change', async () => {
      const app = await run(`<script>let id = 1</script>{#key id}<p>hi</p>{/key}<button onclick={() => id++}>x</button>`)
      const first = app.find('p')
      app.click()
      expect(app.find('p')).not.toBe(first)
      expect(app.host.querySelectorAll('p')).toHaveLength(1)
    })
    it('the inner block mounts in the key\'s place among its siblings', async () => {
      const app = await run(`<script>let id = 1</script><i>a</i>{#key id}<p>{id}</p>{/key}<i>z</i><button onclick={() => id++}>x</button>`)
      app.click()
      expect([...app.host.children].map(e => e.textContent).slice(0, 3)).toEqual(['a', '2', 'z'])
    })
    it('a component inside is a fresh instance, its own state reset, on a key change', async () => {
      const UserForm = await load(
        `<script>export let id = 0\nlet edits = 0</script><span>{id}:{edits}</span><i onclick={() => edits++}>e</i>`)
      const app = await run(
        `<script>import UserForm from './UserForm.mesa'\nlet userId = 1</script>{#key userId}<UserForm id={userId} />{/key}<button onclick={() => userId++}>x</button>`,
        { imports: { './UserForm.mesa': { default: UserForm } } })
      app.click('i')
      expect(app.find('span').textContent).toBe('1:1')
      app.click()
      expect(app.find('span').textContent).toBe('2:0')
    })
  })

  describe('#snippet + @render', () => {
    it('{#snippet} defines markup that {@render} draws', async () => {
      const app = await run(`{#snippet tip()}<p>hi</p>{/snippet}{@render tip()}`)
      expect(app.find('p').textContent).toBe('hi')
    })
    it('snippet args reach the body in order', async () => {
      const app = await run(`{#snippet row(item, idx)}<li>{idx}:{item}</li>{/snippet}<ul>{@render row('x', 0)}{@render row('y', 1)}</ul>`)
      expect([...app.host.querySelectorAll('li')].map(e => e.textContent)).toEqual(['0:x', '1:y'])
    })
    // An argument is passed as `() => value`, not as the value: the snippet's
    // DOM is built once, so a value read at build time is frozen there and
    // the caller's next value never reaches the markup.
    it('{@render} hands each arg as a live value, so the caller\'s write reaches the markup', async () => {
      const app = await run(
        `<script>let c = 'a'</script>{#snippet chip(x)}<span>{x}</span>{/snippet}{@render chip(c)}<button onclick={() => c = 'b'}>x</button>`)
      expect(app.find('span').textContent).toBe('a')
      app.click()
      expect(app.find('span').textContent).toBe('b')
    })
    it('each render of a snippet is its own copy of the DOM', async () => {
      const app = await run(`{#snippet row(x)}<p>{x}</p>{/snippet}{@render row('a')}{@render row('b')}`)
      const [a, b] = app.host.querySelectorAll('p')
      expect([a.textContent, b.textContent]).toEqual(['a', 'b'])
      expect(a).not.toBe(b)
    })
    it('snippet closes over outer reactive let', async () => {
      const app = await run(`<script>let count = 0</script>{#snippet box()}<p>{count}</p>{/snippet}{@render box()}<button onclick={() => count++}>+</button>`)
      app.click()
      expect(app.find('p').textContent).toBe('1')
    })
    it('multiple {#snippet} definitions coexist', async () => {
      const app = await run(`{#snippet a()}<p>a</p>{/snippet}{#snippet b()}<p>b</p>{/snippet}{@render b()}{@render a()}`)
      expect([...app.host.querySelectorAll('p')].map(e => e.textContent)).toEqual(['b', 'a'])
    })
    it('{@render} inside an element draws at its place there', async () => {
      const app = await run(`{#snippet tip()}<p>hi</p>{/snippet}<div><i>a</i>{@render tip()}<i>z</i></div>`)
      expect([...app.find('div').children].map(e => e.textContent)).toEqual(['a', 'hi', 'z'])
    })
  })

  describe('destructuring expansion', () => {
    const swap = (decl, body, next) =>
      run(`<script>let user = {name:'A'}; ${decl}; function go(){ user = ${next} }</script>${body}<button onclick={go}>x</button>`)

    it('a const destructure of a let follows a write to the let', async () => {
      const app = await swap(`const {name} = user`, `<p>{name}</p>`, `{name:'B'}`)
      expect(app.find('p').textContent).toBe('A')
      app.click()
      expect(app.find('p').textContent).toBe('B')
    })
    it('an aliased destructure reads the source key under the alias', async () => {
      const app = await swap(`const {name: alias} = user`, `<p>{alias}</p>`, `{name:'B'}`)
      expect(app.find('p').textContent).toBe('A')
      app.click()
      expect(app.find('p').textContent).toBe('B')
    })
    // The default applies to undefined only, as in JavaScript: an empty
    // string or a null the source holds is the value, not a reason to fall back.
    it('a destructure default stands in for undefined only', async () => {
      const app = await run(`<script>let user = {name:'A'}; const {name = 'Anon'} = user; function miss(){ user = {} } function blank(){ user = {name:''} }</script><p>[{name}]</p><button id="miss" onclick={miss}>m</button><button id="blank" onclick={blank}>b</button>`)
      expect(app.find('p').textContent).toBe('[A]')
      app.click('#miss')
      expect(app.find('p').textContent).toBe('[Anon]')
      app.click('#blank')
      expect(app.find('p').textContent).toBe('[]')
    })
    it('an array destructure reads each position and follows a write', async () => {
      const app = await run(`<script>let arr = [1,2]; const [first, second] = arr; function go(){ arr = [3,4] }</script><p>{first}-{second}</p><button onclick={go}>x</button>`)
      expect(app.find('p').textContent).toBe('1-2')
      app.click()
      expect(app.find('p').textContent).toBe('3-4')
    })
    // A let is state seeded once, as `let n = user.name` is; only a const follows.
    it('a let destructure is its own state, seeded from the let and moved only by its own write', async () => {
      const app = await run(`<script>let user = {name:'A'}; let {name} = user; function go(){ user = {name:'B'} } function own(){ name = 'C' }</script><p>{name}</p><button id="go" onclick={go}>g</button><button id="own" onclick={own}>o</button>`)
      expect(app.find('p').textContent).toBe('A')
      app.click('#go')
      expect(app.find('p').textContent).toBe('A')
      app.click('#own')
      expect(app.find('p').textContent).toBe('C')
    })
    it('emits warning for computed destructuring key', async () => {
      const ctx = await compile(
        `<script>let user={name:'A'}; const key='name'; const {[key]:val}=user;</script><p>{val}</p>`,
        { debug: false, css: false }
      )
      expect(ctx.analysis.warnings.some(w => w.includes('Computed'))).toBe(true)
    })
    it('emits warning for rest element', async () => {
      const ctx = await compile(
        `<script>let user={name:'A',age:1}; const {name,...rest}=user;</script><p>{name}</p>`,
        { debug: false, css: false }
      )
      expect(ctx.analysis.warnings.some(w => w.includes('Rest'))).toBe(true)
    })
    it('no false-positive circular deps from object literal property keys', async () => {
      const ctx = await compile(
        `<script>let user = {name:'A'}; const {name} = user;</script><p>{name}</p>`,
        { debug: false, css: false }
      )
      expect(ctx.analysis.errors).toHaveLength(0)
    })
  })

  describe('external signals in the template', () => {
    const themed = async (src) => {
      const theme = extSignal('dark')
      const app = await run(`<script>import { theme } from 'sierra/theme'${src.script ?? ''}</script>${src.body}`,
        { imports: { 'sierra/theme': { theme } }, options: { externalSignals: { 'sierra/theme': ['theme'] } } })
      return { theme, app }
    }

    // A one-time nodeValue write would show the first theme forever.
    it('an external signal in an attribute and its text follows the signal', async () => {
      const { theme, app } = await themed({ body: `<button title="{theme === 'dark' ? 'light' : 'dark'}">{theme === 'dark' ? 'A' : 'B'}</button>` })
      const b = app.find('button')
      expect([b.title, b.textContent]).toEqual(['light', 'A'])
      theme.set('light')
      expect([b.title, b.textContent]).toEqual(['dark', 'B'])
    })
    it('an external signal in a text node follows the signal', async () => {
      const { theme, app } = await themed({ body: `<p>{theme}</p>` })
      expect(app.find('p').textContent).toBe('dark')
      theme.set('light')
      expect(app.find('p').textContent).toBe('light')
    })
    it('a const over an external signal is a derived that follows it', async () => {
      const { theme, app } = await themed({ script: `\nconst dark = theme === 'dark'`, body: `<p>{dark}</p>` })
      expect(app.find('p').textContent).toBe('true')
      theme.set('light')
      expect(app.find('p').textContent).toBe('false')
    })
    it('a $: block reading an external signal re-runs on it', async () => {
      const { theme, app } = await themed({ script: `\nlet n = 0\n$: { n = theme.length }`, body: `<p>{n}</p>` })
      expect(app.find('p').textContent).toBe('4')
      theme.set('sepia!')
      expect(app.find('p').textContent).toBe('6')
    })
  })

  it('warns when a specific path watch is redundant due to whole-object watch', async () => {
    const src = `
<script>
  import { themeNew } from './store.js'
  $: themeNew.style
  $: themeNew
</script>
<p>{themeNew.style}</p>`
    const { analysis } = await compile(src, { debug: false, css: false })
    expect(analysis.warnings.length).toBe(1)
    expect(analysis.warnings[0]).toContain("'$: themeNew.style' is redundant")
    expect(analysis.warnings[0]).toContain("'$: themeNew' already watches the entire object")
  })

  it('no warning when only a property path is declared', async () => {
    const src = `
<script>
  import { themeNew } from './store.js'
  $: themeNew.style
</script>
<p>{themeNew.style}</p>`
    const { analysis } = await compile(src, { debug: false, css: false })
    const relevant = analysis.warnings.filter(w => w.includes('redundant'))
    expect(relevant).toHaveLength(0)
  })

  it('warns for each redundant path when multiple are subsumed', async () => {
    const src = `
<script>
  import { user } from './store.js'
  $: user.name
  $: user.email
  $: user
</script>
<p>{user.name}</p>`
    const { analysis } = await compile(src, { debug: false, css: false })
    const relevant = analysis.warnings.filter(w => w.includes('redundant'))
    expect(relevant).toHaveLength(2)
    expect(relevant.some(w => w.includes('user.name'))).toBe(true)
    expect(relevant.some(w => w.includes('user.email'))).toBe(true)
  })

  it('no cross-contamination between different roots', async () => {
    const src = `
<script>
  import { user, cart } from './store.js'
  $: user
  $: cart.total
</script>
<p>{user.name} {cart.total}</p>`
    const { analysis } = await compile(src, { debug: false, css: false })
    const relevant = analysis.warnings.filter(w => w.includes('redundant'))
    expect(relevant).toHaveLength(0)
  })

})

// ── §6  end-to-end ───────────────────────────────────────────────────────────

describe('end-to-end — counter', () => {
  let runtime
  beforeEach(async () => { runtime = await import('../src/runtime.js') })

  it('renders initial state', async () => {
    const fn = await compileAndExec(`<script>let count = 0</script><p>{count}</p>`, runtime)
    const app = mount(fn, runtime)
    expect(app.text()).toContain('0')
    app.destroy()
  })
  it('updates DOM on click', async () => {
    const fn = await compileAndExec(
      `<script>let count = 0\nfunction inc(){count++}</script><p>{count}</p><button onclick={inc}>+</button>`,
      runtime
    )
    const app = mount(fn, runtime)
    app.find('button').__click?.()
    runtime.flushSync()
    expect(app.text()).toContain('1')
    app.destroy()
  })
  it('derived const updates with signal', async () => {
    const fn = await compileAndExec(
      `<script>let count = 0\nconst double = count * 2\nfunction inc(){count++}</script><p>{count} {double}</p><button onclick={inc}>+</button>`,
      runtime
    )
    const app = mount(fn, runtime)
    app.find('button').__click?.()
    runtime.flushSync()
    expect(app.text()).toContain('1 2')
    app.destroy()
  })
  it('var snapshot does not update', async () => {
    const fn = await compileAndExec(
      `<script>let count = 0\nvar snap = count\nfunction inc(){count++}</script><p>{count}</p><p id="s">{snap}</p><button onclick={inc}>+</button>`,
      runtime
    )
    const app = mount(fn, runtime)
    app.find('button').__click?.()
    runtime.flushSync()
    expect(app.find('p').textContent).toBe('1')
    expect(app.find('#s').textContent).toBe('0')
    app.destroy()
  })
})

describe('$.emit', () => {
  const emitting = async (src, props) => {
    const got = []
    const app = await run(src, { props: { ...props, onchange: d => got.push(d) } })
    return { got, app }
  }

  it('$.emit in a script function calls the onchange prop with the detail', async () => {
    const { got, app } = await emitting(`<script>export let value=0\nfunction go(){$.emit('change',value)}</script><button onclick={go}>emit</button>`, { value: 5 })
    expect(got).toEqual([])
    app.click()
    expect(got).toEqual([5])
  })

  // $.emit in a template handler was not seen, so no emitter was made and the
  // click threw on an undefined name.
  it('$.emit in a template onclick calls the onchange prop with the detail (regression)', async () => {
    const { got, app } = await emitting(`<script>export let v=0</script><button onclick={() => $.emit('change', v+1)}>+</button>`, { v: 2 })
    app.click()
    expect(got).toEqual([3])
  })

  it('a component that never emits makes no emitter', async () => {
    const { runtime, calls } = counting(['makeEmitter'])
    const app = mountLive(await load(`<script>let x=0</script><p>{x}</p>`, { runtime }))
    expect(app.find('p').textContent).toBe('0')
    expect(calls.makeEmitter).toBe(0)
  })

  it('$.emit calls the matching onX prop a parent passes', async () => {
    const Child = await load(`<script>export let v=0</script><button onclick={() => $.emit('change', v)}>x</button>`)
    const app = await run(`<script>import Child from './Child.mesa'\nlet got = 'none'</script><Child v={7} onchange={(d) => got = d} /><p>{got}</p>`,
      { imports: { './Child.mesa': { default: Child } } })
    expect(app.find('p').textContent).toBe('none')
    app.click()
    expect(app.find('p').textContent).toBe('7')
  })
})

describe('end-to-end — export let props', () => {
  let runtime
  beforeEach(async () => { runtime = await import('../src/runtime.js') })

  it('renders with prop value', async () => {
    const fn = await compileAndExec(`<script>export let value = 0</script><p>{value}</p>`, runtime)
    const app = mount(fn, runtime, { value: 42 })
    expect(app.text()).toContain('42')
    app.destroy()
  })
  it('falls back to default when no prop', async () => {
    const fn = await compileAndExec(`<script>export let label = "hello"</script><p>{label}</p>`, runtime)
    const app = mount(fn, runtime)
    expect(app.text()).toContain('hello')
    app.destroy()
  })
})

describe('end-to-end — {#if}', () => {
  let runtime
  beforeEach(async () => { runtime = await import('../src/runtime.js') })

  it('shows/hides on condition change', async () => {
    const fn = await compileAndExec(
      `<script>let show = true\nfunction toggle() { show = !show }</script>\n{#if show}<p id="yes">visible</p>{/if}\n<button onclick={toggle}>toggle</button>`,
      runtime
    )
    const app = mount(fn, runtime)
    expect(app.find('#yes')).toBeTruthy()
    app.find('button').__click?.()
    runtime.flushSync()
    expect(app.find('#yes')).toBeNull()
    app.find('button').__click?.()
    runtime.flushSync()
    expect(app.find('#yes')).toBeTruthy()
    app.destroy()
  })
  it('else branch renders correctly', async () => {
    const fn = await compileAndExec(
      `<script>let show = false</script>{#if show}<p>yes</p>{:else}<p>no</p>{/if}`,
      runtime
    )
    const app = mount(fn, runtime)
    expect(app.text()).toContain('no')
    app.destroy()
  })
})

describe('end-to-end — {#each}', () => {
  let runtime
  beforeEach(async () => { runtime = await import('../src/runtime.js') })

  it('renders a list', async () => {
    const fn = await compileAndExec(
      `<script>let items = ['a','b','c']</script>{#each items as item}<li>{item}</li>{/each}`,
      runtime
    )
    const app = mount(fn, runtime)
    expect(app.findAll('li').length).toBe(3)
    expect(app.findAll('li')[0].textContent).toBe('a')
    app.destroy()
  })
  it('updates list when signal changes', async () => {
    const fn = await compileAndExec(
      `<script>let items = ['a','b']\nfunction add() { items = [...items, 'c'] }</script>{#each items as item}<li>{item}</li>{/each}<button onclick={add}>add</button>`,
      runtime
    )
    const app = mount(fn, runtime)
    app.find('button').__click?.()
    runtime.flushSync()
    expect(app.findAll('li').length).toBe(3)
    app.destroy()
  })
})

describe('end-to-end — watch+handler', () => {
  let runtime
  beforeEach(async () => { runtime = await import('../src/runtime.js') })

  it('handler fires when dep changes', async () => {
    const fn = await compileAndExec(
      `<script>let count = 0\nlet log = ''\n$: count, () => { log = 'fired:' + count }\nfunction inc() { count++ }</script><p>{log}</p><button onclick={inc}>+</button>`,
      runtime
    )
    const app = mount(fn, runtime)
    app.find('button').__click?.()
    runtime.flushSync()
    expect(app.find('p').textContent).toBe('fired:1')
    app.destroy()
  })
})

describe('end-to-end — {#if} + {#each} interaction', () => {
  let runtime
  beforeEach(async () => { runtime = await import('../src/runtime.js') })

  it('does not crash when branch switches while each is active', async () => {
    const fn = await compileAndExec(
      `<script>let searching = false\nlet results = []\nfunction search() { searching = true; results = [] }\nfunction finish() { searching = false; results = ['x','y'] }</script>{#if searching}<p id="s">Searching…</p>{:else if results.length}{#each results as r}<li>{r}</li>{/each}{/if}<button id="search" onclick={search}>search</button><button id="finish" onclick={finish}>finish</button>`,
      runtime
    )
    const app = mount(fn, runtime)
    app.find('#finish').__click?.()
    runtime.flushSync()
    expect(app.findAll('li').length).toBe(2)
    expect(() => {
      app.find('#search').__click?.()
      runtime.flushSync()
    }).not.toThrow()
    expect(app.find('#s')).toBeTruthy()
    expect(() => {
      app.find('#finish').__click?.()
      runtime.flushSync()
    }).not.toThrow()
    expect(app.findAll('li').length).toBe(2)
    app.destroy()
  })
})

// ── §7  isStatic detection ───────────────────────────────────────────────────

describe('isStatic detection', () => {
  const costs = async (src, names, opts = {}) => {
    const { runtime, calls } = counting(names)
    const app = mountLive(await load(src, { ...opts, runtime }), opts.props)
    return { app, calls }
  }
  const Child = () => load(`<script>export let label = ''\nexport let qty = 0</script><span>{label}{qty}</span>`)

  it('fully static template — no effects', async () => {
    const { app, calls } = await costs(`<p>Hello world</p>`, ['render', 'createEffect'])
    expect(app.text()).toBe('Hello world')
    expect(calls).toEqual({ render: 0, createEffect: 0 })
  })
  it('a reactive template follows a write', async () => {
    const app = await run(`<script>let x=0</script><p>{x}</p><button onclick={() => x++}>+</button>`)
    app.click()
    expect(app.find('p').textContent).toBe('1')
  })
  it('a static const in the template renders and costs no render effect', async () => {
    const { app, calls } = await costs(`<script>const LABEL = 'hi'</script><p>{LABEL}</p>`, ['render'])
    expect(app.find('p').textContent).toBe('hi')
    expect(calls.render).toBe(0)
  })
  it('component with only static string prop — no effect and no prop push', async () => {
    const { app, calls } = await costs(`<script>import Child from './Child.mesa'</script><Child label="hello"/>`,
      ['createEffect', 'pushProps'], { imports: { './Child.mesa': { default: await Child() } } })
    expect(app.find('span').textContent).toBe('hello0')
    expect(calls).toEqual({ createEffect: 0, pushProps: 0 })
  })
  it('component with reactive prop — a write is pushed to the child', async () => {
    const { app, calls } = await costs(`<script>import Child from './Child.mesa'\nlet n = 0</script><Child qty={n}/><button onclick={() => n++}>+</button>`,
      ['pushProps'], { imports: { './Child.mesa': { default: await Child() } } })
    app.click()
    expect(app.find('span').textContent).toBe('1')
    expect(calls.pushProps).toBeGreaterThan(0)
  })
  it('mixed static and reactive — only the reactive text gets a render effect', async () => {
    const { app, calls } = await costs(`<script>let x=0</script><p>static</p><p>{x}</p><button onclick={() => x++}>+</button>`, ['render'])
    const [still, live] = app.host.querySelectorAll('p')
    const text = still.firstChild
    app.click()
    expect([still.textContent, live.textContent]).toEqual(['static', '1'])
    expect(still.firstChild).toBe(text)
    expect(calls.render).toBe(1)
  })
  it('watch+handler with only static deps — the handler runs on a write, not at mount', async () => {
    const { seen, imports } = logger()
    const app = await run(`<script>import { log } from './log.js'\nlet count = 0; $: count, () => log(count)</script><p>{count}</p><button onclick={() => count++}>+</button>`, { imports })
    expect(seen).toEqual([])
    app.click()
    expect(seen).toEqual([1])
  })
  it('var sampler — the template shows the value at init, never a later write, and costs no render', async () => {
    const { app, calls } = await costs(`<script>let x=0; var snap=x</script><p>{snap}</p><button onclick={() => x++}>+</button>`, ['render'])
    app.click()
    expect(app.find('p').textContent).toBe('0')
    expect(calls.render).toBe(0)
  })
  it('export const — a prop the parent sets and moves, with its initializer as the default', async () => {
    const Max = await load(`<script>export const MAX = 100</script><p>{MAX}</p>`)
    expect(mountLive(Max).find('p').textContent).toBe('100')
    const app = await run(`<script>import Max from './Max.mesa'\nlet n = 5</script><Max MAX={n} /><button onclick={() => n++}>+</button>`,
      { imports: { './Max.mesa': { default: Max } } })
    expect(app.find('p').textContent).toBe('5')
    app.click()
    expect(app.find('p').textContent).toBe('6')
  })
  it('no effects for fully static component', async () => {
    const { app, calls } = await costs(`<h1>Mesa</h1><p>reactive UI language</p>`, ['render', 'createEffect'])
    expect(app.find('h1').textContent).toBe('Mesa')
    expect(calls).toEqual({ render: 0, createEffect: 0 })
  })
  it('a watch proxy over an import is its only effect, and the component tracks no state of its own', async () => {
    const user = { name: 'Al' }
    const { app, calls } = await costs(`<script>import {user} from './s.js'; $: user.name\nfunction rename(){ user.name = 'Bo' }</script><p>{user.name}</p><button onclick={rename}>r</button>`,
      ['createEffect', 'track'], { imports: { './s.js': { user } } })
    app.click()
    expect(app.find('p').textContent).toBe('Bo')
    expect(calls.createEffect).toBeGreaterThan(0)
    expect(calls.track).toBe(0)
  })
})

// ── §6b  extended end-to-end ─────────────────────────────────────────────────

describe('end-to-end — {#if} extended', () => {
  let runtime
  beforeEach(async () => { runtime = await import('../src/runtime.js') })

  const src = `
<script>
  let show = true
  let count = 0
  function toggle() { show = !show }
  function inc()    { count++ }
</script>
<button id="tog" onclick={toggle}>toggle</button>
<button id="inc" onclick={inc}>+</button>
{#if show}
  <p id="yes">count: {count}</p>
{:else}
  <p id="no">hidden</p>
{/if}`

  it('shows true branch initially', async () => {
    const fn = await compileAndExec(src, runtime)
    const app = mount(fn, runtime)
    expect(app.find('#yes')).not.toBeNull()
    expect(app.find('#no')).toBeNull()
    app.destroy()
  })
  it('switches to else branch', async () => {
    const fn = await compileAndExec(src, runtime)
    const app = mount(fn, runtime)
    app.find('#tog').__click?.()
    runtime.flushSync()
    expect(app.find('#yes')).toBeNull()
    expect(app.find('#no')).not.toBeNull()
    app.destroy()
  })
  it('switches back to true branch', async () => {
    const fn = await compileAndExec(src, runtime)
    const app = mount(fn, runtime)
    app.find('#tog').__click?.()
    runtime.flushSync()
    app.find('#tog').__click?.()
    runtime.flushSync()
    expect(app.find('#yes')).not.toBeNull()
    app.destroy()
  })
  it('reactive value inside #if branch updates', async () => {
    const fn = await compileAndExec(src, runtime)
    const app = mount(fn, runtime)
    app.find('#inc').__click?.()
    app.find('#inc').__click?.()
    runtime.flushSync()
    expect(app.find('#yes').textContent).toBe('count: 2')
    app.destroy()
  })
  it('no leaked nodes after repeated toggles', async () => {
    const fn = await compileAndExec(src, runtime)
    const app = mount(fn, runtime)
    for (let i = 0; i < 6; i++) { app.find('#tog').__click?.(); runtime.flushSync() }
    expect(app.findAll('p').length).toBe(1)
    app.destroy()
  })
})

describe('end-to-end — {#each} inside {#if}', () => {
  let runtime
  beforeEach(async () => { runtime = await import('../src/runtime.js') })

  it('renders items inside #if initially', async () => {
    const fn = await compileAndExec(`
<script>
  let show = true
  let items = ['a', 'b', 'c']
  const filtered = items.filter(i => i.includes(''))
</script>
{#if show}
  {#each filtered as item (item)}<li>{item}</li>{/each}
{/if}`, runtime)
    const app = mount(fn, runtime)
    expect(app.findAll('li').length).toBe(3)
    app.destroy()
  })

  it('filters items via signal change inside #if', async () => {
    const fn = await compileAndExec(`
<script>
  let show = true
  let items = ['a', 'b', 'c']
  let filter = ''
  const filtered = items.filter(i => i.includes(filter))
</script>
{#if show}
  {#each filtered as item (item)}<li>{item}</li>{/each}
{/if}
<input id="f" bind:value={filter} />`, runtime)
    const app = mount(fn, runtime)
    const input = app.find('#f')
    input.value = 'a'
    input.dispatchEvent(new Event('input'))
    runtime.flushSync()
    runtime.flushSync()
    expect(app.findAll('li').length).toBe(1)
    expect(app.findAll('li')[0].textContent).toBe('a')
    app.destroy()
  })
})

describe('end-to-end — {#each} extended', () => {
  let runtime
  beforeEach(async () => { runtime = await import('../src/runtime.js') })

  it('adds item', async () => {
    const fn = await compileAndExec(`
<script>
  let items = ['a', 'b', 'c']
  function addItem() { items = [...items, String.fromCharCode(97 + items.length)] }
  function clearItems() { items = [] }
</script>
<button id="add" onclick={addItem}>add</button>
<button id="clr" onclick={clearItems}>clear</button>
<ul>{#each items as item (item)}<li>{item}</li>{/each}</ul>`, runtime)
    const app = mount(fn, runtime)
    expect(app.findAll('li').length).toBe(3)
    app.find('#add').__click?.()
    runtime.flushSync()
    expect(app.findAll('li').length).toBe(4)
    app.destroy()
  })
  it('clears all items', async () => {
    const fn = await compileAndExec(`
<script>
  let items = ['a', 'b', 'c']
  function clearItems() { items = [] }
</script>
<button id="clr" onclick={clearItems}>clear</button>
<ul>{#each items as item (item)}<li>{item}</li>{/each}</ul>`, runtime)
    const app = mount(fn, runtime)
    app.find('#clr').__click?.()
    runtime.flushSync()
    expect(app.findAll('li').length).toBe(0)
    app.destroy()
  })
  it('restores after clear', async () => {
    const fn = await compileAndExec(`
<script>
  let items = ['a', 'b', 'c']
  function addItem() { items = [...items, 'd'] }
  function clearItems() { items = [] }
</script>
<button id="add" onclick={addItem}>add</button>
<button id="clr" onclick={clearItems}>clear</button>
<ul>{#each items as item (item)}<li>{item}</li>{/each}</ul>`, runtime)
    const app = mount(fn, runtime)
    app.find('#clr').__click?.()
    runtime.flushSync()
    app.find('#add').__click?.()
    runtime.flushSync()
    expect(app.findAll('li').length).toBe(1)
    app.destroy()
  })

  it('reactively updates item attributes on rebind (same key, mutated object)', async () => {
    const fn = await compileAndExec(`
<script>
  let items = [{ id: 1, w: 50 }, { id: 2, w: 80 }]
  function grow() { items = items.map(i => ({ ...i, w: i.w + 20 })) }
</script>
<button id="grow" onclick={grow}>Grow</button>
{#each items as item (item.id)}
  <div class="bar" style="width:{item.w}px">{item.w}</div>
{/each}`, runtime)
    const app = mount(fn, runtime)
    const bars = () => app.findAll('.bar')
    expect(bars()[0].style.width).toBe('50px')
    expect(bars()[0].textContent).toBe('50')
    app.find('#grow').__click?.()
    runtime.flushSync()
    expect(bars()[0].style.width).toBe('70px')
    expect(bars()[0].textContent).toBe('70')
    expect(bars()[1].style.width).toBe('100px')
    app.destroy()
  })
})

describe('end-to-end — watch+handler extended', () => {
  let runtime
  beforeEach(async () => { runtime = await import('../src/runtime.js') })

  it('handler receives current dep value on each change', async () => {
    const fn = await compileAndExec(`
<script>
  let count = 0
  let last = -1
  $: count, () => { last = count }
  function inc() { count++ }
</script>
<p id="count">{count}</p>
<p id="last">{last}</p>
<button id="inc" onclick={inc}>+</button>`, runtime)
    const app = mount(fn, runtime)
    app.find('#inc').__click?.()
    runtime.flushSync()
    expect(app.find('#last').textContent).toBe('1')
    app.find('#inc').__click?.()
    runtime.flushSync()
    expect(app.find('#last').textContent).toBe('2')
    app.destroy()
  })
})

describe('end-to-end — $: writable derived', () => {
  let runtime
  beforeEach(async () => { runtime = await import('../src/runtime.js') })

  it('re-derives when source dep changes', async () => {
    const fn = await compileAndExec(`
<script>
  let items = ['a', 'b', 'c']
  $: selected = items[0]
  function shift() { items = ['x', 'y', 'z'] }
</script>
<p id="out">{selected}</p>
<button id="btn" onclick={shift}>shift</button>`, runtime)
    const app = mount(fn, runtime)
    expect(app.find('#out').textContent).toBe('a')
    app.find('#btn').__click?.()
    runtime.flushSync()
    expect(app.find('#out').textContent).toBe('x')
    app.destroy()
  })

  it('manual override holds until next dep change', async () => {
    const fn = await compileAndExec(`
<script>
  let items = ['a', 'b']
  $: selected = items[0]
  function override() { selected = 'OVERRIDE' }
  function shift() { items = ['x', 'y'] }
</script>
<p id="out">{selected}</p>
<button id="ov" onclick={override}>override</button>
<button id="sh" onclick={shift}>shift</button>`, runtime)
    const app = mount(fn, runtime)
    app.find('#ov').__click?.()
    runtime.flushSync()
    expect(app.find('#out').textContent).toBe('OVERRIDE')
    app.find('#sh').__click?.()
    runtime.flushSync()
    expect(app.find('#out').textContent).toBe('x')
    app.destroy()
  })

  it('plain let with dep is snapshot — does not re-derive', async () => {
    const fn = await compileAndExec(`
<script>
  let items = ['a', 'b']
  let snap = items[0]
  function shift() { items = ['x', 'y'] }
</script>
<p id="out">{snap}</p>
<button id="btn" onclick={shift}>shift</button>`, runtime)
    const app = mount(fn, runtime)
    expect(app.find('#out').textContent).toBe('a')
    app.find('#btn').__click?.()
    runtime.flushSync()
    expect(app.find('#out').textContent).toBe('a')
    app.destroy()
  })

  it('a $: assignment follows its source and takes a write of its own until the source moves', async () => {
    const app = await run(`<script>let count = 0; $: doubled = count * 2</script><p>{doubled}</p><button id="inc" onclick={() => count++}>+</button><button id="own" onclick={() => doubled = 7}>o</button>`)
    app.click('#inc')
    expect(app.find('p').textContent).toBe('2')
    app.click('#own')
    expect(app.find('p').textContent).toBe('7')
    app.click('#inc')
    expect(app.find('p').textContent).toBe('4')
  })

  it('duplicate declaration is a compiler error', async () => {
    const ctx = await compile(
      `<script>let myVar = 0; $: myVar = 1</script><p>{myVar}</p>`,
      { debug: false, css: false }
    )
    expect(ctx.analysis.errors.some(e => e.includes('already declared'))).toBe(true)
  })
})

describe('end-to-end — $: path watch on local let', () => {
  let runtime
  beforeEach(async () => { runtime = await import('../src/runtime.js') })

  it('mutation of watched path re-renders', async () => {
    const fn = await compileAndExec(`
<script>
  let user = { name: 'Alice' }
  $: user.name
  function rename() { user.name = 'Bob' }
</script>
<p id="out">{user.name}</p>
<button id="btn" onclick={rename}>rename</button>`, runtime)
    const app = mount(fn, runtime)
    expect(app.find('#out').textContent).toBe('Alice')
    app.find('#btn').__click?.()
    runtime.flushSync()
    expect(app.find('#out').textContent).toBe('Bob')
    app.destroy()
  })

  it('replacing whole object re-renders', async () => {
    const fn = await compileAndExec(`
<script>
  let user = { name: 'Alice' }
  $: user.name
  function replace() { user = { name: 'Carol' } }
</script>
<p id="out">{user.name}</p>
<button id="btn" onclick={replace}>replace</button>`, runtime)
    const app = mount(fn, runtime)
    expect(app.find('#out').textContent).toBe('Alice')
    app.find('#btn').__click?.()
    runtime.flushSync()
    expect(app.find('#out').textContent).toBe('Carol')
    app.destroy()
  })

  it('array push re-renders when array is watched', async () => {
    const fn = await compileAndExec(`
<script>
  let data = { items: ['a', 'b'] }
  $: data.items
  function add() { data.items.push('c') }
</script>
<p id="count">{data.items.length}</p>
<button id="btn" onclick={add}>add</button>`, runtime)
    const app = mount(fn, runtime)
    expect(app.find('#count').textContent).toBe('2')
    app.find('#btn').__click?.()
    runtime.flushSync()
    expect(app.find('#count').textContent).toBe('3')
    app.destroy()
  })
})

describe('end-to-end — destructuring', () => {
  let runtime
  beforeEach(async () => { runtime = await import('../src/runtime.js') })

  it('const {name} from let updates when source changes', async () => {
    const fn = await compileAndExec(`
<script>
  let user = { name: 'Alice' }
  const {name} = user
  function rename() { user = { name: 'Bob' } }
</script>
<p id="out">{name}</p>
<button id="btn" onclick={rename}>rename</button>`, runtime)
    const app = mount(fn, runtime)
    expect(app.find('#out').textContent).toBe('Alice')
    app.find('#btn').__click?.()
    runtime.flushSync()
    expect(app.find('#out').textContent).toBe('Bob')
    app.destroy()
  })

  it('const [first] from let arr updates when array changes', async () => {
    const fn = await compileAndExec(`
<script>
  let arr = [1, 2, 3]
  const [first] = arr
  function shift() { arr = [10, 2, 3] }
</script>
<p id="out">{first}</p>
<button id="btn" onclick={shift}>shift</button>`, runtime)
    const app = mount(fn, runtime)
    expect(app.find('#out').textContent).toBe('1')
    app.find('#btn').__click?.()
    runtime.flushSync()
    expect(app.find('#out').textContent).toBe('10')
    app.destroy()
  })

  it('const {name = "Anon"} uses default when property undefined', async () => {
    const fn = await compileAndExec(`
<script>
  let user = {}
  const {name = 'Anon'} = user
</script>
<p id="out">{name}</p>`, runtime)
    const app = mount(fn, runtime)
    expect(app.find('#out').textContent).toBe('Anon')
    app.destroy()
  })
})

// ── §E2E  {#key} ──────────────────────────────────────────────────────────────

describe('end-to-end — {#key}', () => {
  let runtime
  beforeEach(async () => { runtime = await import('../src/runtime.js') })

  it('renders inner content initially', async () => {
    const fn = await compileAndExec(`
<script>let id = 1</script>
{#key id}<p id="out">{id}</p>{/key}`, runtime)
    const app = mount(fn, runtime)
    expect(app.find('#out').textContent).toBe('1')
    app.destroy()
  })

  it('recreates content when key changes', async () => {
    const fn = await compileAndExec(`
<script>
  let id = 1
  function next() { id++ }
</script>
{#key id}<p id="out">{id}</p>{/key}
<button onclick={next}>next</button>`, runtime)
    const app = mount(fn, runtime)
    expect(app.find('#out').textContent).toBe('1')
    app.find('button').__click?.()
    runtime.flushSync()
    expect(app.find('#out').textContent).toBe('2')
    app.destroy()
  })

  it('resets inner-derived state when key changes', async () => {
    // Each time key changes, the entire block is torn down and rebuilt.
    // A let declared inside the block gets reset to its initial value.
    const fn = await compileAndExec(`
<script>
  let key = 0
  let inner = key  // derived from key — resets when key changes
  function inc()   { inner++ }
  function reset() { key++ }
</script>
{#key key}
  <button id="inc" onclick={inc}>+</button>
  <p id="val">{inner}</p>
{/key}
<button id="reset" onclick={reset}>reset</button>`, runtime)
    const app = mount(fn, runtime)
    app.find('#inc').__click?.()
    runtime.flushSync()
    expect(app.find('#val').textContent).toBe('1')
    // key change tears down and rebuilds the block
    app.find('#reset').__click?.()
    runtime.flushSync()
    // inner re-derives from new key value (1)
    expect(app.find('#val').textContent).toBe('1')
    app.destroy()
  })

  it('does not recreate when key value is unchanged', async () => {
    let _mountCount = 0
    const fn = await compileAndExec(`
<script>
  let id = 1
  let other = 0
  function bumpOther() { other++ }
</script>
{#key id}<p id="out">{id}</p>{/key}
<p id="other">{other}</p>
<button onclick={bumpOther}>+</button>`, runtime)
    const app = mount(fn, runtime)
    const firstP = app.find('#out')
    app.find('button').__click?.()
    runtime.flushSync()
    // 'other' changed but not 'id' — same DOM node for #out
    expect(app.find('#out')).toBe(firstP)
    app.destroy()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// §  scopeCSS — CSS tokenizer and scoper
// ─────────────────────────────────────────────────────────────────────────────

describe('scopeCSS', () => {
  const id = 'mesa-test'
  const scope = (css) => scopeCSS(css, id)

  // Basic scoping
  it('scopes a simple element selector', () => {
    expect(scope('p { color: red; }')).toContain('p.mesa-test')
  })
  it('scopes a class selector', () => {
    expect(scope('.card { color: red; }')).toContain('.card.mesa-test')
  })
  it('scopes multiple selectors in a rule', () => {
    const out = scope('h1, h2, p { color: red; }')
    expect(out).toContain('h1.mesa-test')
    expect(out).toContain('h2.mesa-test')
    expect(out).toContain('p.mesa-test')
  })

  // :global
  it(':global(sel) strips wrapper and emits unscoped', () => {
    const out = scope(':global(body) { margin: 0; }')
    expect(out).toContain('body')
    expect(out).not.toContain('body.mesa-test')
  })
  it(':global { } block emits contents unscoped', () => {
    const out = scope(':global { body { margin: 0; } }')
    expect(out).toContain('body')
    expect(out).not.toContain('.mesa-test')
  })

  // Pseudo-functions with commas — must not split
  it(':is() — commas inside parens not treated as selector list', () => {
    const out = scope(':is(h1, h2, h3) { color: red; }')
    expect(out).toContain(':is(h1, h2, h3)')
    // should only be scoped once, not each element inside :is()
    expect(out).not.toContain('h1.mesa-test')
    expect(out).not.toContain('h2.mesa-test')
  })
  it(':where() — commas inside parens not treated as selector list', () => {
    const out = scope(':where(h1, h2) { color: red; }')
    expect(out).toContain(':where(h1, h2)')
    expect(out).not.toContain('h1.mesa-test')
  })
  it(':has() — passes through correctly', () => {
    const out = scope('p:has(> span) { color: red; }')
    expect(out).toContain('p:has(> span).mesa-test')
  })

  // @-rules
  it('@media — scopes rules inside, not the @media itself', () => {
    const out = scope('@media (max-width: 600px) { p { color: red; } }')
    expect(out).toContain('@media (max-width: 600px)')
    expect(out).toContain('p.mesa-test')
    expect(out).not.toContain('@media.mesa-test')
  })
  it('@layer — scopes rules inside', () => {
    const out = scope('@layer base { p { color: red; } }')
    expect(out).toContain('@layer base')
    expect(out).toContain('p.mesa-test')
  })
  it('@container — scopes rules inside', () => {
    const out = scope('@container (min-width: 400px) { p { color: red; } }')
    expect(out).toContain('@container (min-width: 400px)')
    expect(out).toContain('p.mesa-test')
  })
  it('@supports — scopes rules inside', () => {
    const out = scope('@supports (display: grid) { p { display: grid; } }')
    expect(out).toContain('@supports (display: grid)')
    expect(out).toContain('p.mesa-test')
  })
  it('@keyframes — entire block passed through unscoped', () => {
    const out = scope('@keyframes fade { from { opacity: 0; } to { opacity: 1; } }')
    expect(out).toContain('@keyframes fade')
    expect(out).toContain('from')
    expect(out).toContain('to')
    expect(out).not.toContain('.mesa-test')
  })
  it('@import — passes through as-is', () => {
    const out = scope("@import url('fonts.css'); p { color: red; }")
    expect(out).toContain("@import url('fonts.css')")
    expect(out).toContain('p.mesa-test')
  })

  // CSS Nesting. The output stays nested, so each case asserts the WHOLE
  // string: a nested selector with no `&` is a descendant of its parent, and
  // `toContain('p.mesa-test:hover')` passed while the rule matched
  // `p p:hover` (`FJS-4289`).
  it('nested rule with & — keeps &, which the browser resolves to the scoped parent', () => {
    expect(scope('p { color: red; &:hover { color: blue; } }'))
      .toBe('p.mesa-test { color: red;&:hover { color: blue;}}')
  })
  it('nested rule without & — scoped independently', () => {
    expect(scope('div { p { color: red; } }'))
      .toBe('div.mesa-test {p.mesa-test { color: red;}}')
  })
  it('deep nesting — scopes each level', () => {
    expect(scope('div { p { color: red; span { color: blue; } } }'))
      .toBe('div.mesa-test {p.mesa-test { color: red;span.mesa-test { color: blue;}}}')
  })
  it('@layer with nested & — keeps &', () => {
    expect(scope('@layer base { p { color: red; &:hover { color: blue; } } }'))
      .toBe('@layer base {p.mesa-test { color: red;&:hover { color: blue;}}}')
  })
  it('multiple & selectors in one block', () => {
    // `& + p` — the SUBJECT is the trailing p, and it needs its own scope or it
    // matches any adjacent p on the page.
    expect(scope('p { &.active { color: blue; } & + p { color: green; } }'))
      .toBe('p.mesa-test {&.active { color: blue;}& + p.mesa-test { color: green;}}')
  })
  it('a type selector before & — left as written', () => {
    expect(scope('.row { a&:hover { color: red; } }'))
      .toBe('.row.mesa-test {a&:hover { color: red;}}')
  })
  it(':global inside a nested rule — unscoped, still a descendant of the parent', () => {
    expect(scope('#t { :global(.d) { color: red; } }'))
      .toBe('#t.mesa-test {.d { color: red;}}')
  })

  // Comments
  it('comment before selector — comment preserved, selector scoped', () => {
    const out = scope('/* heading */ p { color: red; }')
    expect(out).toContain('/* heading */')
    expect(out).toContain('p.mesa-test')
    expect(out).not.toContain('/* heading */.mesa-test')
  })
  it('comment inside block — passed through', () => {
    const out = scope('p { /* color */ color: red; }')
    expect(out).toContain('/* color */')
  })

  // @apply passthrough
  it('@apply inside rule — passed through as declaration', () => {
    const out = scope('p { @apply text-red-500; }')
    expect(out).toContain('p.mesa-test')
    expect(out).toContain('@apply text-red-500')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// §  mesa:boundary
// ─────────────────────────────────────────────────────────────────────────────

describe('mesa:boundary', () => {
  let runtime

  beforeEach(async () => {
    runtime = await import('../src/runtime.js')
    runtime.setRenderEnvironment(true)
  })

  // A deferred per imported loader, so a test settles each await by hand.
  const loaders = (...names) => {
    const d = Object.fromEntries(names.map(n => [n, deferred()]))
    return { d, imports: { './a.js': Object.fromEntries(names.map(n => [n, () => d[n].promise])) } }
  }

  it('an awaited const behind a boundary shows pending, then the content that reads it', async () => {
    const { d, imports } = loaders('search')
    const app = await run(`
<script>
import { search } from './a.js'
let q = ''
const results = await search(q)
</script>
<mesa:boundary>
  {#snippet pending()}<p>Loading</p>{/snippet}
  {#snippet failed(err)}<p>{err.message}</p>{/snippet}
  <ul>{#each results as r}<li>{r}</li>{/each}</ul>
</mesa:boundary>`, { imports })
    expect(app.find('p').textContent).toBe('Loading')
    expect(app.find('ul')).toBeNull()
    d.search.resolve(['a', 'b'])
    await settle()
    expect(app.find('p')).toBeNull()
    expect([...app.host.querySelectorAll('li')].map(e => e.textContent)).toEqual(['a', 'b'])
  })

  // The error is handed over as a getter, like every other snippet argument
  // (`FJS-D375`), so the failed branch reads the rejection itself.
  it('a co-located failed snippet shows the rejection, after the co-located pending', async () => {
    const { d, imports } = loaders('fetchData')
    const app = await run(`
<script>
import { fetchData } from './a.js'
const data = await fetchData()
</script>
<mesa:boundary>
  {#snippet pending()}<p>Loading</p>{/snippet}
  {#snippet failed(err)}<p>{err.message}</p>{/snippet}
  <p>{data}</p>
</mesa:boundary>`, { imports })
    expect(app.find('p').textContent).toBe('Loading')
    d.fetchData.reject(new Error('down'))
    await settle()
    expect(app.text().trim()).toBe('down')
  })

  it('a boundary with no snippets of its own uses the component\'s pending and failed', async () => {
    const { d, imports } = loaders('fetchData')
    const app = await run(`
<script>
import { fetchData } from './a.js'
const data = await fetchData()
</script>
<mesa:boundary>
  <p>{data}</p>
</mesa:boundary>
{#snippet pending()}<p>Loading</p>{/snippet}
{#snippet failed(err)}<p>{err.message}</p>{/snippet}`, { imports })
    expect(app.find('p').textContent).toBe('Loading')
    d.fetchData.reject(new Error('down'))
    await settle()
    expect(app.text().trim()).toBe('down')
  })

  it('shows pending while loading, content after resolve', async () => {
    const { d, imports } = loaders('fetchIt')
    const app = await run(`
<script>
import { fetchIt } from './a.js'
const data = await fetchIt()
</script>
<mesa:boundary>
  {#snippet pending()}<p id="pending">Loading</p>{/snippet}
  {#snippet failed(error, reset)}<p id="failed">{error}</p>{/snippet}
  <p id="content">{data}</p>
</mesa:boundary>`, { imports })
    expect(app.find('#pending')).not.toBeNull()
    expect(app.find('#content')).toBeNull()
    d.fetchIt.resolve('ready')
    await settle()
    expect(app.find('#pending')).toBeNull()
    expect(app.find('#content').textContent).toBe('ready')
    expect(app.find('#failed')).toBeNull()
  })

  it('warns when a boundary neither waits nor catches', async () => {
    const ctx = await compile(`
<script>let x = 1</script>
<mesa:boundary><p>{x}</p></mesa:boundary>`, { css: false })
    expect(ctx.analysis.warnings.join(' ')).toContain('neither waits nor catches')
  })

  // A boundary with a `failed` and nothing to wait on is an error boundary,
  // which is a whole use and not a mistake (`FJS-D372`).
  it('does not warn for a boundary that only catches', async () => {
    const ctx = await compile(`
<script>let x = 1</script>
<mesa:boundary>
  <p>{x}</p>
  {#snippet failed(error, reset)}<button onclick={reset}>retry</button>{/snippet}
</mesa:boundary>`, { css: false })
    expect(ctx.analysis.warnings.join(' ')).not.toContain('<mesa:boundary>')
  })

  // ── The watch set ───────────────────────────────────────────────────────
  // A boundary used to watch EVERY async value in the component, so one slow
  // or hanging await held content that never referenced it, and two boundaries
  // always showed and hid together. It watches what its body reads.

  const TWO_ASYNC = `
<script>
import { getCities, getReports } from './a.js'
import Table from './Table.mesa'
let state = 'CA'
const cities  = await getCities(state)
const reports = await getReports()
</script>`
  // The boundary's body is shown when the `<b>` it starts with is in the DOM.
  const twoAsync = async (body) => {
    const { d, imports } = loaders('getCities', 'getReports')
    imports['./Table.mesa'] = { default: await load(`<script>export let rows = []</script><i>{rows.length}</i>`) }
    const app = await run(`${TWO_ASYNC}\n${body}\n{#snippet failed(e)}<s>{e.message}</s>{/snippet}`, { imports })
    return { d, app, shown: () => [...app.host.querySelectorAll('b')].map(e => e.textContent) }
  }

  it('watches only the async values its body reads', async () => {
    const { d, app } = await twoAsync(`
<mesa:boundary>
  {#snippet pending()}<p>Loading cities</p>{/snippet}
  <select>{#each cities as c}<option>{c}</option>{/each}</select>
</mesa:boundary>`)
    expect(app.find('p').textContent).toBe('Loading cities')
    d.getCities.resolve(['LA'])
    await settle()
    expect(app.find('p')).toBeNull()
    expect(app.find('option').textContent).toBe('LA')
  })

  it('two boundaries in one component watch different values', async () => {
    const { d, shown } = await twoAsync(`
<mesa:boundary><b>cities</b><ul>{#each cities as c}<li>{c}</li>{/each}</ul></mesa:boundary>
<mesa:boundary><b>reports</b><ul>{#each reports as r}<li>{r.title}</li>{/each}</ul></mesa:boundary>`)
    expect(shown()).toEqual([])
    d.getReports.resolve([{ title: 'q1' }])
    await settle()
    expect(shown()).toEqual(['reports'])
    d.getCities.resolve(['LA'])
    await settle()
    expect(shown()).toEqual(['cities', 'reports'])
  })

  // A read through an attribute, a block header, an inline text interpolation
  // or a component prop is still a read. Under-watching shows content before
  // its data arrived, so these are the cases that must not be missed.
  it.each([
    ['attribute',      '<div data-n={reports.length}></div>'],
    ['block header',   '{#if reports.length}<p>some</p>{/if}'],
    ['inline text',    '<p>total {reports.length}</p>'],
    ['component prop', '<Table rows={reports} />'],
    ['@const',         '{@const first = reports[0]}<p>{first}</p>'],
  ])('sees a read through a %s', async (_label, body) => {
    const { d, shown } = await twoAsync(`<mesa:boundary><b>in</b>${body}</mesa:boundary>`)
    expect(shown()).toEqual([])
    d.getReports.resolve(['r'])
    await settle()
    expect(shown()).toEqual(['in'])
  })

  // A body that reads no async value waits on nothing, so a boundary written
  // to catch a throw is not also a loading gate (`FJS-D378`).
  it('waits on nothing when the body reads no async value', async () => {
    const { shown } = await twoAsync(`
<mesa:boundary><b>a region that only catches</b></mesa:boundary>`)
    expect(shown()).toEqual(['a region that only catches'])
  })

  it('waits on nothing when the one async value in the component goes unread', async () => {
    const { imports } = loaders('getReports')
    const app = await run(`
<script>
import { getReports } from './a.js'
const reports = await getReports()
</script>
<mesa:boundary><b>unrelated</b></mesa:boundary>
{#if !$async.reports.loading}<p>{reports.length}</p>{/if}<i>{$async.reports.error}</i>`, { imports })
    expect(app.find('b').textContent).toBe('unrelated')
  })

  it('keeps the union when the body renders a snippet defined elsewhere', async () => {
    const { d, shown } = await twoAsync(`
<mesa:boundary><b>in</b>{@render row()}</mesa:boundary>
{#snippet row()}<li>{cities[0]}</li>{/snippet}`)
    d.getCities.resolve(['LA'])
    await settle()
    expect(shown()).toEqual([])
    d.getReports.resolve([])
    await settle()
    expect(shown()).toEqual(['in'])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// §  mesa:mounted
// ─────────────────────────────────────────────────────────────────────────────

describe('mesa:mounted', () => {
  let runtime

  beforeEach(async () => {
    runtime = await import('../src/runtime.js')
    runtime.setRenderEnvironment(true)
  })

  // getUser answers a deferred the test settles; `asked` counts the calls.
  const mounted = async (tail, head = '<mesa:mounted />', extra = {}) => {
    const d = deferred()
    const asked = []
    const app = await run(`
<script>
import { getUser } from './a.js'
let user
const mounting = $.mounted(async () => { user = await getUser() })
</script>
${head}
<p>{user}</p><button onclick={() => user = 'edited'}>x</button>${tail}`,
      { imports: { './a.js': { getUser: () => { asked.push(1); return d.promise } } }, ...extra })
    return { d, asked, app }
  }

  it('$.mounted runs its function once the component is in the DOM', async () => {
    const { runtime, calls } = counting(['onMounted'])
    const { asked } = await mounted('', '<mesa:mounted />', { runtime })
    expect(calls.onMounted).toBe(1)
    expect(asked).toHaveLength(1)
  })

  // Tracked, the promise would be a derived that a write to `user` could
  // remake, asking the server again.
  it('mounting is the one promise: a later write asks nothing again', async () => {
    const { d, asked, app } = await mounted('')
    d.resolve('Al')
    await settle()
    app.click()
    await settle()
    expect(app.find('p').textContent).toBe('edited')
    expect(asked).toHaveLength(1)
  })

  it('an assignment inside the $.mounted function writes the let the template reads', async () => {
    const { d, app } = await mounted('')
    d.resolve('Al')
    await settle()
    expect(app.find('p').textContent).toBe('Al')
  })

  it('the template is held until the mount promise settles', async () => {
    const { d, app } = await mounted('')
    expect(app.find('p')).toBeNull()
    d.resolve('Al')
    await settle()
    expect(app.find('p').textContent).toBe('Al')
  })

  it('onerror receives the rejection', async () => {
    const { seen, imports } = logger()
    const d = deferred()
    await run(`
<script>
import { getUser } from './a.js'
import { log } from './log.js'
let user
const mounting = $.mounted(async () => { user = await getUser() })
</script>
<mesa:mounted onerror={(err) => log(err.message)} />
<p>{user}</p>`, { imports: { ...imports, './a.js': { getUser: () => d.promise } } })
    d.reject(new Error('down'))
    await settle()
    expect(seen).toEqual(['down'])
  })

  it('component-level pending and failed snippets gate the mount', async () => {
    const { d, app } = await mounted(`
{#snippet pending()}<i>Loading</i>{/snippet}
{#snippet failed(err)}<s>{err.message}</s>{/snippet}`)
    expect(app.find('i').textContent).toBe('Loading')
    d.reject(new Error('down'))
    await settle()
    expect(app.find('i')).toBeNull()
    expect(app.find('s').textContent).toBe('down')
    expect(app.find('p')).toBeNull()
  })

  it('wrapping form behaves same as self-closing', async () => {
    const { d, app } = await mounted('', `<mesa:mounted>
  {#snippet pending()}<i>Loading</i>{/snippet}
</mesa:mounted>`)
    expect(app.find('i').textContent).toBe('Loading')
    expect(app.find('p')).toBeNull()
    d.resolve('Al')
    await settle()
    expect(app.find('i')).toBeNull()
    expect(app.find('p').textContent).toBe('Al')
  })

  it('compiler error when $.mounted called more than once', async () => {
    const ctx = await compile(`
<script>
let a, b
const m1 = $.mounted(async () => { a = await getA() })
const m2 = $.mounted(async () => { b = await getB() })
</script>
<mesa:mounted />
<p>{a}</p>`, { css: false })
    expect(ctx.analysis.errors.join(' ')).toContain('once')
  })
})

// ── §7  end-to-end — multi-root {#if} ────────────────────────────────────────

describe('end-to-end — multi-root {#if}', () => {
  let runtime
  beforeEach(async () => { runtime = await import('../src/runtime.js') })

  it('controls before {#if} stay visible after branch switch', async () => {
    const fn = await compileAndExec(`
<script>
let show = true
function toggle() { show = !show }
</script>
<h2>Title</h2>
<div id="controls"><button onclick={toggle}>Toggle</button></div>
{#if show}
  <p id="shown">Shown</p>
{:else}
  <p id="hidden">Hidden</p>
{/if}`, runtime)
    const app = mount(fn, runtime)
    expect(app.find('#controls')).toBeTruthy()
    expect(app.find('#shown')).toBeTruthy()
    app.find('button').__click?.()
    runtime.flushSync()
    expect(app.find('#controls')).toBeTruthy()
    expect(app.find('#hidden')).toBeTruthy()
    app.find('button').__click?.()
    runtime.flushSync()
    expect(app.find('#controls')).toBeTruthy()
    expect(app.find('#shown')).toBeTruthy()
    app.destroy()
  })

  it('controls stay visible when {#if} wraps {#each} and items become empty', async () => {
    const fn = await compileAndExec(`
<script>
let items = ['a', 'b', 'c']
const hasItems = items.length > 0
function clear() { items = [] }
</script>
<h2>Title</h2>
<div id="controls"><button onclick={clear}>Clear</button></div>
{#if !hasItems}
  <p id="empty">No items</p>
{:else}
  {#each items as item (item)}
    <span class="item">{item}</span>
  {/each}
{/if}`, runtime)
    const app = mount(fn, runtime)
    expect(app.find('#controls')).toBeTruthy()
    expect(app.findAll('.item')).toHaveLength(3)
    expect(app.find('#empty')).toBeNull()
    app.find('button').__click?.()
    runtime.flushSync()
    expect(app.find('#controls')).toBeTruthy()
    expect(app.findAll('.item')).toHaveLength(0)
    expect(app.find('#empty')).toBeTruthy()
    app.destroy()
  })
})

// ── SVG {#each} with dynamic attributes ──────────────────────────────────────

describe('end-to-end — SVG {#each} dynamic attributes', () => {
  let runtime
  beforeEach(async () => { runtime = await import('../src/runtime.js') })

  it('renders SVG elements with dynamic attributes from {#each}', async () => {
    const fn = await compileAndExec(`
<script>
let bars = [
  { x: 10, h: 40 },
  { x: 50, h: 80 },
  { x: 90, h: 60 },
]
</script>
<svg viewBox="0 0 200 100">
  {#each bars as bar (bar.x)}
    <rect class="bar" x={bar.x} y={100 - bar.h} width="30" height={bar.h} fill="teal"/>
  {/each}
</svg>`, runtime)

    const app = mount(fn, runtime)
    const rects = app.findAll('.bar')
    expect(rects).toHaveLength(3)
    expect(rects[0].getAttribute('x')).toBe('10')
    expect(rects[0].getAttribute('height')).toBe('40')
    expect(rects[1].getAttribute('x')).toBe('50')
    expect(rects[1].getAttribute('height')).toBe('80')
    app.destroy()
  })

  it('updates SVG attributes reactively when items are mutated (rebind)', async () => {
    const fn = await compileAndExec(`
<script>
let items = [{ id: 1, r: 20 }, { id: 2, r: 40 }]
function grow() { items = items.map(i => ({ ...i, r: i.r + 10 })) }
</script>
<svg viewBox="0 0 200 100">
  {#each items as item (item.id)}
    <circle class="dot" cx="50" cy="50" r={item.r}/>
  {/each}
</svg>
<button onclick={grow}>Grow</button>`, runtime)

    const app = mount(fn, runtime)
    const circles = () => app.findAll('.dot')
    expect(circles()[0].getAttribute('r')).toBe('20')
    expect(circles()[1].getAttribute('r')).toBe('40')

    app.find('button').__click?.()
    runtime.flushSync()
    // Same keys — reconciler rebinds item signals; render() inside makeBlock re-runs
    expect(circles()[0].getAttribute('r')).toBe('30')
    expect(circles()[1].getAttribute('r')).toBe('50')
    app.destroy()
  })

  // FJS-1613: the namespace came from the block's root tag, and <a> is legal
  // in both vocabularies, so a hotspot's <ellipse> was an HTMLUnknownElement
  // that drew nothing.
  it('a block whose root is <a> inside <svg> renders SVG children', async () => {
    const fn = await compileAndExec(`
<script>
let spots = [1, 2]
let on = true
</script>
<svg viewBox="0 0 200 100">
  {#each spots as s}<a href="#"><ellipse class="spot" rx="3" ry="3"/></a>{/each}
  {#if on}<a href="#"><circle class="dot" r="1"/></a>{/if}
  <foreignObject width="10" height="10">{#if on}<div class="html"><span>x</span></div>{/if}</foreignObject>
</svg>`, runtime)

    const app = mount(fn, runtime)
    const SVG = 'http://www.w3.org/2000/svg'
    expect(app.findAll('.spot').map((n) => n.namespaceURI)).toEqual([SVG, SVG])
    expect(app.find('.dot').namespaceURI).toBe(SVG)
    expect(app.find('.html').namespaceURI).toBe('http://www.w3.org/1999/xhtml')
    app.destroy()
  })
})

// ── §E2E  ifBlock + keyBlock same-branch reactivity ───────────────────────────
// Regression: _run() was calling _disposeNode(this, false) which disposed the
// branchNode (containing keyBlock's effect) even when the branch didn't change.
// After the fix, _run() only clears deps/cleanups, never children.

describe('end-to-end — external object watch ($: obj)', () => {
  let runtime
  beforeEach(async () => { runtime = await import('../src/runtime.js') })

  it('$: obj (whole-object watch) on imported external object updates template on property mutation', async () => {
    // Regression: _buildProxy get() only subscribed to exact path signals.
    // $: themeNew registers a '__root__' signal. Reading themeNew.style in the
    // template looked for a 'style' signal — not found — and did NOT fall back to
    // '__root__'. So mutations to themeNew.style never triggered template re-renders.
    const imports = {
      './store.js': { themeNew: { style: 'dark' } }
    }
    const fn = await compileAndExec(`
<script>
  import { themeNew } from './store.js'
  $: themeNew
  function toggle() { themeNew.style = themeNew.style === 'dark' ? 'light' : 'dark' }
</script>
<p id="out">{themeNew.style}</p>
<button id="btn" onclick={toggle}>toggle</button>`, runtime, imports)

    const app = mount(fn, runtime)
    expect(app.find('#out').textContent).toBe('dark')

    app.find('#btn').__click?.()
    runtime.flushSync()
    expect(app.find('#out').textContent).toBe('light')

    app.find('#btn').__click?.()
    runtime.flushSync()
    expect(app.find('#out').textContent).toBe('dark')
    app.destroy()
  })

  it('$: obj also triggers on nested property mutation', async () => {
    const imports = {
      './store.js': { store: { user: { name: 'Alice' } } }
    }
    const fn = await compileAndExec(`
<script>
  import { store } from './store.js'
  $: store
  function rename() { store.user.name = 'Bob' }
</script>
<p id="out">{store.user.name}</p>
<button id="btn" onclick={rename}>rename</button>`, runtime, imports)

    const app = mount(fn, runtime)
    expect(app.find('#out').textContent).toBe('Alice')
    app.find('#btn').__click?.()
    runtime.flushSync()
    expect(app.find('#out').textContent).toBe('Bob')
    app.destroy()
  })

  it('const alias of watched external object is reactive (style.style updates)', async () => {
    const imports = { './store.js': { themeNew: { style: 'dark' } } }
    const fn = await compileAndExec(`
<script>
  import { themeNew } from './store.js'
  $: themeNew
  const style = themeNew
  function toggle() { themeNew.style = themeNew.style === 'dark' ? 'light' : 'dark' }
</script>
<p id="out">{style.style}</p>
<button id="btn" onclick={toggle}>toggle</button>`, runtime, imports)

    const app = mount(fn, runtime)
    expect(app.find('#out').textContent).toBe('dark')
    app.find('#btn').__click?.()
    runtime.flushSync()
    expect(app.find('#out').textContent).toBe('light')
    app.destroy()
  })

  it('destructured const from watched external object is reactive (otherStyle updates)', async () => {
    const imports = { './store.js': { themeNew: { style: 'dark' } } }
    const fn = await compileAndExec(`
<script>
  import { themeNew } from './store.js'
  $: themeNew
  const { style: otherStyle } = themeNew
  function toggle() { themeNew.style = themeNew.style === 'dark' ? 'light' : 'dark' }
</script>
<p id="out">{otherStyle}</p>
<button id="btn" onclick={toggle}>toggle</button>`, runtime, imports)

    const app = mount(fn, runtime)
    expect(app.find('#out').textContent).toBe('dark')
    app.find('#btn').__click?.()
    runtime.flushSync()
    expect(app.find('#out').textContent).toBe('light')
    app.destroy()
  })

  it('both alias and destructured const react on same object', async () => {
    const imports = { './store.js': { themeNew: { style: 'dark' } } }
    const fn = await compileAndExec(`
<script>
  import { themeNew } from './store.js'
  $: themeNew
  const style = themeNew
  const { style: otherStyle } = themeNew
  function toggle() { themeNew.style = themeNew.style === 'dark' ? 'light' : 'dark' }
</script>
<p id="t1">{style.style}</p>
<p id="t2">{otherStyle}</p>
<button id="btn" onclick={toggle}>toggle</button>`, runtime, imports)

    const app = mount(fn, runtime)
    expect(app.find('#t1').textContent).toBe('dark')
    expect(app.find('#t2').textContent).toBe('dark')
    app.find('#btn').__click?.()
    runtime.flushSync()
    expect(app.find('#t1').textContent).toBe('light')
    expect(app.find('#t2').textContent).toBe('light')
    app.destroy()
  })

  // The same idiom on a LOCAL reactive binding. It compiled to an ordinary
  // `$$set_user(user)`, and a signal writes through Object.is, so assigning the
  // identical reference was skipped and nothing happened — `x = x` worked for an
  // imported object (below) and silently no-opped for a local one.
  it('self-assignment on a local let forces a notify', async () => {
    const runtime = await import('../src/runtime.js')
    // forced write, not a plain setter call that Object.is would drop: a
    // handler on the binding hears every self-assignment, once each
    const { seen, imports } = logger()
    const app = await run(`<script>
  import { log } from './log.js'
  let user = { score: 0 }
  let other = user
  $: user, () => log(user.score)
  function bump() { user.score += 10; user = user }
</script><p>{user.score}</p><b>{other === user}</b><button onclick={bump}>go</button>`, { imports })
    app.click(); app.click()
    expect(seen).toEqual([10, 20])
    expect(app.find('p').textContent).toBe('20')
    // the binding still holds the same object, so nothing was copied to force it
    expect(app.find('b').textContent).toBe('true')
    app.destroy()

    const Comp = await compileAndExec(`<script>
  let user = { score: 0 }
  function bump() { user.score += 10; user = user }
</script><p>{user.score}</p><button onclick={bump}>go</button>`, runtime)
    const c = document.createElement('div')
    document.body.appendChild(c)
    const anchor = document.createComment('')
    c.appendChild(anchor)
    runtime.mount(anchor, Comp, { props: {}, root: c })
    runtime.flushSync()
    expect(c.querySelector('p').textContent).toBe('0')
    c.querySelector('button').click(); runtime.flushSync()
    expect(c.querySelector('p').textContent).toBe('10')
    c.querySelector('button').click(); runtime.flushSync()
    expect(c.querySelector('p').textContent).toBe('20')
  })

  // The force is per-WRITE. Making the signal always-notify instead would throw
  // away the equality optimization for every ordinary write to that binding.
  it('mutation without the self-assignment stays inert (RULE 43)', async () => {
    const runtime = await import('../src/runtime.js')
    const Comp = await compileAndExec(`<script>
  let user = { score: 0 }
  function bump() { user.score += 10 }
</script><p>{user.score}</p><button onclick={bump}>go</button>`, runtime)
    const c = document.createElement('div')
    document.body.appendChild(c)
    const anchor = document.createComment('')
    c.appendChild(anchor)
    runtime.mount(anchor, Comp, { props: {}, root: c })
    runtime.flushSync()
    c.querySelector('button').click(); runtime.flushSync()
    expect(c.querySelector('p').textContent).toBe('0')
  })

  it('an equal write is still skipped; only force overrides it', async () => {
    const runtime = await import('../src/runtime.js')
    const [read, write] = runtime.createSignal(1)
    let runs = 0
    runtime.createRoot(() => { runtime.createEffect(() => { read(); runs++ }) })
    runtime.flushSync()
    expect(runs).toBe(1)
    write(1); runtime.flushSync()
    expect(runs).toBe(1)          // equal — skipped, as before
    write(1, true); runtime.flushSync()
    expect(runs).toBe(2)          // forced — notifies
    write(2); runtime.flushSync()
    expect(runs).toBe(3)          // ordinary change — unaffected
  })

  it('self-assignment on watched import (root = root) compiles to fire function', async () => {
    // A mutation made outside the component (here, by the test) is invisible to
    // the watch until the component self-assigns, and the self-assignment
    // must fire the watch without replacing the imported object.
    const storeObj = { style: 'dark' }
    const { seen, imports } = logger()
    imports['./store.js'] = { themeNew: storeObj }
    const app = await run(`
<script>
  import { log } from './log.js'
  import { themeNew } from './store.js'
  $: themeNew
  function handleToggle() {
    themeNew = themeNew
    log(themeNew.style)
  }
</script>
<p>{themeNew.style}</p>
<button onclick={handleToggle}>toggle</button>
<button id="set" onclick={() => { themeNew.style = 'set' }}>set</button>`, { imports })
    expect(app.find('p').textContent).toBe('dark')
    storeObj.style = 'light'; rt.flushSync()
    expect(app.find('p').textContent).toBe('dark')
    app.click()
    expect(app.find('p').textContent).toBe('light')
    expect(seen).toEqual(['light'])
    storeObj.style = 'dim'
    app.click()
    expect(app.find('p').textContent).toBe('dim')
    // the binding still reaches the store's own object after self-assigning
    app.click('#set')
    expect(storeObj.style).toBe('set')
    expect(app.find('p').textContent).toBe('set')
    app.destroy()
  })

  it('self-assignment triggers re-render end-to-end (external mutation pattern)', async () => {
    // Simulates: external function mutates the object, then component uses
    // self-assignment to force a re-render
    const storeObj = { style: 'dark' }
    const imports = {
      './store.js': {
        themeNew: storeObj,
        toggleTheme: () => { storeObj.style = storeObj.style === 'dark' ? 'light' : 'dark' }
      }
    }
    const fn = await compileAndExec(`
<script>
  import { themeNew, toggleTheme } from './store.js'
  $: themeNew
  function handleToggle() {
    toggleTheme()
    themeNew = themeNew
  }
</script>
<p id="out">{themeNew.style}</p>
<button id="btn" onclick={handleToggle}>toggle</button>`, runtime, imports)

    const app = mount(fn, runtime)
    expect(app.find('#out').textContent).toBe('dark')

    app.find('#btn').__click?.()
    runtime.flushSync()
    expect(app.find('#out').textContent).toBe('light')

    app.find('#btn').__click?.()
    runtime.flushSync()
    expect(app.find('#out').textContent).toBe('dark')
    app.destroy()
  })

  it('self-assignment works without any local let variables', async () => {
    // Regression: early-return guard in rewriteAssignments skipped when no local setters
    const storeObj = { count: 0 }
    const imports = {
      './store.js': {
        counter: storeObj,
        increment: () => { storeObj.count++ }
      }
    }
    const fn = await compileAndExec(`
<script>
  import { counter, increment } from './store.js'
  $: counter
  function inc() {
    increment()
    counter = counter
  }
</script>
<p id="out">{counter.count}</p>
<button id="btn" onclick={inc}>+</button>`, runtime, imports)

    const app = mount(fn, runtime)
    expect(app.find('#out').textContent).toBe('0')
    app.find('#btn').__click?.()
    runtime.flushSync()
    expect(app.find('#out').textContent).toBe('1')
    app.find('#btn').__click?.()
    runtime.flushSync()
    expect(app.find('#out').textContent).toBe('2')
    app.destroy()
  })

  it('$: fn(), handler compiles to a wrapper that fires after each call', async () => {
    // The wrapper hands the caller's arguments to the original, runs the
    // handler AFTER it, once per call, and returns what the original returned.
    const { seen, imports } = logger()
    imports['./store.js'] = { themeNew: { style: 'dark' }, toggleTheme: () => {} }
    const app = await run(`
<script>
  import { log } from './log.js'
  import { themeNew, toggleTheme } from './store.js'
  $: themeNew
  $: handleToggle(), () => { log('handler') }
  function handleToggle(n) { toggleTheme(); log('call ' + n); return n * 2 }
  let got = 0
</script>
<p>{themeNew.style}</p><b>{got}</b>
<button onclick={() => { got = handleToggle(1) }}>one</button>
<button id="two" onclick={() => { got = handleToggle(2) }}>two</button>`, { imports })
    expect(seen).toEqual([])
    app.click()
    app.click('#two')
    expect(seen).toEqual(['call 1', 'handler', 'call 2', 'handler'])
    expect(app.find('b').textContent).toBe('4')
    app.destroy()
  })

  it('$: fn(), handler end-to-end: external mutation + self-assignment fires re-render', async () => {
    const storeObj = { style: 'dark' }
    const imports = {
      './store.js': {
        themeNew: storeObj,
        toggleTheme: () => { storeObj.style = storeObj.style === 'dark' ? 'light' : 'dark' }
      }
    }
    const fn = await compileAndExec(`
<script>
  import { themeNew, toggleTheme } from './store.js'
  $: themeNew
  $: handleToggle(), () => { themeNew = themeNew }
  function handleToggle() { toggleTheme() }
</script>
<p id="out">{themeNew.style}</p>
<button id="btn" onclick={handleToggle}>toggle</button>`, runtime, imports)

    const app = mount(fn, runtime)
    expect(app.find('#out').textContent).toBe('dark')
    app.find('#btn').__click?.()
    runtime.flushSync()
    expect(app.find('#out').textContent).toBe('light')
    app.find('#btn').__click?.()
    runtime.flushSync()
    expect(app.find('#out').textContent).toBe('dark')
    app.destroy()
  })

  it('$: fn(), handler with reactive lets: both fire after each call', async () => {
    const storeObj = { style: 'dark' }
    const imports = {
      './store.js': {
        themeNew: storeObj,
        toggleTheme: () => { storeObj.style = storeObj.style === 'dark' ? 'light' : 'dark' }
      }
    }
    const fn = await compileAndExec(`
<script>
  import { themeNew, toggleTheme } from './store.js'
  $: themeNew
  let toggleCount = 0
  $: handleToggle(), () => { themeNew = themeNew; toggleCount++ }
  function handleToggle() { toggleTheme() }
</script>
<p id="style">{themeNew.style}</p>
<p id="count">{toggleCount}</p>
<button id="btn" onclick={handleToggle}>toggle</button>`, runtime, imports)

    const app = mount(fn, runtime)
    expect(app.find('#style').textContent).toBe('dark')
    expect(app.find('#count').textContent).toBe('0')
    app.find('#btn').__click?.()
    runtime.flushSync()
    expect(app.find('#style').textContent).toBe('light')
    expect(app.find('#count').textContent).toBe('1')
    app.find('#btn').__click?.()
    runtime.flushSync()
    expect(app.find('#style').textContent).toBe('dark')
    expect(app.find('#count').textContent).toBe('2')
    app.destroy()
  })

  it('Object.assign on watched external object triggers re-render', async () => {
    const storeObj = { style: 'dark', mode: 'compact' }
    const imports = {
      './store.js': {
        themeNew: storeObj,
        setTheme: (updates) => Object.assign(storeObj, updates),
      }
    }
    const fn = await compileAndExec(`
<script>
  import { themeNew, setTheme } from './store.js'
  $: themeNew
  $: handleUpdate(), () => { themeNew = themeNew }
  function handleUpdate() {
    setTheme({ style: 'light', mode: 'expanded' })
  }
</script>
<p id="style">{themeNew.style}</p>
<p id="mode">{themeNew.mode}</p>
<button id="btn" onclick={handleUpdate}>update</button>`, runtime, imports)

    const app = mount(fn, runtime)
    expect(app.find('#style').textContent).toBe('dark')
    expect(app.find('#mode').textContent).toBe('compact')

    app.find('#btn').__click?.()
    runtime.flushSync()
    expect(app.find('#style').textContent).toBe('light')
    expect(app.find('#mode').textContent).toBe('expanded')
    app.destroy()
  })

  it('Object.assign partial update only changes specified keys', async () => {
    const storeObj = { style: 'dark', mode: 'compact', accent: 'blue' }
    const imports = {
      './store.js': {
        themeNew: storeObj,
        setTheme: (updates) => Object.assign(storeObj, updates),
      }
    }
    const fn = await compileAndExec(`
<script>
  import { themeNew, setTheme } from './store.js'
  $: themeNew
  $: handleUpdate(), () => { themeNew = themeNew }
  function handleUpdate() { setTheme({ style: 'light' }) }
</script>
<p id="style">{themeNew.style}</p>
<p id="mode">{themeNew.mode}</p>
<p id="accent">{themeNew.accent}</p>
<button id="btn" onclick={handleUpdate}>update</button>`, runtime, imports)

    const app = mount(fn, runtime)
    app.find('#btn').__click?.()
    runtime.flushSync()
    // Only style changed — mode and accent preserved
    expect(app.find('#style').textContent).toBe('light')
    expect(app.find('#mode').textContent).toBe('compact')
    expect(app.find('#accent').textContent).toBe('blue')
    app.destroy()
  })

  it('cross-component: File 1 mutation via Object.assign updates File 2 render', async () => {
    // Both components share the same object reference — same signal — automatic reactivity
    const storeObj = { style: 'dark' }
    const storeModule = {
      themeNew: storeObj,
      setTheme: (updates) => Object.assign(storeObj, updates),
    }
    const imports = { './store.js': storeModule }

    // File 1: has the toggle logic + post-call hook
    const fn1 = await compileAndExec(`
<script>
  import { themeNew, setTheme } from './store.js'
  $: themeNew
  $: doToggle(), () => { themeNew = themeNew }
  function doToggle() {
    setTheme({ style: themeNew.style === 'dark' ? 'light' : 'dark' })
  }
</script>
<button id="btn1" onclick={doToggle}>toggle</button>`, runtime, imports)

    // File 2: just reads — no mutation logic
    const fn2 = await compileAndExec(`
<script>
  import { themeNew } from './store.js'
  $: themeNew
</script>
<p id="out2">{themeNew.style}</p>`, runtime, imports)

    const app1 = mount(fn1, runtime)
    const app2 = mount(fn2, runtime)

    expect(app2.find('#out2').textContent).toBe('dark')

    // File 1 triggers the update
    app1.find('#btn1').__click?.()
    runtime.flushSync()

    // File 2 should have re-rendered
    expect(app2.find('#out2').textContent).toBe('light')

    app1.find('#btn1').__click?.()
    runtime.flushSync()
    expect(app2.find('#out2').textContent).toBe('dark')

    app1.destroy()
    app2.destroy()
  })

})

describe('end-to-end — ifBlock + keyBlock param reactivity', () => {
  let runtime
  beforeEach(async () => { runtime = await import('../src/runtime.js') })

  it('keyBlock inside ifBlock remounts when signal changes (same branch)', async () => {
    const fn = await compileAndExec(`
<script>
  let slug = 'hello'
  function setSlug(v) { slug = v }
</script>
{#if slug}
  {#key slug}
    <p id="out">{slug}</p>
  {/key}
{/if}
<button id="btn" onclick={() => setSlug('world')}>change</button>`, runtime)

    const app = mount(fn, runtime)
    expect(app.find('#out').textContent).toBe('hello')
    app.find('#btn').__click?.()
    runtime.flushSync()
    expect(app.find('#out').textContent).toBe('world')
    app.destroy()
  })

  it('keyBlock fires on multiple successive param changes', async () => {
    const fn = await compileAndExec(`
<script>
  let slug = 'a'
  function setSlug(v) { slug = v }
</script>
{#if slug}
  {#key slug}
    <p id="out">{slug}</p>
  {/key}
{/if}
<button id="b" onclick={() => setSlug('b')}>b</button>
<button id="c" onclick={() => setSlug('c')}>c</button>`, runtime)

    const app = mount(fn, runtime)
    expect(app.find('#out').textContent).toBe('a')
    app.find('#b').__click?.()
    runtime.flushSync()
    expect(app.find('#out').textContent).toBe('b')
    app.find('#c').__click?.()
    runtime.flushSync()
    expect(app.find('#out').textContent).toBe('c')
    app.destroy()
  })

  it('keyBlock inside {#if key !== null} guard remounts on key change', async () => {
    // Exact ChainRenderer pattern
    const fn = await compileAndExec(`
<script>
  let slug = 'hello'
  function getKey() { return slug.length > 0 ? slug : null }
  function setSlug(v) { slug = v }
</script>
{#if getKey() !== null}
  {#key getKey()}
    <p id="out">{slug}</p>
  {/key}
{/if}
<button id="btn" onclick={() => setSlug('mesa-reactivity')}>change</button>`, runtime)

    const app = mount(fn, runtime)
    expect(app.find('#out').textContent).toBe('hello')
    app.find('#btn').__click?.()
    runtime.flushSync()
    expect(app.find('#out').textContent).toBe('mesa-reactivity')
    app.destroy()
  })

  it('ifBlock still switches branches correctly', async () => {
    const fn = await compileAndExec(`
<script>
  let show = true
  function toggle() { show = !show }
</script>
{#if show}
  <p id="yes">yes</p>
{:else}
  <p id="no">no</p>
{/if}
<button id="btn" onclick={toggle}>toggle</button>`, runtime)

    const app = mount(fn, runtime)
    expect(app.find('#yes')).not.toBeNull()
    expect(app.find('#no')).toBeNull()
    app.find('#btn').__click?.()
    runtime.flushSync()
    expect(app.find('#yes')).toBeNull()
    expect(app.find('#no')).not.toBeNull()
    app.find('#btn').__click?.()
    runtime.flushSync()
    expect(app.find('#yes')).not.toBeNull()
    app.destroy()
  })

  it('branch content is cleaned up on branch switch', async () => {
    const fn = await compileAndExec(`
<script>
  let mode = 'a'
  let count = 0
  function inc() { count++ }
  function setMode(m) { mode = m }
</script>
{#if mode === 'a'}
  <p id="count">{count}</p>
  <button id="inc" onclick={inc}>+</button>
{:else}
  <p id="other">other</p>
{/if}
<button id="switch" onclick={() => setMode('b')}>switch</button>`, runtime)

    const app = mount(fn, runtime)
    app.find('#inc').__click?.()
    runtime.flushSync()
    expect(app.find('#count').textContent).toBe('1')
    app.find('#switch').__click?.()
    runtime.flushSync()
    expect(app.find('#count')).toBeNull()
    expect(app.find('#other').textContent).toBe('other')
    app.destroy()
  })
  it('render() effects inside disposed ifBlock branch do not run after branch switches', async () => {
    // Regression: _disposeNode was not removing nodes from _queue.
    // When a signal change caused both an ifBlock condition effect and a render()
    // effect inside the branch to be queued, the render() effect could fire after
    // the branch was disposed — accessing null properties → TypeError.
    const fn = await compileAndExec(`
<script>
  let post = { tag: 'hello', title: 'World' }
  function clearPost() { post = null }
</script>
{#if post}
  <p id="tag">{post.tag}</p>
  <p id="title">{post.title}</p>
{:else}
  <p id="empty">no post</p>
{/if}
<button id="btn" onclick={clearPost}>clear</button>`, runtime)

    const app = mount(fn, runtime)
    expect(app.find('#tag').textContent).toBe('hello')
    expect(app.find('#empty')).toBeNull()

    // This must not throw — render() effects inside branch must not fire after dispose
    expect(() => {
      app.find('#btn').__click?.()
      runtime.flushSync()
    }).not.toThrow()

    expect(app.find('#tag')).toBeNull()
    expect(app.find('#empty').textContent).toBe('no post')
    app.destroy()
  })

})

  describe('CSS scoping — document-root selectors', () => {
    it(':root selectors emit unscoped (cannot be descendant of scoped class)', async () => {
      const { css } = await compile(
        `<div/><style>:root { --c: red; }</style>`,
        { debug: false, css: true }
      )
      const out = css._rules[0]
      // Must NOT be prefixed with the component hash
      expect(out).toMatch(/^:root \{/)
      expect(out).not.toContain(' :root')
    })

    it(':root[attr] selectors emit unscoped', async () => {
      const { css } = await compile(
        `<div/><style>:root[data-theme="dark"] { --bg: #000; }</style>`,
        { debug: false, css: true }
      )
      const out = css._rules[0]
      expect(out).toContain(':root[data-theme="dark"]')
      expect(out).not.toMatch(/\.\w+ :root/)
    })

    it('html selector emits unscoped', async () => {
      const { css } = await compile(
        `<div/><style>html { box-sizing: border-box; }</style>`,
        { debug: false, css: true }
      )
      expect(css._rules[0]).toMatch(/^html \{/)
    })

    it('body selector emits unscoped', async () => {
      const { css } = await compile(
        `<div/><style>body { margin: 0; }</style>`,
        { debug: false, css: true }
      )
      expect(css._rules[0]).toMatch(/^body \{/)
    })

    it('component class selectors stay scoped', async () => {
      const { css } = await compile(
        `<div class="card"/><style>.card { color: red; }</style>`,
        { debug: false, css: true }
      )
      // Must be scoped with the component hash
      expect(css._rules[0]).toMatch(/\.card\.[a-z0-9]+ \{/)
    })

    it(':global(body) still works alongside :root selectors', async () => {
      const { css } = await compile(
        `<div/><style>:root { --c: red; } :global(body) { background: var(--c); }</style>`,
        { debug: false, css: true }
      )
      const out = css._rules[0]
      expect(out).toContain(':root {')
      expect(out).toContain('body {')
      expect(out).not.toMatch(/\.[a-z0-9]+ :root/)
      expect(out).not.toMatch(/\.[a-z0-9]+ body/)
    })
  })

describe('keyBlock — stable key does not remount', () => {
  let runtime
  beforeEach(async () => { runtime = await import('../src/runtime.js') })

  it('does not remount content when key expression re-runs but returns same value', async () => {
    // Regression: keyBlock subscribed to a memo. When the memo's upstream changed
    // (e.g. chain prop updating) and the memo re-ran but returned the same value
    // (same component function reference), keyBlock still called _remove() and
    // remounted — causing layout instance scripts to re-run on every navigation.
    const fn = await compileAndExec(`
<script>
  let trigger = 0
  const stableKey = 'same'
  function bump() { trigger++ }
</script>
<div>
  {#key stableKey}
    <p id="inner">inner</p>
  {/key}
</div>
<button id="btn" onclick={bump}>bump</button>
<p id="trigger">{trigger}</p>`, runtime)

    const app = mount(fn, runtime)
    expect(app.find('#inner').textContent).toBe('inner')
    expect(app.find('#trigger').textContent).toBe('0')

    // bump() changes trigger but stableKey stays 'same' — inner must NOT remount
    const innerEl = app.find('#inner')
    app.find('#btn').__click?.()
    runtime.flushSync()
    expect(app.find('#trigger').textContent).toBe('1')
    // Same DOM element — not remounted
    expect(app.find('#inner')).toBe(innerEl)

    app.find('#btn').__click?.()
    runtime.flushSync()
    expect(app.find('#trigger').textContent).toBe('2')
    expect(app.find('#inner')).toBe(innerEl)
    app.destroy()
  })

  it('does remount content when key value actually changes', async () => {
    const fn = await compileAndExec(`
<script>
  let key = 'a'
  function swap() { key = key === 'a' ? 'b' : 'a' }
</script>
<div>
  {#key key}
    <p id="inner">{key}</p>
  {/key}
</div>
<button id="btn" onclick={swap}>swap</button>`, runtime)

    const app = mount(fn, runtime)
    const innerEl1 = app.find('#inner')
    expect(innerEl1.textContent).toBe('a')

    app.find('#btn').__click?.()
    runtime.flushSync()
    // Key changed — should remount, new DOM element
    const innerEl2 = app.find('#inner')
    expect(innerEl2.textContent).toBe('b')
    expect(innerEl2).not.toBe(innerEl1)

    app.destroy()
  })
})

describe('end-to-end — named slots', () => {
  let runtime
  beforeEach(async () => { runtime = await import('../src/runtime.js') })

  async function compileLayout(src) {
    const { result, analysis } = await compile(src, { debug: false, css: false })
    if (analysis.errors.length) throw new Error(analysis.errors[0])
    return execCompiled(result, runtime)
  }

  it('named slot content replaces slot outlet', async () => {
    const LayoutFn = await compileLayout(`
<div>
  <aside id="sidebar"><slot name="sidebar" /></aside>
  <main id="main"><slot /></main>
</div>`)

    const fn = await compileAndExec(`
<script>import Layout from './Layout.mesa'</script>
<Layout>
  <p slot="sidebar" id="sb">Sidebar</p>
  <p id="mn">Main</p>
</Layout>`, runtime, { './Layout.mesa': { default: LayoutFn } })

    const app = mount(fn, runtime)
    expect(app.find('#sb').textContent).toBe('Sidebar')
    expect(app.find('#mn').textContent).toBe('Main')
    app.destroy()
  })

  it('fallback renders when no slot content provided', async () => {
    const LayoutFn = await compileLayout(`
<div>
  <aside id="sidebar">
    <slot name="sidebar">
      <p id="fallback">Default sidebar</p>
    </slot>
  </aside>
  <main><slot /></main>
</div>`)

    const fn = await compileAndExec(`
<script>import Layout from './Layout.mesa'</script>
<Layout><p id="mn">Main only</p></Layout>`,
      runtime, { './Layout.mesa': { default: LayoutFn } })

    const app = mount(fn, runtime)
    expect(app.find('#fallback').textContent).toBe('Default sidebar')
    expect(app.find('#mn').textContent).toBe('Main only')
    app.destroy()
  })

  it('$.slots.sidebar is truthy when sidebar slot provided', async () => {
    const LayoutFn = await compileLayout(`
<div>
  {#if $.slots.sidebar}
    <aside id="sidebar-wrapper"><slot name="sidebar" /></aside>
  {/if}
  <main><slot /></main>
</div>`)

    const fnWith = await compileAndExec(`
<script>import Layout from './Layout.mesa'</script>
<Layout>
  <p slot="sidebar" id="sb">Sidebar</p>
  <p id="mn">Main</p>
</Layout>`, runtime, { './Layout.mesa': { default: LayoutFn } })

    const app1 = mount(fnWith, runtime)
    expect(app1.find('#sidebar-wrapper')).not.toBeNull()
    expect(app1.find('#sb').textContent).toBe('Sidebar')
    app1.destroy()

    const fnWithout = await compileAndExec(`
<script>import Layout from './Layout.mesa'</script>
<Layout><p id="mn">Main only</p></Layout>`,
      runtime, { './Layout.mesa': { default: LayoutFn } })

    const app2 = mount(fnWithout, runtime)
    expect(app2.find('#sidebar-wrapper')).toBeNull()
    expect(app2.find('#mn').textContent).toBe('Main only')
    app2.destroy()
  })

  it('a slot made only of comments is not content', async () => {
    // Comments are dropped from the output, so such a block renders nothing and
    // used to make `$.slots.default` true anyway — turning off every component
    // that branches on it. `<Form>` generating its own field list when nobody
    // wrote controls is the case that found it: one HTML comment inside the
    // form and every field silently vanished.
    const LayoutFn = await compileLayout(`
<div>
  {#if $.slots.default}<p id="had-children">children</p>{/if}
  {#if $.slots.sidebar}<p id="had-sidebar">sidebar</p>{/if}
  <main id="main-area"><slot /></main>
</div>`)

    const fn = await compileAndExec(`
<script>import Layout from './Layout.mesa'</script>
<Layout>
  <!-- why the buttons below are in a named slot -->
  <p slot="sidebar"><!-- and this one is empty too --></p>
</Layout>`, runtime, { './Layout.mesa': { default: LayoutFn } })

    const app = mount(fn, runtime)
    expect(app.find('#had-children')).toBeNull()
    // The named slot still has a real element in it, comment inside or not.
    expect(app.find('#had-sidebar')).not.toBeNull()
    app.destroy()

    const withChild = await compileAndExec(`
<script>import Layout from './Layout.mesa'</script>
<Layout>
  <!-- a comment beside real content changes nothing -->
  <p id="real">real</p>
</Layout>`, runtime, { './Layout.mesa': { default: LayoutFn } })

    const app2 = mount(withChild, runtime)
    expect(app2.find('#had-children')).not.toBeNull()
    expect(app2.find('#real').textContent).toBe('real')
    app2.destroy()
  })

  it('default slot receives all non-named content', async () => {
    const LayoutFn = await compileLayout(`
<div>
  <slot name="sidebar" />
  <main id="main-area"><slot /></main>
</div>`)

    const fn = await compileAndExec(`
<script>import Layout from './Layout.mesa'</script>
<Layout>
  <p slot="sidebar" id="sb">Sidebar</p>
  <p id="a">First</p>
  <p id="b">Second</p>
</Layout>`, runtime, { './Layout.mesa': { default: LayoutFn } })

    const app = mount(fn, runtime)
    expect(app.find('#sb').textContent).toBe('Sidebar')
    expect(app.find('#a').textContent).toBe('First')
    expect(app.find('#b').textContent).toBe('Second')
    app.destroy()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// §  {#virtual each}
// ─────────────────────────────────────────────────────────────────────────────

describe('{#virtual each}', () => {
  let runtime
  beforeEach(async () => { runtime = await import('../src/runtime.js') })

  // A list the test reverses with the button, to see which rows keep their node.
  const twoRows = (head) => run(`
<script>let list = [{ id: 'a', key: 'a', name: 'A' }, { id: 'b', key: 'b', name: 'B' }]</script>
<div class="box">
  {#virtual each ${head}}
    <div class="row">{line}</div>
  {/virtual}
</div><button onclick={() => list = [...list].reverse()}>x</button>`.replace('{line}', head.includes(', i') ? '{i}: {item.name}' : '{item.name}'))
  const rowEls = app => [...app.host.querySelectorAll('.row')]

  it('a virtual each draws a window of its rows inside its element', async () => {
    const app = await run(`
<script>let rows = Array.from({ length: 50 }, (_, i) => ({ id: i + 1 }))</script>
<div class="box">
  {#virtual each rows as row (row.id)}
    <div class="row">{row.id}</div>
  {/virtual}
</div>`)
    const rows = app.host.querySelectorAll('.box > .row')
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.length).toBeLessThan(50)
    expect(rows[0].textContent.trim()).toBe('1')
  })

  it('a keyed row keeps its node when the list reorders', async () => {
    const app = await twoRows('list as item (item.key)')
    const [a] = rowEls(app)
    app.click()
    expect(rowEls(app).map(e => e.textContent.trim())).toEqual(['B', 'A'])
    expect(rowEls(app)[1]).toBe(a)
  })

  it('supports item and index', async () => {
    const app = await twoRows('list as item, i (item.id)')
    expect(rowEls(app).map(e => e.textContent.trim())).toEqual(['0: A', '1: B'])
    app.click()
    expect(rowEls(app).map(e => e.textContent.trim())).toEqual(['0: B', '1: A'])
  })

  it('an unkeyed row is its position: a reorder rewrites the node in place', async () => {
    const app = await twoRows('list as item')
    const [first] = rowEls(app)
    app.click()
    expect(rowEls(app)[0]).toBe(first)
    expect(first.textContent.trim()).toBe('B')
  })

  it('renders correct DOM with virtual each', async () => {
    const fn = await compileAndExec(`
<script>
  let rows = Array.from({ length: 50 }, (_, i) => ({ id: i + 1, name: 'Item ' + (i + 1) }))
</script>
<div class="container" style="height:200px;overflow-y:auto">
  {#virtual each rows as row (row.id)}
    <div class="row" style="height:40px">{row.name}</div>
  {/virtual}
</div>`, runtime)

    const app = mount(fn, runtime)
    // Should render a subset of 50 rows (overscan=5, ~5 visible at 40px height in 200px)
    const rows = app.container.querySelectorAll('.row')
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.length).toBeLessThan(50)
    // First visible row should be Item 1
    expect(rows[0].textContent.trim()).toBe('Item 1')
    app.destroy()
  })

  // FJS-4347. Inside a block the element keeps the whitespace around the list,
  // and that text node took the anchor the runtime appends rows into.
  it('renders inside an {#if} with the list on its own line', async () => {
    const fn = await compileAndExec(`
<script>
  let rows = Array.from({ length: 50 }, (_, i) => ({ id: i + 1, name: 'Item ' + (i + 1) }))
</script>
{#if rows.length}
  <div class="container" style="height:200px;overflow-y:auto">
    {#virtual each rows as row (row.id) height=40}
      <div class="row">{row.name}</div>
    {/virtual}
  </div>
  <p class="after">after</p>
{/if}`, runtime)

    const app = mount(fn, runtime)
    const rows = app.container.querySelectorAll('.container > .row')
    expect(rows.length).toBeGreaterThan(0)
    expect(rows.length).toBeLessThan(50)
    expect(rows[0].textContent.trim()).toBe('Item 1')
    expect(app.container.querySelector('.after')).not.toBeNull()
    app.destroy()
  })

  // FJS-4367. The runtime appends rows into its anchor, and a list with no
  // element of its own around it anchored on a Comment.
  it('refuses a list with no enclosing element, as a root or an {#if} branch', async () => {
    for (const src of [`
{#virtual each rows as row (row.id)}
  <div>{row.id}</div>
{/virtual}`, `
<p>before</p>
{#if rows.length}
  {#virtual each rows as row (row.id)}
    <div>{row.id}</div>
  {/virtual}
{/if}`]) {
      await expect(compile(src)).rejects.toThrow(/\{#virtual each\} needs an element of its own around it/)
    }
  })

  // FJS-3737. A drawn row keeps its key across an array change, so it has to be
  // handed the new item and index; the window alone not moving is no reason to
  // skip that, and the row's own effects must outlive the block's re-run.
  it('rebinds drawn rows when the array changes under the same keys', async () => {
    const fn = await compileAndExec(`
<script>
  let rows = Array.from({ length: 50 }, (_, i) => ({ id: i + 1, name: 'Old ' + (i + 1) }))
  function load() { rows = rows.map(r => ({ id: r.id, name: 'New ' + r.id })) }
  function rename() { rows = rows.map((r, i) => i === 0 ? { ...r, name: 'Edited' } : r) }
  function drop() { rows = rows.slice(1) }
</script>
<button class="load" onclick={load}>load</button>
<button class="rename" onclick={rename}>rename</button>
<button class="drop" onclick={drop}>drop</button>
<div class="container" style="height:200px;overflow-y:auto">
  {#virtual each rows as row, i (row.id)}
    <div class="row" style="height:40px">{i}:{row.name}</div>
  {/virtual}
</div>`, runtime)

    // A real mount: its root is where clicks are delegated from.
    const c = document.createElement('div')
    document.body.appendChild(c)
    const anchor = document.createComment('')
    c.appendChild(anchor)
    runtime.mount(anchor, fn, { props: {}, root: c })
    runtime.flushSync()
    const drawn = () => [...c.querySelectorAll('.row')]
    const texts = () => drawn().slice(0, 3).map(r => r.textContent.trim())
    expect(texts()).toEqual(['0:Old 1', '1:Old 2', '2:Old 3'])

    c.querySelector('.load').click(); runtime.flushSync()
    expect(texts()).toEqual(['0:New 1', '1:New 2', '2:New 3'])

    c.querySelector('.rename').click(); runtime.flushSync()
    expect(texts()).toEqual(['0:Edited', '1:New 2', '2:New 3'])

    // The deleted key's row leaves the DOM, and every drawn row is renumbered.
    c.querySelector('.drop').click(); runtime.flushSync()
    expect(texts()).toEqual(['0:New 2', '1:New 3', '2:New 4'])
    drawn().forEach((r, i) => expect(r.textContent.trim()).toBe(`${i}:New ${i + 2}`))
    c.remove()
  })

  // FJS-3738. Rows scrolled in above the window were appended after the drawn
  // ones, so scrolling back up drew the list out of order with rows missing.
  it('keeps drawn rows in index order scrolling down and back up', async () => {
    const fn = await compileAndExec(`
<script>
  let rows = Array.from({ length: 500 }, (_, i) => ({ id: i + 1 }))
</script>
<div class="container" style="height:400px;overflow-y:auto">
  {#virtual each rows as row (row.id) height=40}
    <div class="row">{row.id}</div>
  {/virtual}
</div>`, runtime)

    const c = document.createElement('div')
    document.body.appendChild(c)
    const anchor = document.createComment('')
    c.appendChild(anchor)
    runtime.mount(anchor, fn, { props: {}, root: c })
    runtime.flushSync()
    const frame = () => new Promise(r => requestAnimationFrame(() => r()))
    await frame()

    const box = c.querySelector('.container')
    let top = 0
    Object.defineProperty(box, 'scrollTop', { get: () => top, configurable: true })
    Object.defineProperty(box, 'clientHeight', { get: () => 400, configurable: true })
    const ids = () => [...c.querySelectorAll('.row')].map(r => Number(r.textContent.trim()))
    const scrollTo = async (y) => { top = y; box.dispatchEvent(new Event('scroll')); await frame() }

    const bottom = 500 * 40 - 400
    const stops = []
    for (let y = 0; y <= bottom; y += 280) stops.push(y)
    stops.push(bottom)
    for (let y = bottom; y >= 0; y -= 280) stops.push(y)
    stops.push(0)

    for (const y of stops) {
      await scrollTo(y)
      const drawn = ids()
      const run = Array.from({ length: drawn.length }, (_, i) => drawn[0] + i)
      expect({ y, drawn }).toEqual({ y, drawn: run })
    }
    expect(ids()[0]).toBe(1)
    c.remove()
  })

  // FJS-3739. A row whose block is not one element -- a leading {@const} -- is a
  // DocumentFragment; the scroll-out path called .remove() on it and threw, and
  // the emptied fragment could never have taken the row's DOM with it.
  it('removes a multi-node row (leading {@const}) when it scrolls out', async () => {
    const fn = await compileAndExec(`
<script>
  let rows = Array.from({ length: 500 }, (_, i) => ({ id: i + 1 }))
  const idOf = (r) => 'r' + r.id
</script>
<div class="container" style="height:400px;overflow-y:auto">
  {#virtual each rows as row (row.id) height=40}
    {@const id = idOf(row)}
    <div class="row" data-id={id}>{row.id}</div>
  {/virtual}
</div>`, runtime)

    const c = document.createElement('div')
    document.body.appendChild(c)
    const anchor = document.createComment('')
    c.appendChild(anchor)
    runtime.mount(anchor, fn, { props: {}, root: c })
    runtime.flushSync()
    const frame = () => new Promise(r => requestAnimationFrame(() => r()))
    await frame()

    const errors = []
    const onError = (e) => errors.push(e)
    window.addEventListener('error', onError)
    const box = c.querySelector('.container')
    let top = 0
    Object.defineProperty(box, 'scrollTop', { get: () => top, configurable: true })
    Object.defineProperty(box, 'clientHeight', { get: () => 400, configurable: true })
    const ids = () => [...c.querySelectorAll('.row')].map(r => r.getAttribute('data-id'))
    expect(ids()[0]).toBe('r1')

    top = 8000
    box.dispatchEvent(new Event('scroll'))
    await frame()
    window.removeEventListener('error', onError)

    expect(errors).toEqual([])
    const drawn = ids()
    expect(drawn).not.toContain('r1')
    expect(drawn).toContain('r201')
    expect(new Set(drawn).size).toBe(drawn.length)
    c.remove()
  })

  // The options are documented (VISION §9.7) and used to be swallowed into the
  // `as` binding, so `height=48` compiled to the identifier list `row height=48`
  // and every component written from the docs died as "Unexpected identifier
  // 'height'" — naming neither the block nor the option.
  describe('options', () => {
    // happy-dom measures every row at 0, so the bottom spacer is the undrawn
    // rows times the row height the block is using: 40 when none is declared.
    const sized = async (head, n = 100) => {
      const app = await run(`
<script>let rows = Array.from({ length: ${n} }, (_, i) => ({ id: i + 1, name: 'n' + (i + 1) }))</script>
<div class="box">
  {#virtual each ${head}}
    <div class="row">{row.name}</div>
  {/virtual}
</div>`)
      const box = app.find('.box')
      const drawn = box.querySelectorAll('.row').length
      return { box, drawn, rowHeight: parseFloat(box.lastElementChild.style.height) / (n - drawn), first: box.querySelector('.row').textContent.trim() }
    }

    it('parses height and viewport, and keeps them out of the binding', async () => {
      const { box, rowHeight, first } = await sized('rows as row height=48 viewport="500px"')
      expect(box.style.height).toBe('500px')
      expect(rowHeight).toBe(48)
      expect(first).toBe('n1')
    })

    it('takes a key and options together, in that order', async () => {
      const { box, rowHeight, first } = await sized('rows as row (row.id) height=48 viewport=300px')
      expect(box.style.height).toBe('300px')
      expect(rowHeight).toBe(48)
      expect(first).toBe('n1')
    })

    it('with no options the box keeps its own height and rows take the fallback height', async () => {
      const { box, rowHeight } = await sized('rows as row')
      expect(box.style.height).toBe('')
      expect(rowHeight).toBe(40)
    })

    it('refuses an unknown option by name, and says which exist', async () => {
      await expect(compile(`
<div>
  {#virtual each rows as row bogus=1}
    <div>{row.name}</div>
  {/virtual}
</div>`)).rejects.toThrow(/Unknown \{#virtual each\} option 'bogus'.*height, viewport/)
    })

    it('refuses a height that is not a positive number of pixels', async () => {
      for (const bad of ['0', 'abc']) {
        await expect(compile(`
<div>
  {#virtual each rows as row height=${bad}}
    <div>{row.name}</div>
  {/virtual}
</div>`)).rejects.toThrow(/height must be a positive number of pixels/)
      }
    })

    // Depth-0 scanning: an `=` inside a destructuring default or a key
    // expression is part of the binding, not an option.
    it('does not mistake a destructuring default for an option', async () => {
      const app = await run(`
<script>let rows = [{ name: 'x' }, {}]</script>
<div class="box">
  {#virtual each rows as { name = 'anon' }}
    <div class="row">{name}</div>
  {/virtual}
</div>`)
      expect([...app.host.querySelectorAll('.row')].map(r => r.textContent)).toEqual(['x', 'anon'])
    })

    // A drawn row is rebound in place, so a name taken once would go stale; the
    // key arrow and the index sit either side of the pattern's own commas.
    it.each([
      ['an object pattern', '{ id, name }, i (id) height=20', `{ id: 1, name: 'a' }`, `{ id: 1, name: 'b' }`],
      ['an array pattern', '[id, name], i', `[1, 'a']`, `[1, 'b']`],
      ['a keyed array pattern', '[id, name], i (id)', `[1, 'a']`, `[1, 'b']`],
    ])('%s follows its row, with an index', async (_, binding, before, after) => {
      const app = await run(`
<script>
  let id = 'outer'
  let rows = [${before}]
</script>
<button onclick={() => { id = 'moved'; rows = [${after}] }}>{id}</button>
<div class="box">
  {#virtual each rows as ${binding}}
    <div class="row">{i}:{id}:{name}</div>
  {/virtual}
</div>`)
      const row = app.find('.row')
      expect(row.textContent).toBe('0:1:a')
      app.click()
      expect(app.find('.row')).toBe(row)
      expect(row.textContent).toBe('0:1:b')
    })

    it('an equality on an outer let inside a row follows the let', async () => {
      const app = await run(`
<script>
  let picked = 1
  let rows = [{ id: 1 }, { id: 2 }]
</script>
<button onclick={() => picked = 2}>x</button>
<div class="box">
  {#virtual each rows as { id } (id)}
    <div class="row" class:on={picked === id}>{id}</div>
  {/virtual}
</div>`)
      const on = () => [...app.host.querySelectorAll('.row')].map(r => r.classList.contains('on'))
      expect(on()).toEqual([true, false])
      app.click()
      expect(on()).toEqual([false, true])
    })

    it('declared height is used instead of measuring the first row', async () => {
      const fn = await compileAndExec(`
<script>
  let rows = Array.from({ length: 500 }, (_, i) => ({ id: i + 1 }))
</script>
<div class="container">
  {#virtual each rows as row (row.id) height=48 viewport="480px"}
    <div class="row">{row.id}</div>
  {/virtual}
</div>`, runtime)

      const app = mount(fn, runtime)
      const container = app.container.querySelector('.container')
      // viewport= makes the block's own element the scroller, which is what the
      // spacer heights are computed against.
      expect(container.style.height).toBe('480px')
      expect(container.style.overflowY).toBe('auto')

      // happy-dom measures every row at 0, so an undeclared height would leave
      // the 40px fallback and the bottom spacer would be a different number.
      const rendered = container.querySelectorAll('.row').length
      const spacer   = container.lastElementChild
      expect(spacer.style.height).toBe(`${(500 - rendered) * 48}px`)
      app.destroy()
    })
  })
})

describe('{@const}', () => {
  it('a plain @const computes from the item', async () => {
    const app = await run(`
<script>let arr = [{id:1,val:42}]</script>
{#each arr as item}
  {@const doubled = item.val * 2}
  <p>{doubled}</p>
{/each}`)
    expect(app.find('p').textContent).toBe('84')
  })

  it('a @const that reads a signal follows a write to it', async () => {
    const app = await run(`
<script>let idx = 0
let arr = [{id:1}]</script>
{#each arr as item (item.id)}
  {@const isActive = item.id === idx}
  <p class:active={isActive}>{isActive}</p>
{/each}<button onclick={() => idx = 1}>x</button>`)
    const p = app.find('p')
    expect([p.textContent, p.classList.contains('active')]).toEqual(['false', false])
    app.click()
    expect([p.textContent, p.classList.contains('active')]).toEqual(['true', true])
  })

  it('a chained @const reads the one before it and follows the signal under both', async () => {
    const app = await run(`
<script>let items = [{id:1}]
let sel = 0</script>
{#each items as item (item.id)}
  {@const gi = item.id}
  {@const active = gi === sel}
  <p class:active={active}>{gi}</p>
{/each}<button onclick={() => sel = 1}>x</button>`)
    const p = app.find('p')
    expect([p.textContent, p.classList.contains('active')]).toEqual(['1', false])
    app.click()
    expect(p.classList.contains('active')).toBe(true)
  })

  // FJS-2273: the memo's name stayed registered past the block that declared
  // it, so a same-named read after an {#if} called a function not in scope
  // there and rendered blank; and a const that read no state was shadowed BY
  // the outer signal of the same name.
  describe('scope', () => {
    let runtime
    beforeEach(async () => { runtime = await import('../src/runtime.js') })

    it('ends with its block, and a plain value shadows an outer signal', async () => {
      const fn = await compileAndExec(`
<script>
let n = 2
let y = 'signal'
const x = 'outer'
</script>
{#if n}{@const x = n * 2}{@const y = 'plain'}<p id="in">{x} {y}</p>{/if}
<p id="out">{x} {y}</p>`, runtime)
      const app = mount(fn, runtime)
      expect(app.find('#in').textContent).toBe('4 plain')
      expect(app.find('#out').textContent).toBe('outer signal')
      app.destroy()
    })
  })

  it('error on missing = in @const', async () => {
    const ctx = await compile(
      `{#each [1] as x}{@const bad}{/each}`,
      { debug: false, css: false }
    )
    expect(ctx.analysis.errors.some(e => e.includes('@const'))).toBe(true)
  })
})

describe('{#await} — thenBlock/catchBlock value binding', () => {
  const awaiting = async (body) => {
    const d = deferred()
    const app = await run(`<script>import { p } from './a.js'</script>\n${body}`, { imports: { './a.js': { p: d.promise } } })
    return { d, app }
  }

  // The value once arrived as the second parameter, after a $$parentElement,
  // and the branch drew the element where the value belonged.
  it('the then branch receives the resolved value', async () => {
    const { d, app } = await awaiting(`{#await p}{:then data}<p>{data}</p>{/await}`)
    d.resolve('x')
    await settle()
    expect(app.find('p').textContent).toBe('x')
  })

  it('the catch branch receives the rejection', async () => {
    const { d, app } = await awaiting(`{#await p}{:catch err}<p>{err.message}</p>{/await}`)
    d.reject(new Error('down'))
    await settle()
    expect(app.find('p').textContent).toBe('down')
  })

  it('a then branch with no value swaps in for the pending branch', async () => {
    const { d, app } = await awaiting(`{#await p}<p>loading</p>{:then}<p>done</p>{/await}`)
    expect(app.find('p').textContent).toBe('loading')
    d.resolve()
    await settle()
    expect(app.find('p').textContent).toBe('done')
  })

  it('value is accessible in thenBlock body', async () => {
    const { d, app } = await awaiting(`{#await p}{:then result}<p>{result.name}</p>{/await}`)
    d.resolve({ name: 'Al' })
    await settle()
    expect(app.find('p').textContent).toBe('Al')
  })
})

describe('bind:value|mask', () => {
  const type = (app, text) => {
    const input = app.find('input')
    input.value = text
    input.dispatchEvent(new Event('input', { bubbles: true }))
    rt.flushSync()
    return input.value
  }

  it('a static pattern formats typing into the box and the let, and is applied once', async () => {
    const { runtime, calls } = counting(['bindMask'])
    const app = mountLive(await load(`<script>let d = ''</script><input bind:value|mask({"99/99/9999"})={d} /><p>{d}</p><button onclick={() => d = '01022030'}>x</button>`, { runtime }))
    expect(type(app, '12252024')).toBe('12/25/2024')
    expect(app.find('p').textContent).toBe('12/25/2024')
    app.click()
    expect(calls.bindMask).toBe(1)
  })

  it('a reactive const pattern re-masks when the pattern changes', async () => {
    const app = await run(`<script>
      let card = ''
      let t = 'visa'
      const cardMask = t === 'amex' ? '9999 999999 99999' : '9999 9999 9999 9999'
    </script><input bind:value|mask({cardMask})={card} /><button onclick={() => t = 'amex'}>x</button>`)
    expect(type(app, '378282246310005')).toBe('3782 8224 6310 005')
    app.click()
    type(app, '')
    expect(type(app, '378282246310005')).toBe('3782 822463 10005')
  })

  it('phone pattern with parens and dash', async () => {
    const app = await run(`<script>let p = ''</script><input bind:value|mask({"(999) 999-9999"})={p} />`)
    expect(type(app, '5551234567')).toBe('(555) 123-4567')
  })

  // FJS-4297 — VISION and the guide promise this slot; a `*` that took any
  // character would swallow a typed separator as content.
  it('* takes a letter or a digit and drops anything else', () => {
    const el = { value: '', addEventListener() {}, removeEventListener() {} }
    let held
    bindMask(el, () => 'ab#c1-d2', v => { held = v }, '***-***')
    expect(held).toBe('abc-1d2')
    expect(el.value).toBe('abc-1d2')
  })

  it('$money keeps the digits and two decimal places', async () => {
    const app = await run(`<script>let a = ''</script><input bind:value|mask({"$money"})={a} />`)
    expect(type(app, '1234')).toBe('1234')
    expect(type(app, 'x12.345')).toBe('12.34')
  })

  it('error — mask without argument', async () => {
    const ctx = await compile(
      `<script>let v = ''</script><input bind:value|mask={v} />`,
      { css: false, debug: false }
    )
    expect(ctx.analysis.errors.some(e => e.includes('mask') && e.includes('argument'))).toBe(true)
  })
})

describe('set_attribute reactive inside {#each} — regression', () => {
  it('set_attribute is inside render() for {#each} item attributes', async () => {
    const out = await cx(`<script>
      let items = [{ id: 1, status: 'active' }]
    </script>
    {#each items as item (item.id)}
      <div data-status={item.status}>{item.status}</div>
    {/each}`)
    // set_attribute must appear inside a render() call, not bare
    const renderBlocks = out.split('$$runtime.render(')
    const insideRender = renderBlocks.slice(1).some(chunk => chunk.includes('set_attribute'))
    expect(insideRender).toBe(true)
  })

  it('set_text/nodeValue is inside render() for {#each} item text', async () => {
    const out = await cx(`<script>
      let items = [{ id: 1, name: 'Alice' }]
    </script>
    {#each items as item (item.id)}
      <p>{item.name}</p>
    {/each}`)
    const renderBlocks = out.split('$$runtime.render(')
    const insideRender = renderBlocks.slice(1).some(chunk =>
      chunk.includes('set_text') || chunk.includes('nodeValue')
    )
    expect(insideRender).toBe(true)
  })

  it('multiple attributes on {#each} item are all reactive', async () => {
    const out = await cx(`<script>
      let items = [{ id: 1, status: 'on', label: 'A', disabled: false }]
    </script>
    {#each items as item (item.id)}
      <button data-status={item.status} disabled={item.disabled}>{item.label}</button>
    {/each}`)
    // All three bindings should be in the same render() block
    const renderMatch = out.match(/\$\$runtime\.render\([\s\S]*?set_attribute[\s\S]*?set_attribute[\s\S]*?set_text[\s\S]*?\}/)
    expect(renderMatch).toBeTruthy()
  })
})

describe('$.inspect builtin', () => {
  // $.inspect is a dev-only builtin — must compile with debug: true (default)
  const debug = { options: { debug: true } }
  // What the inspector printed: each entry is the label and the values one run saw.
  const printed = async (body) => {
    const seen = [], { log, group, groupEnd } = console
    let open = null
    const label = tag => tag.replace('%c[Mesa inspect]%c ', '')
    console.log = (...a) => {
      if (open) open.values.push(a[1])
      else seen.push({ label: label(a[0]), values: [a[3]] })
    }
    console.group = (tag) => { open = { label: label(tag), values: [] }; seen.push(open) }
    console.groupEnd = () => { open = null }
    try { await body() } finally { Object.assign(console, { log, group, groupEnd }) }
    return seen
  }
  // A runtime that counts how often compiled code reaches for the inspector.
  const watchingInspect = () => {
    const runtime = { ...rt }, reads = { n: 0 }
    Object.defineProperty(runtime, 'inspect', { get() { reads.n++; return rt.inspect } })
    return { runtime, reads }
  }

  it('injects $.inspect local from runtime', async () => {
    const { runtime, reads } = watchingInspect()
    const seen = await printed(async () => {
      const app = await run(`<script>let x = 0\n$.inspect(x)</script><p>{x}</p>`, { runtime, ...debug })
      app.destroy()
    })
    expect(reads.n).toBe(1)
    expect(seen).toEqual([{ label: 'x', values: [0] }])
  })

  it('transforms $.inspect(signal) into structured call with getter', async () => {
    const seen = await printed(async () => {
      const app = await run(`<script>let count = 0\n$.inspect(count)</script><p>{count}</p><button onclick={() => count++}>+</button>`, debug)
      app.click(); app.click()
      app.destroy()
    })
    // the getter tracks the signal, so every change prints again
    expect(seen).toEqual([0, 1, 2].map(v => ({ label: 'count', values: [v] })))
  })

  it('transforms $.inspect(proxy) with proxy accessor', async () => {
    const cart = { total: 5 }
    const seen = await printed(async () => {
      const app = await run(`<script>
      import { cart } from './store.js'
      $: cart
      $.inspect(cart)
    </script><p>{cart.total}</p>`, { imports: { './store.js': { cart } }, ...debug })
      app.destroy()
    })
    expect(seen).toHaveLength(1)
    expect(seen[0].label).toBe('cart')
    // the watched object is shown unwrapped, not as `Proxy {}`
    expect(seen[0].values[0]).toEqual({ total: 5 })
    expect(types.isProxy(seen[0].values[0])).toBe(false)
  })

  it('handles multiple args with comma-joined label', async () => {
    const seen = await printed(async () => {
      const app = await run(`<script>let a = 0\nlet b = ''\n$.inspect(a, b)</script><p>{a}</p><button onclick={() => b = 'set'}>b</button>`, debug)
      app.click()
      app.destroy()
    })
    expect(seen).toEqual([
      { label: 'a, b', values: [0, ''] },
      { label: 'a, b', values: [0, 'set'] },
    ])
  })

  it('transforms $.inspect(x).with(fn) chaining', async () => {
    const { seen, imports } = logger()
    const quiet = await printed(async () => {
      const app = await run(`<script>import { log } from './log.js'\nlet x = 0\n$.inspect(x).with((label, values, prev) => log([label, values, prev]))</script><p>{x}</p><button onclick={() => x++}>+</button>`, { imports, ...debug })
      app.click()
      app.destroy()
    })
    // `fn` replaces the default printer from the mount value on, not from the first change
    expect(seen).toEqual([['x', [0], null], ['x', [1], [0]]])
    expect(quiet).toEqual([])
  })

  it('.with(fn) reads and writes component state, and tracks only what is inspected', async () => {
    const { seen, imports } = logger()
    const app = await run(`<script>import { log } from './log.js'
      let x = 0
      let other = 10
      let last = 0
      $.inspect(x).with((label, values) => { last = values[0] + other; log(values[0]) })
    </script><p>{last}</p><button onclick={() => x++}>+</button><i onclick={() => other++}>o</i>`, { imports, ...debug })
    expect(app.find('p').textContent).toBe('10')
    app.click('i')
    expect(seen).toEqual([0])
    app.click()
    expect(seen).toEqual([0, 1])
    expect(app.find('p').textContent).toBe('12')
    app.destroy()
  })

  it('does not inject $.inspect if not used', async () => {
    const { runtime, reads } = watchingInspect()
    const seen = await printed(async () => {
      const app = await run(`<script>let x = 0</script><p>{x}</p>`, { runtime, ...debug })
      app.destroy()
    })
    expect(reads.n).toBe(0)
    expect(seen).toEqual([])
  })

  it('strips $.inspect in production (debug: false)', async () => {
    const { runtime, reads } = watchingInspect()
    const seen = await printed(async () => {
      const app = await run(`<script>let x = 0\n$.inspect(x)</script><p>{x}</p><button onclick={() => x++}>+</button>`, { runtime })
      app.click()
      expect(app.find('p').textContent).toBe('1')
      app.destroy()
    })
    expect(reads.n).toBe(0)
    expect(seen).toEqual([])
  })
})

// ── Source locations (config.loc) ────────────────────────────────────────────

describe('source locations — the inspector\'s half of click-to-source', () => {
  const withLoc = (src, config = {}) =>
    compile(src, {
      debug: false, css: false, dev: true,
      filename: '/app/web/src/pages/Home.mesa', locRoot: '/app/web',
      ...config,
    }).then(c => c.result)

  it('stamps the file, line and column on a template element', async () => {
    const out = await withLoc('<div>\n  <p>hi</p>\n</div>')
    expect(out).toContain('<div data-fjs-loc="src/pages/Home.mesa:1:1"')
    expect(out).toContain('<p data-fjs-loc="src/pages/Home.mesa:2:3"')
  })

  // The attribute goes into the TEMPLATE, which is cloned — so an element with
  // no binding carries one too. A runtime map could only reach the elements the
  // component already holds a reference to, and those are the minority.
  it('reaches an element the component holds no reference to', async () => {
    const out = await withLoc('<section><span>plain</span></section>')
    expect(out).toContain('<span data-fjs-loc=')
  })

  // Frontmatter is replaced by its own newlines before the parser runs, so a
  // Sierra page's lines are the lines in the file rather than the lines after
  // the block.
  it('counts lines from the top of the file, past frontmatter', async () => {
    const out = await withLoc('---\ntitle: X\n---\n<p>hi</p>')
    expect(out).toContain('data-fjs-loc="src/pages/Home.mesa:4:1"')
  })

  it('says nothing in a production build', async () => {
    const out = await compile('<div><p>hi</p></div>', {
      debug: false, css: false, filename: '/app/web/src/pages/Home.mesa',
    }).then(c => c.result)
    expect(out).not.toContain('data-fjs-loc')
  })

  it('is off when the caller says so, even in dev', async () => {
    const out = await withLoc('<p>hi</p>', { loc: false })
    expect(out).not.toContain('data-fjs-loc')
  })

  // The client puts the root back on before it asks the dev server to open
  // anything; with no root to strip, the absolute path travels as it is.
  it('keeps the whole path when no root is given', async () => {
    const out = await withLoc('<p>hi</p>', { locRoot: undefined })
    expect(out).toContain('data-fjs-loc="/app/web/src/pages/Home.mesa:1:1"')
  })

  // A caller that inserted a line before compiling says where each line came
  // from; the stamp names the FILE's line, which is what the editor opens.
  it('names the line `locLines` maps it to', async () => {
    const out = await withLoc('<script>\n  let injected = 1\n</script>\n<p>hi</p>', { locLines: [1, 1, 2, 3] })
    expect(out).toContain('<p data-fjs-loc="src/pages/Home.mesa:3:1"')
  })

  // A package component's markup carries the package's file only; the anchor
  // is how the inspector gets back to the line that placed it (FJS-3332).
  it('stamps where a component was placed on its anchor, before the call', async () => {
    const src = '<script>\n  import Shell from "./Shell.mesa"\n</script>\n<div>\n  <Shell title="x" />\n</div>'
    const out = await withLoc(src)
    expect(out).toMatch(/(\$\$el\d+)\.__fjsPlaced = "src\/pages\/Home\.mesa:5:3";\s*Shell\(\1, /)
    acorn.parse(out, { ecmaVersion: 'latest', sourceType: 'module' })
    expect(await withLoc(src, { loc: false })).not.toContain('__fjsPlaced')
  })
})

// ── Dev instrumentation (config.dev: true) ───────────────────────────────────

describe('dev instrumentation — compiler output', () => {
  it('passes component name + file to push_component in dev mode', async () => {
    const out = await cxDevMode(`<script>let count = 0</script><p>{count}</p>`)
    expect(out).toContain("push_component('Counter', '")
  })

  it('does NOT pass args to push_component in prod mode', async () => {
    const out = await cx(`<script>let count = 0</script><p>{count}</p>`)
    expect(out).toContain('push_component()')
  })

  it('emits __dev.r() for plain let', async () => {
    const out = await cxDevMode(`<script>let count = 0</script><p>{count}</p>`)
    expect(out).toContain(`__dev?.r($$sig_count, 'count', 'let')`)
  })

  it('emits __dev.r() for export let prop', async () => {
    const out = await cxDevMode(`<script>export let value = 0</script><p>{value}</p>`)
    expect(out).toContain(`__dev?.r($$sig_value, 'value', 'prop')`)
  })

  it('emits __dev.r() for writable derived ($: name = expr)', async () => {
    const out = await cxDevMode(`<script>let items = [1,2]\n$: first = items[0]</script><p>{first}</p>`)
    expect(out).toContain(`__dev?.r($$sig_first, 'first', 'writable-derived')`)
  })

  it('registers a derived const through __devDerived, which a production bundle does not carry', async () => {
    const out = await cxDevMode(`<script>let count = 0\nconst double = count * 2</script><p>{double}</p>`)
    expect(out).toContain(`($$runtime.__devDerived ?? $$runtime.__dev?.r)?.(double, 'double', 'derived')`)
  })

  it('does NOT emit __dev.r() for static const', async () => {
    const out = await cxDevMode(`<script>const MAX = 100</script><p>{MAX}</p>`)
    expect(out).not.toContain(`__dev?.r`)
  })

  it('does NOT emit __dev.r() for var', async () => {
    const out = await cxDevMode(`<script>let price = 10\nvar snap = price</script><p>{price}</p>`)
    expect(out).not.toContain(`__dev?.r(snap`)
  })

  it('emits __dev.r() for async derived const', async () => {
    const out = await cxDevMode(`<script>let id = 1\nconst data = await fetch('/api/' + id)</script><p>{id}</p>`)
    expect(out).toContain(`__dev?.r($$sig_data, 'data', 'async-derived')`)
  })

  it('emits __dev.r() for one-shot async const', async () => {
    const out = await cxDevMode(`<script>const states = await fetch('/states')</script><p>hi</p>`)
    expect(out).toContain(`__dev?.r($$sig_states, 'states', 'async')`)
  })

  it('emits no __dev calls in prod mode', async () => {
    const out = await cx(`<script>let count = 0\nexport let val = 1\nconst d = count * 2</script><p>{count}</p>`)
    expect(out).not.toContain('__dev')
  })
})

describe('dev instrumentation — runtime', () => {
  it('__dev.r() registers signal and associates with current component', async () => {
    const { __dev, track, push_component, pop_component } = await import('../src/runtime.js')
    // Clear between tests
    __dev._signals.clear(); __dev._components.clear(); __dev._log = []

    push_component('TestComp', 'TestComp.mesa')
    const sig = track(42)
    __dev.r(sig, 'count', 'let')
    pop_component()

    expect(__dev._signals.size).toBe(1)
    const [, record] = [...__dev._signals.entries()][0]
    expect(record.name).toBe('count')
    expect(record.kind).toBe('let')
    expect(__dev._components.size).toBe(1)
    const [, comp] = [...__dev._components.entries()][0]
    expect(comp.name).toBe('TestComp')
    expect(comp.signals.has(sig)).toBe(true)
  })

  it('__dev._onUpdate() appends to log and notifies listeners', async () => {
    const { __dev, track, set, push_component, pop_component } = await import('../src/runtime.js')
    __dev._signals.clear(); __dev._components.clear(); __dev._log = []

    const events = []
    __dev.subscribe(e => events.push(e))

    push_component('TestComp2', 'TestComp2.mesa')
    const sig = track(0)
    __dev.r(sig, 'score', 'let')
    pop_component()

    set(sig, 99)

    expect(__dev._log.length).toBe(1)
    expect(__dev._log[0].name).toBe('score')
    expect(__dev._log[0].value).toBe(99)
    expect(events.some(e => e.type === 'update' && e.data.name === 'score')).toBe(true)

    __dev.unsubscribe(_events => {}) // cleanup — ignore; unsubscribing a different ref is a no-op
  })

  it('snapshot() returns current state', async () => {
    const { __dev, track, push_component, pop_component } = await import('../src/runtime.js')
    __dev._signals.clear(); __dev._components.clear(); __dev._log = []

    push_component('Snap', 'Snap.mesa')
    const sig = track('hello')
    __dev.r(sig, 'msg', 'let')
    pop_component()

    const snap = __dev.snapshot()
    expect(snap.components.length).toBeGreaterThan(0)
    expect(snap.signals.some(s => s.name === 'msg')).toBe(true)
    expect(snap.signals.find(s => s.name === 'msg').value).toBe('hello')
  })

  it('__dev has zero overhead when no signals registered (prod path)', async () => {
    const { __dev, track, set } = await import('../src/runtime.js')
    __dev._signals.clear(); __dev._components.clear(); __dev._log = []

    const sig = track(0)
    // No __dev.r() call — simulates prod-compiled component
    set(sig, 1)
    expect(__dev._log.length).toBe(0)
  })
})

describe('top-level await in expressions', () => {
  // A stand-in for fetch the test settles by hand, counting its calls.
  const api = () => {
    const d = deferred(), calls = []
    return { d, calls, imports: { './api.js': { get: (url, opts) => { calls.push(url); return d.promise } } } }
  }

  it('reactive assignment with await wraps in async IIFE', async () => {
    const { d, calls, imports } = api()
    const src = `
<script>
  import { get } from './api.js'
  let data = null
  data = await get('/api').then(r => r.json())
</script>
<div>{data}</div>`
    const out = await cx(src)
    // Should NOT have bare top-level await outside IIFE
    const lines = out.split('\n')
    const bareAwait = lines.find(l => /^\s*\$\$set_\w+\(await/.test(l.trim()) && !l.includes('async'))
    expect(bareAwait).toBeUndefined()
    // the component mounts without waiting, and the write lands when the wait ends
    const app = await run(src, { imports })
    expect(calls).toEqual(['/api'])
    expect(app.find('div').textContent).toBe('')
    d.resolve({ json: () => 'loaded' })
    await settle()
    expect(app.find('div').textContent).toBe('loaded')
    app.destroy()
  })

  it('a const await with no reactive read is one asyncDerived with null deps (FJS-D2062)', async () => {
    const { d, calls, imports } = api()
    const { runtime, calls: made } = counting(['asyncDerived'])
    const app = await run(`
<script>
  import { get } from './api.js'
  const data = await get('/api').then(r => r.json())
  let n = 0
</script>
<div>{$async.data.error ? 'failed' : $async.data.loading ? 'wait' : data}</div><button onclick={() => n++}>{n}</button>`, { imports, runtime })
    expect(made.asyncDerived).toBe(1)
    expect(app.find('div').textContent).toBe('wait')
    d.resolve({ json: () => 'loaded' })
    await settle()
    expect(app.find('div').textContent).toBe('loaded')
    // nothing it reads is reactive, so no later write asks again
    app.click(); await settle()
    expect(calls).toEqual(['/api'])
    expect(app.find('div').textContent).toBe('loaded')
    app.destroy()
  })

  it('non-await assignment is NOT wrapped', async () => {
    const app = await run(`
<script>
  let x = 0
  x = 42
</script>
<div>{x}</div>`)
    expect(app.find('div').textContent).toBe('42')
    app.destroy()
    // an async wrapper would turn this throw into a rejected promise, and the
    // component would mount as if nothing had gone wrong
    const { imports } = logger()
    imports['./bad.js'] = { boom: () => { throw new Error('boom at setup') } }
    const fn = await load(`
<script>
  import { boom } from './bad.js'
  let x = 0
  x = boom()
</script>
<div>{x}</div>`, { imports })
    expect(() => mountLive(fn)).toThrow('boom at setup')
  })
})

describe('compileMd remark/rehype plugins', () => {
  it('remark plugin receives and can transform the AST', async () => {
    // Plugin that adds a class to all headings
    function remarkAddHeadingClass() {
      return (tree) => {
        const visit = (node) => {
          if (node.type === 'heading') {
            node.data = node.data ?? {}
            node.data.hProperties = { ...(node.data.hProperties ?? {}), class: 'custom-heading' }
          }
          ;(node.children ?? []).forEach(visit)
        }
        visit(tree)
      }
    }

    const src = '# Hello World\n\nSome text.'
    const r = await compileSource(src, {
      filename: 'test.md',
      remarkPlugins: [remarkAddHeadingClass],
    })
    expect(r.analysis.errors).toHaveLength(0)
    // The heading carries the class (Mesa appends a scoped hash: class="custom-heading <hash>")
    expect(r.result).toContain('custom-heading')
  })

  it('rehype plugin receives and can transform the HTML AST', async () => {
    // Plugin that wraps all paragraphs in a div
    function rehypeWrapParagraphs() {
      return (tree) => {
        const visit = (node, parent, index) => {
          if (node.tagName === 'p' && parent) {
            const wrapper = { type: 'element', tagName: 'div', properties: { className: ['para-wrap'] }, children: [node] }
            parent.children.splice(index, 1, wrapper)
          }
          ;(node.children ?? []).forEach((c, i) => visit(c, node, i))
        }
        if (tree.children) tree.children.forEach((c, i) => visit(c, tree, i))
      }
    }

    const src = 'Hello paragraph.'
    const r = await compileSource(src, {
      filename: 'test.md',
      rehypePlugins: [rehypeWrapParagraphs],
    })
    expect(r.analysis.errors).toHaveLength(0)
    expect(r.result).toContain('para-wrap')
  })

  it('plugin with options array form [plugin, opts]', async () => {
    function remarkSetMeta(opts = {}) {
      return (tree, file) => {
        file.data = file.data ?? {}
        file.data.testMeta = opts.value ?? 'default'
      }
    }

    const src = 'Some content.'
    // Should not throw — options are passed through
    const r = await compileSource(src, {
      filename: 'test.md',
      remarkPlugins: [[remarkSetMeta, { value: 'hello' }]],
    })
    expect(r.analysis.errors).toHaveLength(0)
  })

  it('a plugin is given the path of the file being compiled (FJS-1502)', async () => {
    const seen = []
    const remarkSeePath = () => (tree, file) => { seen.push(['remark', file.path]) }
    const rehypeSeePath = () => (tree, file) => { seen.push(['rehype', file.path]) }

    const r = await compileSource('Some content.', {
      filename: 'content/pages/index.md',
      remarkPlugins: [remarkSeePath],
      rehypePlugins: [rehypeSeePath],
    })
    expect(r.analysis.errors).toHaveLength(0)
    expect(seen).toEqual([
      ['remark', 'content/pages/index.md'],
      ['rehype', 'content/pages/index.md'],
    ])
  })

  it('no plugins uses default processor (no regression)', async () => {
    const src = '# Title\n\nParagraph with **bold**.'
    const r = await compileSource(src, { filename: 'test.md' })
    expect(r.analysis.errors).toHaveLength(0)
    expect(r.result).toContain('Title')
  })
})

describe('markdown code fences — highlighting comes from @frontierjs/toolbelt', () => {
  // compiler-md decodes the fence body before calling glow(), because rehype
  // has already HTML-encoded it. That is only safe while glow encodes what it
  // emits: mesa ran a fork that encoded per token, in elem(), and a token
  // matching more than one character therefore reached the page raw.

  it('an HTML comment in a fence never reaches the page as markup', async () => {
    const src = ['```html', '<!-- not a real comment -->', '```'].join('\n')
    const r = await compileSource(src, { filename: 'test.md' })
    expect(r.analysis.errors).toHaveLength(0)
    expect(r.result).not.toContain('<!-- not a real comment -->')
  })

  it('a `<` or `&` in a fence reaches the reader as itself', async () => {
    // rehype writes `<` as `&#x3C;` and `&` as `&#x26;`. The decode table used
    // to know neither, so both survived into glow, which tokenized `&`, `#` and
    // `;` as three separate punctuation tokens in three <i> elements — which is
    // also why no browser could put them back together (FJS-261).
    const r = await compileSource(['```html', '<div>x</div>', '```'].join('\n'), { filename: 'test.md' })
    expect(r.result).not.toContain('x3C')
    expect(r.result).toContain('<strong>&lt;div&gt;</strong>')

    const amp = await compileSource(['```js', 'const a = b && c', '```'].join('\n'), { filename: 'test.md' })
    expect(amp.result).not.toContain('x26')
    expect(amp.result).toContain('b &amp;&amp; c')
  })

  it('a fence that literally writes an entity keeps it written', async () => {
    // The half a chain of replaces cannot get right: `&lt;` in the source
    // arrives as `&#x26;lt;`, and decoding numeric-then-named turns it into a
    // `<` the author never typed. One pass cannot decode its own output.
    const r = await compileSource(['```html', '&lt;b&gt;', '```'].join('\n'), { filename: 'test.md' })
    expect(r.result).toContain('<label>&amp;lt;</label>b<label>&amp;gt;</label>')
  })

  it('a comment opening mid-line does not swallow the code before it', async () => {
    const src = ['```js', 'const a = 1 /* trailing */', '```'].join('\n')
    const r = await compileSource(src, { filename: 'test.md' })
    expect(r.analysis.errors).toHaveLength(0)
    // The fork had no isTrailingComment(), so `/*` started a block and the whole
    // line came back as one <sup> — a live line reading as a dead one. Asserting
    // the text survives is not enough (it survived inside the comment too): the
    // keyword before the comment has to still be a keyword.
    expect(r.result).toContain('<strong>const</strong>')
    expect(r.result).toContain('<sup>/* trailing */</sup>')
  })

  it('braces inside a highlighted fence are still escaped for Mesa', async () => {
    const src = ['```js', 'const o = { a: 1 }', '```'].join('\n')
    const r = await compileSource(src, { filename: 'test.md' })
    expect(r.analysis.errors).toHaveLength(0)
    expect(r.result).toContain('&#123;')
    expect(r.result).toContain('&#125;')
  })
})

describe('compileSource — the extension decides the language', () => {
  // A `---` block is how every Sierra route states its title and render mode.
  // compileSource used to route ANY source starting with `---` to the Markdown
  // compiler, whatever its extension, so most route files in existence were
  // compiled as Markdown by whoever handed the compiler the raw file. Markdown
  // escapes what it does not recognize: a component call with props came out as
  // a PARAGRAPH OF ESCAPED TEXT with the props stringified into it, silently,
  // while a bare `<LiveStock />` beside it compiled as a component.
  //
  // Only callers reading a file off disk were affected — Sierra's Vite path
  // strips frontmatter before calling compile() — so dev was right and the
  // static build was wrong, for the same file.
  const routeSrc = `---
title: Catalog
render: static
---
<script>
  import CatalogList from './CatalogList.mesa'
  export let data = null
</script>
<div class="container">
  <h1>Catalog</h1>

  <CatalogList client:load products={data?.products ?? []} />
</div>`

  it('compiles a .mesa route with frontmatter as Mesa, not Markdown', async () => {
    const r = await compileSource(routeSrc, { filename: '/routes/index.mesa', islands: true })
    expect(r.result).toMatch(/island\(\s*[^,]+,\s*CatalogList/)
    expect(r.result).not.toMatch(/&#x3C;CatalogList|&lt;CatalogList/)
    expect(r.islands).toEqual([
      { component: 'CatalogList', directive: 'load', specifier: './CatalogList.mesa' },
    ])
  })

  it('lists an island inside {#if}, {:else} and {#each}, which a bundle otherwise never mounts', async () => {
    const src = `<script>
  import B from './B.mesa'
  import C from './C.mesa'
  import D from './D.mesa'
  let x = true
</script>
{#if x}<B client:idle />{:else}<C client:load />{/if}
{#each [1] as i}<D client:visible />{/each}`
    const r = await compileSource(src, { filename: '/routes/index.mesa', islands: true })
    expect(r.islands.map((i) => i.component).sort()).toEqual(['B', 'C', 'D'])
  })

  it('does not render the frontmatter block as page text', async () => {
    const r = await compileSource(routeSrc, { filename: '/routes/index.mesa' })
    expect(r.result).not.toContain('title: Catalog')
    expect(r.result).not.toContain('render: static')
  })

  it('exposes what the block declared as ctx.frontmatter', async () => {
    const r = await compileSource(routeSrc, { filename: '/routes/index.mesa' })
    expect(r.frontmatter).toEqual({ title: 'Catalog', render: 'static' })
  })

  it('leaves ctx.frontmatter undefined when there is no block', async () => {
    const r = await compileSource(`<p>hi</p>`, { filename: '/routes/plain.mesa' })
    expect(r.frontmatter).toBeUndefined()
  })

  it('keeps line numbers pointing at the line the author wrote', async () => {
    // The block is replaced by blank lines, not deleted, so a diagnostic on the
    // <script> below still names its real line.
    const src = `---\na: 1\nb: 2\n---\n<script>\n  let x = 1\n</script>\n<p>{x}</p>`
    const r = await compileSource(src, { filename: '/routes/lines.mesa' })
    expect(r.source.split('\n').length).toBe(src.split('\n').length)
  })

  it('still routes a .md file to the Markdown compiler', async () => {
    const r = await compileSource(`---\ntitle: Post\n---\n\n# {title}\n\n**bold**`, { filename: '/pages/post.md' })
    expect(r.frontmatter).toEqual({ title: 'Post' })
    expect(r.result).toContain('strong')
  })
})

describe('a comment inside a tag (FJS-330)', () => {
  // `<button id="a" <!-- note --> data-n={n}>` used to emit the comment
  // verbatim into the template, where the `>` that ends `-->` read as the end
  // of the tag: the element closed early and every attribute after it became a
  // text node. No error, no warning, and the emitted JS still parsed, so
  // nothing anywhere said the attributes had not applied.
  const tpl = (r) => r.result.match(/template\(`(.*?)`/s)?.[1] ?? ''

  it('drops the comment and keeps the attributes after it', async () => {
    const r = await compileSource(`<button id="a" <!-- why --> aria-label="hi">x</button>`, { filename: 'a.mesa' })
    expect(tpl(r)).toBe('<button id="a" aria-label="hi">x</button>')
  })

  it('keeps a reactive attribute that follows one', async () => {
    const r = await compileSource(
      `<script>\n  let n = 1\n</script>\n<button <!-- why --> data-n={n}>x</button>`,
      { filename: 'b.mesa' })
    expect(r.result).toMatch(/set_attribute\([\w$]+, 'data-n'/)
    expect(tpl(r)).not.toContain('<!--')
  })

  it('handles one before the first attribute, several, and one at the end', async () => {
    expect(tpl(await compileSource(`<button <!--a--> id="1">x</button>`, { filename: 'c.mesa' })))
      .toBe('<button id="1">x</button>')
    expect(tpl(await compileSource(`<button <!--a--> id="1" <!--b--> title="t">x</button>`, { filename: 'd.mesa' })))
      .toBe('<button id="1" title="t">x</button>')
    expect(tpl(await compileSource(`<button id="1" <!--a-->>x</button>`, { filename: 'e.mesa' })))
      .toBe('<button id="1">x</button>')
  })

  it('leaves `<!--` inside an attribute VALUE alone', async () => {
    // The value is read as a string before the loop can see it, and it must
    // stay that way — this is content, not markup.
    const r = await compileSource(`<button title="<!-- not a comment -->" id="a">x</button>`, { filename: 'f.mesa' })
    expect(tpl(r)).toContain('title="<!-- not a comment -->"')
  })

  it('refuses an unterminated one by name rather than eating the rest of the file', async () => {
    await expect(compileSource(`<button id="a" <!-- never closed >x</button>`, { filename: 'g.mesa' }))
      .rejects.toThrow(/Unterminated comment inside a tag/)
  })
})
