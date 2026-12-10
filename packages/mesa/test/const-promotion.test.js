/**
 * FJS-D212 — a `const` is derived only when something it names can move.
 *
 * `reactiveSet` was every top-level binding whose `kind !== 'var'`, so a `const`
 * over static `const`s was promoted to `trackDerived` too. The cost is not the
 * wasted memo: promotion makes the initializer LAZY, so
 * `const handle = subscribe(id)` never subscribed when nothing read `handle`.
 * That side effect is the headline case here and it is asserted at runtime,
 * because emitted text says nothing about whether a call happened.
 */

import { describe, it, expect } from 'vitest'
import { compile } from '../src/compiler.js'
import * as runtime from '../src/runtime.js'

const cx = src => compile(src, { debug: false, css: false }).then(c => c.result)

// Mirrors compiler.test.js's exec helper — a compiled module is a function of
// $$runtime plus whatever it imports.
function execCompiled(code, mock = {}) {
  const importNames = [], importValues = []
  for (const m of code.matchAll(/^import\s+\{([^}]+)\}\s+from\s+'[^']+';$/gm)) {
    m[1].split(',').forEach(spec => {
      const [o, a] = spec.split(/\s+as\s+/)
      importNames.push((a || o).trim())
      importValues.push(mock[o.trim()])
    })
  }
  code = code.replace(/^import\s+.+?from\s+'[^']+';$/gm, '').trim()
  code = code.replace(/^export default\s+/m, 'const __component = ')
  code += '\nreturn __component'
  return new Function('$$runtime', ...importNames, code)(runtime, ...importValues)
}

// Mounted inside a createRoot so registerComponentAnchor finds an owner —
// pushProps is the only lever here that can move a value, since happy-dom has
// no delegation root and a handler-driven write is unobservable.
async function mount(src, mock = {}, props = {}) {
  const ctx = await compile(src, { debug: false, css: false })
  if (ctx.analysis.errors.length) throw new Error(ctx.analysis.errors[0])
  const Component = execCompiled(ctx.result, mock)
  const container = document.createElement('div')
  document.body.appendChild(container)
  const anchor = document.createComment('')
  container.appendChild(anchor)
  runtime.createRoot(() => {
    Component(anchor, props, null)
    runtime.registerComponentAnchor(anchor)
  })
  runtime.flushSync()
  return {
    text: () => container.textContent,
    push(next) { runtime.pushProps(anchor, next); runtime.flushSync() }
  }
}

// ─── the side effect ─────────────────────────────────────────────────────────

describe('a const whose initializer has a side effect (FJS-D212)', () => {
  const src = `<script>
  import { subscribe } from './api'
  const channelId = 'orders'
  const handle = subscribe(channelId)
</script>
<p>hello</p>`

  it('runs the initializer even though nothing reads the const', async () => {
    const calls = []
    await mount(src, { subscribe: id => { calls.push(id); return { id } } })
    expect(calls).toEqual(['orders'])
  })

  it('is emitted as a plain const, not a lazy memo', async () => {
    const out = await cx(src)
    expect(out).toMatch(/const handle = subscribe\(channelId\)/)
    expect(out).not.toMatch(/const handle = \$\$runtime\.trackDerived/)
  })
})

// ─── the transitive closure ──────────────────────────────────────────────────

describe('promotion is transitive over what can move (FJS-D212)', () => {
  const src = `<script>
  export let page = 1
  const a    = 1
  const b    = a
  const c    = b + page
  const rows = 'p' + page
</script>
<p>{c}|{rows}</p>`

  it('leaves a static const chain alone', async () => {
    const out = await cx(src)
    expect(out).toMatch(/const a = 1/)
    expect(out).toMatch(/const b = a/)
    expect(out).not.toMatch(/const a = \$\$runtime\.trackDerived/)
    expect(out).not.toMatch(/const b = \$\$runtime\.trackDerived/)
  })

  it('promotes the const that reaches the let', async () => {
    const out = await cx(src)
    expect(out).toMatch(/const c = \$\$runtime\.trackDerived/)
  })

  it('a promoted const still recomputes when the let moves', async () => {
    const m = await mount(src)
    expect(m.text()).toBe('2|p1')
    m.push({ page: 5 })
    expect(m.text()).toBe('6|p5')
  })
})

