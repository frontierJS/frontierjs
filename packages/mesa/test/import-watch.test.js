// import-watch.test.js
//
// An imported path is inert until a `$:` in some mounted component watches it,
// and then live for every reader on the page (VISION RULE 44, `FJS-D2391`).
// What this file pins, in three parts:
//
//   * `$: store, () => f()` — a whole imported object as a handler's dep —
//     registered no watch, so the handler never ran again (`FJS-1339`).
//   * What RULE 47 actually does across components, measured rather than
//     described: VISION states these as facts, and they fail here first.
//   * The reads nothing watches, listed on `analysis.armedElsewhere` and handed to
//     devtools by a dev build (`FJS-1340`).

import { describe, it, expect, beforeEach } from 'vitest'
import { parse } from 'acorn'
import { compileSource } from '../src/compiler.js'
import * as runtime from '../src/runtime.js'

const tick = () => new Promise((r) => setTimeout(r, 0))

// Compiles with `./store.js` resolved to the object handed in, the way an ESM
// import would share one module instance between components.
async function comp(src, store, opts = {}) {
  const ctx = await compileSource(src, { filename: `/C${Math.random()}.mesa`, dev: false, css: false, ...opts })
  let code = ctx.result.replace(/^import \{ ([^}]+) \} from '\.\/store\.js';$/m, 'const { $1 } = __store;')
  code = code.replace(/^import\s+.+?from\s+'[^']+';$/gm, '').trim()
  code = code.replace(/^export default\s+/m, 'const __c = ') + '\nreturn __c'
  return { ctx, Comp: new Function('$$runtime', '__store', code)(runtime, store) }
}

function place(Comp) {
  const a = document.createElement('span')
  document.body.appendChild(a)
  return runtime.mount(a, Comp, {})
}

const text = (sel) => [...document.querySelectorAll(sel)].map((e) => e.textContent).join()

beforeEach(() => { document.body.innerHTML = '' })

describe('a whole imported object as a handler dep', () => {
  it('runs the handler when the object is written through its proxy', async () => {
    const store = { s: { n: 0 }, t: { n: 0 } }
    const log = []
    globalThis.__log = log
    const { Comp } = await comp(`<script>
  import { s, t } from './store.js'
  $: s, () => __log.push('s')
  $: (s, t), () => __log.push('st')
  const d = s.n * 2
</script>
<b class="d">{d}</b>`, store)
    place(Comp)
    await tick()
    runtime.watchProxy(store.s).n = 1
    runtime.flushSync(); await tick()
    expect(log).toEqual(['s', 'st'])
    expect(text('.d')).toBe('2')
    runtime.watchProxy(store.t).n = 1
    runtime.flushSync(); await tick()
    expect(log).toEqual(['s', 'st', 'st'])
  })
})