// ─── the roots that can move ─────────────────────────────────────────────────

describe('every movable root promotes a const that names it (FJS-D212)', () => {
  it('a mutable prop does', async () => {
    const out = await cx(`<script>
  export let n = 1
  const doubled = n * 2
</script>
<p>{doubled}</p>`)
    expect(out).toMatch(/const doubled = \$\$runtime\.trackDerived/)
  })

  // export const is a signal too (FJS-D209) — the parent can push a later value,
  // so a const over it is not frozen at mount.
  it('a read-only prop does', async () => {
    const out = await cx(`<script>
  export const n = 1
  const doubled = n * 2
</script>
<p>{doubled}</p>`)
    expect(out).toMatch(/const doubled = \$\$runtime\.trackDerived/)
  })

  it('a watched import does', async () => {
    const out = await cx(`<script>
  import { theme } from './theme'
  const mode = theme.mode
  $: theme.mode
</script>
<p>{mode}</p>`)
    expect(out).toMatch(/const mode = \$\$runtime\.trackDerived/)
  })

  it('an awaited const does', async () => {
    const out = await cx(`<script>
  const data = await load()
  const first = data[0]
</script>
<p>{first}</p>`)
    expect(out).toMatch(/const first = \$\$runtime\.trackDerived/)
  })

  it('an export var does not — it is a snapshot at mount', async () => {
    const out = await cx(`<script>
  export var n = 1
  const doubled = n * 2
</script>
<p>{doubled}</p>`)
    expect(out).not.toMatch(/const doubled = \$\$runtime\.trackDerived/)
  })
})

// ─── building once from a prop ───────────────────────────────────────────────

// An object that owns memory outside the DOM (a three Mesh) made by a const is
// made again per prop change and the old one leaks; a var is how a component
// says build it once (FJS-4175, VISION RULE 13).
describe('a constructor called with a prop (FJS-4175)', () => {
  const made = () => {
    const calls = []
    return { calls, make: opts => { calls.push(opts.color); return { color: opts.color } } }
  }

  it('a const makes a new one on every change to the prop', async () => {
    const m = made()
    const c = await mount(`<script>
  import { make } from './x'
  export let color = 'red'
  const mesh = make({ color })
</script>
<p>{mesh.color}</p>`, { make: m.make }, { color: 'red' })
    c.push({ color: 'blue' })
    expect(m.calls).toEqual(['red', 'blue'])
  })

  it('a var makes it once, and a $: block carries the prop to it', async () => {
    const m = made()
    const c = await mount(`<script>
  import { make } from './x'
  export let color = 'red'
  var mesh = make({ color })
  let shown = ''
  $: { mesh.color = color; shown = mesh.color }
</script>
<p>{shown}</p>`, { make: m.make }, { color: 'red' })
    c.push({ color: 'blue' })
    expect(m.calls).toEqual(['red'])
    expect(c.text()).toBe('blue')
  })
})

// ─── a computed member is a read ─────────────────────────────────────────────

describe('a computed member names a variable (FJS-D212)', () => {
  // collectRefs skipped every MemberExpression `property`, computed included,
  // so `users[userId]` looked like it read only `users`. Blanket const
  // promotion hid it: the memo existed and simply had the wrong dep list.
  const src = `<script>
  export let id = 1
  const users = { 1: 'Alice', 2: 'Bob' }
  const user = users[id]
</script>
<p>{user}</p>`

  it('recomputes when the index moves', async () => {
    const m = await mount(src)
    expect(m.text()).toBe('Alice')
    m.push({ id: 2 })
    expect(m.text()).toBe('Bob')
  })

  it('a non-computed member is still a name, not a ref', async () => {
    const out = await cx(`<script>
  const id = 1
  const obj = { id: 9 }
  const v = obj.id
</script>
<p>{v}</p>`)
    expect(out).not.toMatch(/const v = \$\$runtime\.trackDerived/)
  })
})

/*
 * A call is a boundary (`FJS-D2372`): what a called function reads is not a
 * trigger of the const that calls it. `FJS-1439` derived a const on the
 * strength of a call to a local binding, because the call might read a signal;
 * the rule supersedes it. A const that must move names its trigger, as an
 * argument or as a property read off the handle (`const out = list.rows`).
 */