describe('RULE 47, measured', () => {
  const WATCHER = `<script>\n  import { s } from './store.js'\n  $: s\n</script>\n<i class="w">{s.count}</i>`
  const NONE    = `<script>\n  import { s } from './store.js'\n</script>\n<b class="r">{s.count}</b>`
  const OTHER   = `<script>\n  import { s } from './store.js'\n  $: s.other\n</script>\n<b class="r">{s.count}</b>`

  async function run(reader, order) {
    const store = { s: { count: 0, other: 0 } }
    const W = (await comp(WATCHER, store)).Comp
    const R = (await comp(reader, store)).Comp
    let w
    if (order === 'reader-first') { place(R); await tick(); w = place(W) }
    else { w = place(W); await tick(); place(R) }
    await tick()
    if (order === 'watcher-gone') { w.destroy(); await tick() }
    runtime.watchProxy(store.s).count = 1
    runtime.flushSync(); await tick()
    return text('.r')
  }

  // FJS-D2391: a `$:` anywhere on the page arms the path for every reader, so
  // mount order is no input and the declaring component leaving keeps it armed.
  it('follows a path any mounted component watches, in any mount order', async () => {
    for (const reader of [NONE, OTHER]) {
      for (const order of ['watcher-first', 'reader-first', 'watcher-gone']) {
        document.body.innerHTML = ''
        expect(await run(reader, order), `${reader === NONE ? 'NONE' : 'OTHER'} ${order}`).toBe('1')
      }
    }
  })

  it('is inert when no component watches the path, and a write wakes nothing', async () => {
    for (const reader of [NONE, OTHER]) {
      document.body.innerHTML = ''
      const store = { s: { count: 0, other: 0 } }
      place((await comp(reader, store)).Comp)
      await tick()
      runtime.watchProxy(store.s).count = 1
      runtime.flushSync(); await tick()
      expect(text('.r')).toBe('0')
    }
  })

  // A read inside a tag is a read like any other. One the compiler does not
  // count leaves the import with no proxy when nothing else in the file names
  // it, and the tag then holds its first value whoever watches (`FJS-4792`).
  it('follows it from inside {@const}, {@html} and a {@render} argument', async () => {
    const TAGS = {
      const:  `<script>\n  import { s } from './store.js'\n  let on = true\n</script>\n{#if on}{@const c = s.count}<b class="r">{c}</b>{/if}`,
      html:   `<script>\n  import { s } from './store.js'\n</script>\n<b class="r">{@html s.count}</b>`,
      render: `<script>\n  import { s } from './store.js'\n</script>\n{#snippet row(x)}<b class="r">{x}</b>{/snippet}{@render row(s.count)}`,
    }
    for (const [tag, reader] of Object.entries(TAGS)) {
      for (const order of ['watcher-first', 'reader-first']) {
        document.body.innerHTML = ''
        expect(await run(reader, order), `${tag} ${order}`).toBe('1')
      }
    }
  })

  // Dev only reports: the reader's own source names no watch, so the update
  // has to say whose `$:` it rode on.
  it('names the component whose `$:` armed the path as the cause, in a dev build', async () => {
    const store = { s: { count: 0, other: 0 } }
    const ctx = await compileSource(WATCHER, { filename: '/Watcher.mesa', dev: true, css: false })
    let code = ctx.result.replace(/^import \{ ([^}]+) \} from '\.\/store\.js';$/m, 'const { $1 } = __store;')
    code = code.replace(/^import\s+.+?from\s+'[^']+';$/gm, '').trim()
    code = code.replace(/^export default\s+/m, 'const __c = ') + '\nreturn __c'
    const W = new Function('$$runtime', '__store', code)(runtime, store)
    place((await comp(NONE, store)).Comp)
    await tick()
    place(W)
    await tick()
    runtime.watchProxy(store.s).count = 1
    runtime.flushSync(); await tick()
    expect(text('.r')).toBe('1')
    const entry = runtime.__dev._log.filter((e) => e.kind === 'watch').at(-1)
    expect(entry).toMatchObject({ name: 's', armedBy: 'Watcher' })
    expect(entry.woke.length).toBeGreaterThan(0)
  })
})