import { describe as d2, it as i2, expect as e2 } from 'vitest'
import { compileSource as cs2 } from '../src/compiler.js'

const emit = async (script) => (await cs2(
  `<script>\n${script}\n</script><p>{out}</p>`,
  { filename: '/t/T.mesa', dev: false, css: false }
)).result

d2('a const whose initializer calls a local binding', () => {
  i2('is read once: the call names nothing reactive and its body is not tracked', async () => {
    const js = await emit(`const rows = makeGetter()\n  const out = Math.max(0, ...rows().map(x => x))`)
    e2(js).toMatch(/const out = Math\.max\(0, \.\.\.rows\(\)\.map/)
    e2(js).not.toMatch(/const out = \$\$runtime\.trackDerived/)
  })

  // The control, and it is the whole point: an IMPORTED function is not that
  // door — EXTERNAL_REACTIVITY.md already requires outside state to be declared
  // — so this one stays eager and keeps its side effect.
  i2('an imported call over static values stays eager', async () => {
    const js = await emit(`import { subscribe } from './s.js'\n  const id = 'orders'\n  const out = subscribe(id)`)
    e2(js).toMatch(/const out = subscribe\(id\)/)
    e2(js).not.toMatch(/const out = \$\$runtime\.trackDerived/)
  })

  i2('a call-free static const is still eager', async () => {
    const js = await emit(`const base = '/api'\n  const out = base + '/orders'`)
    e2(js).toMatch(/const out = base \+ '\/orders'/)
  })
})

// ─── a derived const nothing runs ────────────────────────────────────────────

describe('a derived const read only in teardown (FJS-1062)', () => {
  const warnings = async (src) =>
    (await compile(src, { debug: false, css: false, warning: () => {} })).analysis.warnings
      .filter((w) => /never runs/.test(w))

  it('warns for the subscription read only in onDestroy', async () => {
    const w = await warnings(`<script>
  import { notes } from './x.js'
  export let id
  let record = null
  const row = notes.record(id)
  const unwatch = row.subscribe(v => record = v)
  $.onDestroy(() => unwatch())
</script>
<p>{record ? record.title : 'loading'}</p>`)
    expect(w).toHaveLength(1)
    expect(w[0]).toMatch(/'unwatch' is read only in teardown/)
    expect(w[0]).toMatch(/var unwatch = /)
  })

  it('warns for one read nowhere, and says so', async () => {
    const w = await warnings(`<script>
  import { subscribe } from './x.js'
  export let channel
  const handle = subscribe(channel)
</script>
<p>{channel}</p>`)
    expect(w).toHaveLength(1)
    expect(w[0]).toMatch(/nothing reads 'handle'/)
  })

  it('is quiet where a read runs it, and where lazy is right', async () => {
    const reads = [
      '<p>{total}</p>',
      '<p style:width="{total}%"></p>',
      '<Box {...total} />',
      '<script>$.onMount(() => console.log(total))</script>',
      '<script>function save() { return total }</script><button onclick={save}>s</button>',
      '<script>$: total, () => {}</script>',
    ]
    for (const r of reads) {
      const [extraScript, markup] = r.startsWith('<script>')
        ? [r.slice(8, r.indexOf('</script>')), r.slice(r.indexOf('</script>') + 9)] : ['', r]
      const w = await warnings(`<script>
  import { sum } from './x.js'
  export let items
  const total = sum(items)
  ${extraScript}
</script>
${markup}`)
      expect(w, r).toEqual([])
    }
  })

  // A comment naming "<style>" above the snippet was read as the stylesheet's
  // opening tag, so the snippet's read was cut with it.
  it('counts a read in a snippet body below a comment that says <style>', async () => {
    const src = (reads) => `<script>
  import { visible } from './x.js'
  export let groups
  const navGroups = visible(groups)
</script>
<!-- The one <style> block below holds the layout. -->
{#snippet navlists()}
  {#each ${reads} as group}<p>{group}</p>{/each}
{/snippet}
<nav>{@render navlists()}</nav>
<style>
  nav { display: flex; }
</style>`
    expect(await warnings(src('navGroups'))).toEqual([])
    const w = await warnings(src('groups'))
    expect(w).toHaveLength(1)
    expect(w[0]).toMatch(/nothing reads 'navGroups'/)
  })

  // FJS-2607: a pattern over a call is bound to a compiler temp, and the temp
  // is read through the names the author wrote.
  it('is quiet for a destructured call whose names are read', async () => {
    for (const pat of ['[a, b]', '{ a, b }']) {
      const w = await warnings(`<script>
  import { pair } from './x.js'
  export let v
  const ${pat} = pair(v)
</script>
<p>{a}</p>`)
      expect(w, pat).toEqual([])
    }
  })

  it('names the author\'s bindings, never the temp, when none is read', async () => {
    const w = await warnings(`<script>
  import { pair } from './x.js'
  export let v
  const [a, b] = pair(v)
</script>
<p>{v}</p>`)
    expect(w).toHaveLength(1)
    expect(w[0]).toMatch(/^'a, b' never runs/)
    expect(w[0]).not.toMatch(/\$\$pattern/)
  })

  it('names the bindings read only in teardown', async () => {
    const w = await warnings(`<script>
  import { pair } from './x.js'
  export let v
  const { off, other } = pair(v)
  $.onDestroy(() => off())
</script>
<p>{v}</p>`)
    expect(w).toHaveLength(1)
    expect(w[0]).toMatch(/read only in teardown/)
    expect(w[0]).not.toMatch(/\$\$pattern/)
  })

  it('the var it points at runs at mount, and its callback writes a let', async () => {
    let listener = null
    const svc = { on: (cb) => { listener = cb; return () => {} } }
    const c = await mount(`<script>
  import { svc } from './x.js'
  let hits = 0
  var off = svc.on(() => { hits = hits + 1 })
  $.onDestroy(() => off())
</script>
<p>{hits}</p>`, { svc })
    expect(listener).toBeTypeOf('function')
    listener(); runtime.flushSync()
    expect(c.text()).toBe('1')
  })
})

// ─── a const that names itself ───────────────────────────────────────────────

describe('a const reached from its own initializer (FJS-1064)', () => {
  it('a call on its own name does not promote it', async () => {
    const out = await cx(`<script>
  import { make } from './x.js'
  const auto = make({ onsaved: (row) => { auto.adopt(row) } })
</script>
<p>{auto.state}</p>`)
    expect(out).toMatch(/const auto = make\(/)
    expect(out).not.toMatch(/trackDerived/)
  })

  it('a callback reaches the value, not the memo, when it is derived for another reason', async () => {
    let fire = null
    const made = { value: 'v1', adopted: 0, adopt() { this.adopted++ } }
    const make = (seed, cb) => { fire = cb; return { ...made, value: seed, adopt: made.adopt.bind(made) } }
    const c = await mount(`<script>
  import { make } from './x.js'
  export let seed = 'a'
  const auto = make(seed, () => auto.adopt())
</script>
<p>{auto.value}</p>`, { make }, { seed: 'a' })
    expect(c.text()).toBe('a')
    expect(() => fire()).not.toThrow()
    expect(made.adopted).toBe(1)
  })

  it('leaves a parameter that shadows the name alone', async () => {
    const out = await cx(`<script>
  import { make } from './x.js'
  export let seed
  const auto = make(seed, (auto) => auto.x)
</script>
<p>{auto}</p>`)
    expect(out).toMatch(/\(auto\) => auto\.x/)
  })

  it('refuses a read before it has a value', async () => {
    const ctx = await compile(`<script>
  export let n
  const a = a.b + n
</script>
<p>{a}</p>`, { debug: false, css: false })
    expect(ctx.analysis.errors.join('\n')).toMatch(/'a' reads itself in its own initializer/)
  })
})

// ─── a const over a member of a call's handle ────────────────────────────────

// `const list = r.tethered()` stays eager (FJS-D212). `const rows = [...list.rows]`
// over it was computed once, so the page sat on "Loading" with its rows present
// (FJS-1969), and a warning named it. Under the rule a property read is tracked,
// so a const over a member of the handle is a live derived and the warning has
// no reason left (step 1.2). An inline call to an import is a call boundary
// whose result has no name to be a root, so a const over it is read once.
// Destructuring at the call is a property read like any other (`FJS-D2378`).
describe('a const reading a member of a call-result handle (FJS-1969)', () => {
  const warned = async (script) =>
    (await compile(`<script>\n${script}\n</script><p>{out}</p>`, { debug: false, css: false, warning: () => {} }))
      .analysis.warnings.filter((w) => /read once/.test(w))

  const script = `import { r } from './r.js'
const list = r.tethered()
const out = [...list.rows]
const busy = list.loading && 'loading'
const current = list.rows[0]`

  it('derives each const that reads through the handle, and warns for none', async () => {
    expect(await warned(script)).toEqual([])
    const js = await cx(`<script>\n${script}\n</script><p>{out}</p>`)
    expect(js).toMatch(/const list = r\.tethered\(\)/)
    expect(js).toMatch(/const out = \$\$runtime\.trackDerived/)
    expect(js).toMatch(/const busy = \$\$runtime\.trackDerived/)
    expect(js).toMatch(/const current = \$\$runtime\.trackDerived/)
  })

  it('is quiet where the read follows the handle', async () => {
    expect(await warned(`import { r } from './r.js'
const list = r.tethered()
$: out = list.rows
const sorted = () => [...list.rows]`)).toEqual([])
  })

  it('is quiet over a handle that is itself derived, since the const promotes with it', async () => {
    expect(await warned(`import { r } from './r.js'
export let id
const list = r.tethered({ where: { id } })
const out = list.rows`)).toEqual([])
  })

  it('is quiet for a destructure at the call — the snapshot spelled on purpose', async () => {
    expect(await warned(`import { load } from './c.js'
const { port: out } = load()`)).toEqual([])
  })

  // FJS-4284: the handle never named, so there was no local to look through.
  it('reads a member of an inline call to an import once, without the FJS-1969 warning', async () => {
    const script = `import { r } from './r.js'
const out = r.tethered().rows.filter((x) => x.on)
const busy = (await r.record(1)).value
const n = r.tethered().rows.filter((x) => x.on).length`
    expect(await warned(script)).toEqual([])
    const js = await cx(`<script>\n${script}\n</script><p>{out}</p>`)
    expect(js).toMatch(/const out = r\.tethered\(\)\.rows\.filter/)
    expect(js).toMatch(/const n = r\.tethered\(\)\.rows\.filter/)
    expect(js).not.toMatch(/trackDerived/)
  })

  it('is quiet for an inline call to a global or a method of a local', async () => {
    expect(await warned(`const cfg = { a: 1 }
const title = 'a b'
const out = Object.keys(cfg).length
const host = new URL('https://x.test').host
const words = title.split(' ').length`)).toEqual([])
  })

  it('is quiet for a call through the handle, which is already derived', async () => {
    expect(await warned(`import { r } from './r.js'
const list = r.tethered()
const out = list.more()`)).toEqual([])
    expect(await warned(`import { r } from './r.js'
const list = r.tethered()
const out = String(list)`)).toEqual([])
  })
})

// ─── a `$:` assignment over a const declared below it ────────────────────────

// `$: doubled = twice(n)` computes where it is written, so `const twice` below
// it is in its TDZ and the page died with "Cannot access 'twice' before
// initialization" (FJS-1679). Svelte hoists every `$:` to run after the whole
// script; mesa keeps source order and names the line instead.
describe('FJS-1679: a $: assignment reading a later const', () => {
  const errorsOf = async (script) =>
    (await compile(`<script>\n${script}\n</script><p>{doubled}</p>`, { debug: false, css: false })).analysis.errors.join('\n')

  it('names the $: line and the const, with the fix', async () => {
    const e = await errorsOf(`export let n = 2
$: doubled = twice(n)
const twice = (x) => x * 2`)
    expect(e).toMatch(/'\$: doubled = \.\.\.' reads 'twice', which is declared below it/)
    expect(e).toMatch(/function declaration/)
  })

  it('follows a callback handed to a call, which runs at once', async () => {
    const e = await errorsOf(`export let n = 2
$: doubled = [1].map((x) => k + x)
const k = 5`)
    expect(e).toMatch(/reads 'k'/)
  })

  it.each([
    ['a const above it', `export let n = 2\nconst twice = (x) => x * 2\n$: doubled = twice(n)`],
    ['a function declaration below it', `export let n = 2\n$: doubled = twice(n)\nfunction twice(x) { return x * 2 }`],
    ['a derived const below it', `export let n = 2\n$: doubled = tw + 1\nconst tw = n * 2`],
    ['a lazy function that reads it', `export let n = 2\n$: doubled = () => k + n\nconst k = 5`],
  ])('leaves %s alone', async (_, script) => {
    expect(await errorsOf(script)).toBe('')
  })
})

// ─── a declared timer over a const declared below it ─────────────────────────

// `$.every(1500, load, { when: inFlight })` above `$: inFlight = …` arms where it
// is written and reads `when` at once, so the derived was in its TDZ and the
// screen never rendered (FJS-4145). `fn` runs later and may read anything.
describe('FJS-4145: a declared timer reading a later const', () => {
  const errorsOf = async (script) =>
    (await compile(`<script>\n${script}\n</script><p>{n}</p>`, { debug: false, css: false })).analysis.errors.join('\n')

  it('names the timer and the const, with the fix', async () => {
    const e = await errorsOf(`export let n = 2
function load() {}
$.every(1500, load, { when: inFlight })
$: inFlight = n > 1`)
    expect(e).toMatch(/'\$\.every' reads 'inFlight', which is declared below it/)
    expect(e).toMatch(/below 'inFlight'/)
  })

  it.each([
    ['key', `export let n = 2\nfunction load() {}\n$.after(300, load, { key: q })\nconst q = n + 1`],
    ['ms', `export let n = 2\nfunction load() {}\n$.after(delay, load)\nconst delay = n * 100`],
    ['a spread of options', `export let n = 2\nfunction load() {}\n$.after(300, load, { ...opts })\nconst opts = { when: n > 1 }`],
    ['a let, whose signal is a const below it', `export let n = 2\nfunction load() {}\n$.every(1500, load, { when: on })\nlet on = true`],
  ])('covers %s, which is read at arm time', async (_, script) => {
    expect(await errorsOf(script)).toMatch(/declared below it/)
  })

  it.each([
    ['the const above it', `export let n = 2\nfunction load() {}\n$: inFlight = n > 1\n$.every(1500, load, { when: inFlight })`],
    ['fn reading a const below', `export let n = 2\n$.every(1500, () => k + n)\nconst k = 5`],
    ['a function declaration below it', `export let n = 2\n$.every(1500, load)\nfunction load() {}`],
  ])('leaves %s alone', async (_, script) => {
    expect(await errorsOf(script)).toBe('')
  })
})

// ─── a call to a function declaration ────────────────────────────────────────

// `const tree = walk(folders.rows)` over `function walk` was a plain const —
// evaluated once, before the list answered — while the same call to
// `const walk = () =>` was derived, because only a `const` was in `vars`
// (FJS-1439). A declaration is a binding this script holds like any other.
describe('a call to a function declaration (FJS-1439)', () => {
  const body = (decl) => `<script>
  import { r } from './r.js'
  const folders = r.tethered()
  ${decl}
  const tree = walk(folders.rows)
</script>
<p>{tree.length}</p>`

  it('derives the const as it does for an arrow', async () => {
    const arrow = await cx(body('const walk = (rows) => rows.slice()'))
    const decl = await cx(body('function walk(rows) { return rows.slice() }'))
    expect(arrow).toMatch(/trackDerived/)
    expect(decl).toMatch(/trackDerived/)
  })

  it('derives it for an exported declaration too', async () => {
    const out = await cx(body('export function walk(rows) { return rows.slice() }'))
    expect(out).toMatch(/trackDerived/)
  })

  it('moves when the signal the function reads moves', async () => {
    const c = await mount(`<script>
  export let n = 1
  function double() { return n * 2 }
  const out = double()
</script>
<p>{out}</p>`, {}, { n: 1 })
    expect(c.text()).toBe('2')
  })

  it('leaves a call to an imported function eager', async () => {
    const out = await cx(`<script>
  import { subscribe } from './x.js'
  const handle = subscribe(1)
</script>
<p>{handle}</p>`)
    expect(out).not.toMatch(/trackDerived/)
  })
})