describe('imported reads nothing here watches', () => {
  const SCRATCH = `<script>
  import { stateObject, statePrimitive } from './store.js'
  import Child from './Child.mesa'
  import { fmt, lib } from 'some-lib'
  const doubled = stateObject.count * 2
  const doubledWrong = statePrimitive * 2
  const onPick = () => stateObject.count
  var snap = stateObject.count
</script>
<h1>{doubled} {stateObject.count} {fmt(snap)} {lib.go(1)}</h1>
<button onclick={stateObject.reset}>x</button>
<Child />`

  const reads = async (src, opts) =>
    (await compileSource(src, { filename: '/S.mesa', dev: false, css: false, ...opts })).analysis.armedElsewhere ?? []

  it('lists a template read and a const built from one', async () => {
    expect(await reads(SCRATCH)).toEqual([
      { path: 'stateObject.count', where: 'template',      from: './store.js', watchedHere: false },
      { path: 'stateObject.count', where: 'const doubled', from: './store.js', watchedHere: false },
    ])
  })

  it('leaves out a call, a handler, a function const, a var and a bare primitive', async () => {
    const paths = (await reads(SCRATCH)).map((r) => `${r.where}:${r.path}`)
    for (const not of ['stateObject.reset', 'lib.go', 'fmt', 'const onPick', 'var snap', 'statePrimitive'])
      expect(paths.join(' ')).not.toContain(not)
  })

  // `page.pathname.startsWith('/x')` reads `page.pathname`; dropping the path
  // with its method let a needed watch be deleted with nothing said (`FJS-4792`).
  it('lists what a method is called on, and nothing for a method on the import itself', async () => {
    const src = `<script>
  import { s } from './store.js'
  const short = s.name.slice(0, 3)
</script>
<p>{s.path.startsWith('/a') ? 1 : 2} {s.fmt('x')} {short}</p>`
    expect(await reads(src)).toEqual([
      { path: 's.path', where: 'template',    from: './store.js', watchedHere: false },
      { path: 's.name', where: 'const short', from: './store.js', watchedHere: false },
    ])
  })

  it('lists a read inside {@const}, {@html} and a {@render} argument', async () => {
    const src = `<script>
  import { s } from './store.js'
  let on = true
</script>
{#snippet row(x, y)}<i>{x}{y}</i>{/snippet}
{#if on}{@const { a, b = 1 } = s.pair}{@const t = s.type}<p>{a}{b}{t}</p>{/if}
<div>{@html s.body}</div>
{@render row(s.first, s.second)}`
    expect((await reads(src)).map((r) => r.path)).toEqual(['s.pair', 's.type', 's.body', 's.first', 's.second'])
  })

  it('counts a handler dep as a watch, so a covered read is neither listed nor warned', async () => {
    const src = `<script>
  import { s } from './store.js'
  $: s.count, () => {}
</script>
<p>{s.count} {s.other}</p>`
    const ctx = await compileSource(src, { filename: '/S.mesa', dev: false, css: false, externalReactivityHints: 'strict', warning: () => {} })
    expect(ctx.analysis.armedElsewhere).toEqual([{ path: 's.other', where: 'template', from: './store.js', watchedHere: true }])
    const warned = ctx.analysis.warnings.filter((w) => /watch covers it/.test(w))
    expect(warned).toHaveLength(1)
    expect(warned[0]).toMatch(/'s\.other'/)
  })

  // A static build holds these back for a component no published script
  // contains, so it must be able to tell them from every other warning without
  // reading their wording (FJS-D629).
  it('lists each reactivity hint on analysis.reactivityHints, and nothing else', async () => {
    const ctx = await compileSource(`<script>
  import { s } from './store.js'
  import Card from './Card.mesa'
  let x = true
</script>
<p>{s.a}</p>
<Card>{#if x}<span slot="a">a</span>text{/if}</Card>`, { filename: '/S.mesa', dev: false, css: false, externalReactivityHints: 'strict', warning: () => {} })
    const hints = ctx.analysis.warnings.filter((w) => /watch covers it/.test(w))
    expect(hints).toHaveLength(1)
    expect(ctx.analysis.reactivityHints).toEqual(hints)
  })

  // FJS-D2520: a hint the <script> half raised printed as a warning and was
  // missing from the list, so the compile check passed it.
  it('lists a hint the <script> half raises, and not the timer warning beside it', async () => {
    const ctx = await compileSource(`<script>
  let n = 0
  function total() { return n * 2 }
  const twice = total()
  $: console.log(total())
  setTimeout(() => { n = 1 }, 10)
</script>
<p>{twice}</p>
<button onclick={() => n++}>+</button>`, { filename: '/S.mesa', dev: false, css: false, externalReactivityHints: 'strict', warning: () => {} })
    expect(ctx.analysis.errors).toEqual([])
    const hints = ctx.analysis.warnings.filter((w) => /a function's body is not tracked/.test(w))
    expect(hints).toHaveLength(2)
    expect(ctx.analysis.reactivityHints).toEqual(hints)
    expect(ctx.analysis.warnings.some((w) => /setTimeout\(\) is called/.test(w))).toBe(true)
    expect(() => parse(ctx.result, { ecmaVersion: 'latest', sourceType: 'module' })).not.toThrow()
  })

  // FJS-D2520: a gate counts a reactivity warning from a named list, never by
  // its wording, so each one the compiler raises has to land on that list.
  it.each([
    ['a $: that writes what it reads', `<script>
  let n = 0
  let total = 0
  $: { total = total + n }
</script>
<p>{total}</p>
<button onclick={() => n++}>+</button>`, /writes 'total', which it also reads/],
    ['a const nothing reads', `<script>
  let n = 0
  const log = console.log('n is', n)
</script>
<button onclick={() => n++}>{n}</button>`, /'log' never runs/],
    ['a template read missing from externalSignals', `<script>
  import { a, b } from './store.js'
</script>
<p>{a} {b}</p>`, /'b' is read in the template but is not declared in externalSignals/],
  ])('lists %s on reactivityWarnings', async (_, src, said) => {
    const ctx = await compileSource(src, { filename: '/W.mesa', dev: false, css: false, externalSignals: { './store.js': ['a'] }, warning: () => {} })
    expect(ctx.analysis.errors).toEqual([])
    expect(ctx.analysis.reactivityWarnings).toHaveLength(1)
    expect(ctx.analysis.reactivityWarnings[0]).toMatch(said)
    expect(ctx.analysis.warnings).toContain(ctx.analysis.reactivityWarnings[0])
    expect(() => parse(ctx.result, { ecmaVersion: 'latest', sourceType: 'module' })).not.toThrow()
  })

  it('leaves the timer warning off reactivityWarnings', async () => {
    const ctx = await compileSource(`<script>
  let n = 0
  setTimeout(() => { n = 1 }, 10)
</script>
<p>{n}</p>`, { filename: '/T.mesa', dev: false, css: false, warning: () => {} })
    expect(ctx.analysis.warnings.some((w) => /setTimeout\(\) is called/.test(w))).toBe(true)
    expect(ctx.analysis.reactivityWarnings ?? []).toEqual([])
    expect(() => parse(ctx.result, { ecmaVersion: 'latest', sourceType: 'module' })).not.toThrow()
  })

  it('names the const in the strict warning when only a const reads it', async () => {
    const ctx = await compileSource(`<script>
  import { s } from './store.js'
  const d = s.n * 2
</script>
<p>{d}</p>`, { filename: '/S.mesa', dev: false, css: false, externalReactivityHints: 'strict', warning: () => {} })
    expect(ctx.analysis.warnings.join('\n')).toMatch(/'s\.n' is read by 'const d' but no '\$: s\.n' watch covers it/)
  })

  // `var` is the stated snapshot, so a destructure spelled with it is as silent
  // as `var x = s.n`; the synthetic temp a call-initialized pattern is bound to
  // must not read as a `const` the author wrote (FJS-2794).
  it('is silent for a `var` destructure of a call over an import, as for `var x = s.n`', async () => {
    const opts = { filename: '/S.mesa', dev: false, css: false, externalReactivityHints: 'strict', warning: () => {} }
    const warned = async (decl) => (await compileSource(`<script>
  import { s } from './store.js'
  ${decl}
  function f(q) { return { a: q, b: 1 } }
</script>
<p>{a}{b}</p>`, opts)).analysis.warnings.join('\n')
    expect(await warned('var { a, b } = f(s.n)')).not.toMatch(/watch covers it/)
    expect(await warned('var [a, b] = f(s.n)')).not.toMatch(/watch covers it/)
    expect(await warned('const { a, b } = f(s.n)')).toMatch(/'s\.n' is read by 'const \$\$pattern_\d+'/)
  })

  // A leaf route's `const id = page.params.id` is fixed for the component's
  // life (a param change remounts it), so `var` is the answer, not a watch
  // (FJS-2795).
  it('offers `var` beside the watch when a const is what reads the import', async () => {
    const opts = { filename: '/S.mesa', dev: false, css: false, externalReactivityHints: 'strict', warning: () => {} }
    const viaConst = await compileSource(`<script>
  import { s } from './store.js'
  const d = s.n * 2
</script>
<p>{d}</p>`, opts)
    expect(viaConst.analysis.warnings.join('\n')).toMatch(/Add '\$: s\.n'.* or read it once in a `var`/)
    const viaTemplate = await compileSource(`<script>
  import { s } from './store.js'
</script>
<p>{s.n}</p>`, opts)
    // An imported data module read in the template is the same fixed value,
    // and a watch on a path nothing writes is the wrong advice (FJS-4178).
    expect(viaTemplate.analysis.warnings.join('\n')).toMatch(/Add '\$: s\.n'.* or read it once into a `var` and render that/)
    const viaDerivation = await compileSource(`<script>
  import { s } from './store.js'
  $: d = s.n
</script>
<p>{d}</p>`, opts)
    expect(viaDerivation.analysis.warnings.join('\n')).not.toContain('`var`')
  })

  // Svelte's spelling of a reactive read compiles to a derivation over the raw
  // import, so it never re-runs — the ksite shell layout kept the first page's
  // meta across every client navigation, and this was the one site unwarned.
  it('names a `$: x =` derivation in the strict warning, and a watch silences it', async () => {
    const opts = { filename: '/S.mesa', dev: false, css: false, externalReactivityHints: 'strict', warning: () => {} }
    const bare = await compileSource(`<script>
  import { page } from './router.js'
  $: meta = page.meta
</script>
<p>{meta}</p>`, opts)
    expect(bare.analysis.warnings.join('\n')).toMatch(/'page\.meta' is read by '\$: meta =' but no '\$: page\.meta' watch covers it/)
    expect(bare.analysis.armedElsewhere).toEqual([{ path: 'page.meta', where: '$: meta =', from: './router.js', watchedHere: false }])
    const watched = await compileSource(`<script>
  import { page } from './router.js'
  $: page.meta
  $: meta = page.meta
</script>
<p>{meta}</p>`, opts)
    expect(watched.analysis.warnings.filter((w) => /watch covers it/.test(w))).toEqual([])
    expect(watched.result).toContain('createWritableSignal(() => { $$proxy_page?.meta; return $$runtime.untrack(() => ($$proxy_page.meta)); })')
  })

  it('hands the list to devtools in a dev build, and emits nothing extra otherwise', async () => {
    const dev = await compileSource(SCRATCH, { filename: '/S.mesa', dev: true, css: false })
    expect(dev.result).toMatch(/push_component\('S', '\/S\.mesa', \[\{"path":"stateObject\.count","where":"template","watchedHere":false\}/)
    const prod = await compileSource(SCRATCH, { filename: '/S.mesa', dev: false, css: false })
    expect(prod.result).toMatch(/push_component\(\);/)
    const clean = await compileSource(`<script>\n  let n = 0\n</script>\n<p>{n}</p>`, { filename: '/K.mesa', dev: true, css: false })
    expect(clean.result).toMatch(/push_component\('K', '\/K\.mesa'\);/)
  })

  it('reaches the component record devtools reads', async () => {
    const store = { stateObject: { count: 1 }, statePrimitive: 1 }
    const { Comp } = await comp(`<script>
  import { stateObject } from './store.js'
</script>
<p>{stateObject.count}</p>`, store, { dev: true })
    place(Comp)
    const recs = [...runtime.__dev._components.values()]
    expect(recs.at(-1).statics).toEqual([{ path: 'stateObject.count', where: 'template', watchedHere: false }])
  })
})

// A `const` over an imported path is derived by the rule alone, so the old
// closure never marked a function `const` naming it, and that one was emitted
// raw: `ring.top` read off the memo handle was undefined, and Haven's upstairs
// notes all fell in the chandelier's ring and drew blank.
describe('a function const naming a const derived over an import', () => {
  it('reads the derived value, not the handle', async () => {
    const src = `<script>
  import { s } from './store.js'
  const ring = { top: s.count }
  const over = (x) => x > ring.top
</script>
<p class="r">{[0, 1, 2].filter(over).length}</p>`
    const { ctx, Comp } = await comp(src, { s: { count: 0 } })
    expect(ctx.result).toContain('$$runtime.get(ring).top')
    place(Comp)
    await tick()
    expect(text('.r')).toBe('2')
  })
})
