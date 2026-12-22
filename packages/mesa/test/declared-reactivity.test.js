// declared-reactivity.test.js
//
// `IDEAS/mesa-declared-reactivity.md` § The rule, its template rows: a binding
// re-runs on the names and property paths written in it, a call's body is not
// tracked, and a binding re-runs on its own triggers only (steps 1.1, 1.3).
// Each case mounts, changes state the way the page would, and counts what ran.

import { describe, it, expect, beforeEach, vi } from 'vitest'
import * as acorn from 'acorn'
import { compileSource } from '../src/compiler.js'
import { EAGER_CALLBACK_METHODS } from '../src/triggers.js'
import * as runtime from '../src/runtime.js'

const tick = () => new Promise((r) => setTimeout(r, 0))
const settle = async () => { runtime.flushSync(); await tick(); runtime.flushSync() }

async function compile(src, store) {
  const ctx = await compileSource(src, { filename: `/C${Math.random()}.mesa`, dev: false, css: false })
  if (ctx.analysis.errors.length) throw new Error(ctx.analysis.errors[0])
  acorn.parse(ctx.result, { ecmaVersion: 'latest', sourceType: 'module' })
  let code = ctx.result.replace(/^import \{ ([^}]+) \} from '\.\/store\.js';$/gm, 'const { $1 } = __store;')
  code = code.replace(/^import\s+.+?from\s+'[^']+';$/gm, '').trim()
  code = code.replace(/^export default\s+/m, 'const __c = ') + '\nreturn __c'
  return new Function('$$runtime', '__store', code)(runtime, store)
}

async function mount(src, store) {
  const Comp = await compile(src, store)
  const host = document.createElement('div')
  const anchor = document.createElement('span')
  host.appendChild(anchor)
  document.body.appendChild(host)
  runtime.mount(anchor, Comp, {})
  await tick()
  return host
}

const text = (host, sel) => host.querySelector(sel).textContent.trim()
const click = async (host, sel) => { host.querySelector(sel).click(); await settle() }

let seen, prefs, page
beforeEach(() => {
  document.body.innerHTML = ''
  seen = {}
  prefs = { currency: 'USD' }
  page = { route: '/a' }
})
const count = (k) => { seen[k] = (seen[k] ?? 0) + 1 }

describe('a template binding re-runs on what is written in it', () => {
  it('{label(n)} re-runs on n', async () => {
    const host = await mount(`<script>
      let n = 1
      function label(p) { return 'L' + p }
    </script>
    <button id="inc" onclick={() => n++}>+</button><b>{label(n)}</b>`, {})
    expect(text(host, 'b')).toBe('L1')
    await click(host, '#inc')
    expect(text(host, 'b')).toBe('L2')
  })

  it('{label()} reading n does not re-run: the call body is untracked', async () => {
    const host = await mount(`<script>
      import { count } from './store.js'
      let n = 1
      function label() { count('label'); return 'L' + n }
    </script>
    <button id="inc" onclick={() => n++}>+</button><b>{label()}</b>`, { count })
    expect(text(host, 'b')).toBe('L1')
    await click(host, '#inc')
    expect(text(host, 'b')).toBe('L1')
    expect(seen.label).toBe(1)
  })

  it('{money(v, prefs.currency)} re-runs on v and on the watched path, not on what money reads', async () => {
    const money = (v, cur) => { count('money'); return (cur === 'USD' ? '$' : '€') + v }
    const host = await mount(`<script>
      import { prefs, money } from './store.js'
      let v = 5
      $: prefs.currency, () => {}
    </script>
    <button id="inc" onclick={() => v++}>+</button><b>{money(v, prefs.currency)}</b>`, { prefs, money })
    expect(text(host, 'b')).toBe('$5')
    await click(host, '#inc')
    expect(text(host, 'b')).toBe('$6')
    runtime.watchProxy(prefs).currency = 'EUR'
    await settle()
    expect(text(host, 'b')).toBe('€6')
  })

  it('{(page.route, isActive(href))} re-runs on page.route and on href', async () => {
    const isActive = (h) => { count('isActive'); return page.route === h ? 'on' : 'off' }
    const host = await mount(`<script>
      import { page, isActive } from './store.js'
      let href = '/a'
      $: page.route, () => {}
    </script>
    <button id="go" onclick={() => href = '/b'}>b</button><b>{(page.route, isActive(href))}</b>`, { page, isActive })
    expect(text(host, 'b')).toBe('on')
    await click(host, '#go')
    expect(text(host, 'b')).toBe('off')
    runtime.watchProxy(page).route = '/b'
    await settle()
    expect(text(host, 'b')).toBe('on')
    expect(seen.isActive).toBe(3)
  })

  it('{here.get()} never re-runs: the live read is inside the call', async () => {
    const host = await mount(`<script>
      let n = 1
      const here = presence()
      function presence() { return { get: () => n } }
    </script>
    <button id="inc" onclick={() => n++}>+</button><b>{here.get()}</b>`, {})
    expect(text(host, 'b')).toBe('1')
    await click(host, '#inc')
    expect(text(host, 'b')).toBe('1')
  })

  it('{list.rows} tracks the getter, and a getter handed to a call runs once per render', async () => {
    const host = await mount(`<script>
      import { count } from './store.js'
      let n = 1
      const list = makeList()
      function makeList() { return { get rows() { count('rows'); return n } } }
      function fmt(r) { return '#' + r }
    </script>
    <button id="inc" onclick={() => n++}>+</button><b>{list.rows}</b><i>{fmt(list.rows)}</i>`, { count })
    expect(text(host, 'b')).toBe('1')
    expect(text(host, 'i')).toBe('#1')
    const first = seen.rows
    await click(host, '#inc')
    expect(text(host, 'b')).toBe('2')
    expect(text(host, 'i')).toBe('#2')
    // One run per binding per render: two at mount, two on the change.
    expect(first).toBe(2)
    expect(seen.rows).toBe(4)
  })
})

describe('each binding is gated on its own reads (step 1.3)', () => {
  it('a change to one binding’s trigger does not re-evaluate its neighbor', async () => {
    const host = await mount(`<script>
      import { count } from './store.js'
      let x = 1
      let y = 1
      function a(p) { count('a'); return 'a' + p }
      function b(p) { count('b'); return 'b' + p }
    </script>
    <button id="x" onclick={() => x++}>x</button>
    <p title={a(x)} data-y={b(y)}>{b(y)} {a(x)}</p>`, { count })
    const p = host.querySelector('p')
    expect(p.getAttribute('title')).toBe('a1')
    const before = { ...seen }
    await click(host, '#x')
    expect(p.getAttribute('title')).toBe('a2')
    expect(p.getAttribute('data-y')).toBe('b1')
    expect(seen.a - before.a).toBe(2)
    expect(seen.b - before.b).toBe(0)
  })
})

describe('a component’s props are gated one by one (step 1.3)', () => {
  it('a prop re-evaluates on its own trigger only; one with none, never', async () => {
    const Child = await compile(`<script>export let one; export let two; export let three; export let cb</script><b>{one}{two}{three}</b>`, {})
    const fmt = (k, v) => { count(k); return k + v }
    const host = await mount(`<script>
      import { Child, fmt } from './store.js'
      let a = 1
      let b = 1
    </script>
    <button id="a" onclick={() => a++}>a</button><button id="b" onclick={() => b++}>b</button>
    <Child one={fmt('one', a)} two={fmt('two', 0)} three={fmt('three', b)} cb={() => a} />`, { Child, fmt })
    expect(text(host, 'b')).toBe('one1two0three1')
    expect(seen).toEqual({ one: 1, two: 1, three: 1 })
    await click(host, '#a')
    expect(text(host, 'b')).toBe('one2two0three1')
    expect(seen).toEqual({ one: 2, two: 1, three: 1 })
    await click(host, '#b')
    expect(text(host, 'b')).toBe('one2two0three2')
    expect(seen).toEqual({ one: 2, two: 1, three: 2 })
  })
})

describe('a call is a boundary, and only its body (step 1.1)', () => {
  it('{h.for(k).pending} tracks the getter on the call result', async () => {
    const [pending, setPending] = runtime.createSignal(false)
    const store = { make: () => ({ for: (key) => ({ get pending() { count('get'); return key + ':' + pending() } }) }) }
    const host = await mount(`<script>
      import { make } from './store.js'
      var h = make()
      let k = 'a'
    </script>
    <b>{h.for(k).pending}</b>`, store)
    expect(text(host, 'b')).toBe('a:false')
    setPending(true)
    await settle()
    expect(text(host, 'b')).toBe('a:true')
    expect(seen.get).toBe(2)
  })

  it('{here.get()} never re-runs: the live read is inside get()', async () => {
    const [v, setV] = runtime.createSignal(1)
    const store = { presence: () => ({ get: () => { count('get'); return v() } }) }
    const host = await mount(`<script>
      import { presence } from './store.js'
      var here = presence()
    </script>
    <b>{here.get()}</b>`, store)
    expect(text(host, 'b')).toBe('1')
    setV(2)
    await settle()
    expect(text(host, 'b')).toBe('1')
    expect(seen.get).toBe(1)
  })

  it('{new Box(n).label} tracks n, never what the constructor reads', async () => {
    const [other, setOther] = runtime.createSignal('a')
    const store = { Box: class { constructor(v) { this.label = v + other() } } }
    const host = await mount(`<script>
      import { Box } from './store.js'
      let n = 1
    </script>
    <button onclick={() => n++}>+</button><b>{new Box(n).label}</b>`, store)
    expect(text(host, 'b')).toBe('1a')
    setOther('b')
    await settle()
    expect(text(host, 'b')).toBe('1a')
    await click(host, 'button')
    expect(text(host, 'b')).toBe('2b')
  })

  it('{fmt(list.rows)} runs the getter once per render', async () => {
    const [rows, setRows] = runtime.createSignal([1])
    const store = { tethered: () => ({ get rows() { count('rows'); return rows() } }), fmt: (r) => r.join(',') }
    const host = await mount(`<script>
      import { tethered, fmt } from './store.js'
      const list = tethered()
    </script>
    <b>{fmt(list.rows)}</b>`, store)
    expect(text(host, 'b')).toBe('1')
    expect(seen.rows).toBe(1)
    setRows([1, 2])
    await settle()
    expect(text(host, 'b')).toBe('1,2')
    expect(seen.rows).toBe(2)
  })

  // Each optional call re-runs on its receiver and argument, never on what its
  // body reads, and past a nullish guard evaluates neither call nor argument.
  it('{a?.b(c)}, {f?.(c)} and {a.b?.(c)} are calls, short circuit kept', async () => {
    const [other, setOther] = runtime.createSignal('x')
    const store = {
      count,
      make: () => ({ b: (v) => { count('call'); return v + other() } }),
      arg: (v) => { count('arg'); return v },
    }
    const host = await mount(`<script>
      import { count, make, arg } from './store.js'
      let a = null
      let f = null
      let h = {}
      let c = 1
    </script>
    <button id="on" onclick={() => { a = make(); f = make().b; h = make() }}>on</button>
    <button id="c" onclick={() => c++}>c</button>
    <i>{a?.b(arg(c))}</i><u>{f?.(arg(c))}</u><s>{h.b?.(arg(c))}</s><em>{a?.b(c).length}</em>`, store)
    expect([text(host, 'i'), text(host, 'u'), text(host, 's'), text(host, 'em')]).toEqual(['', '', '', ''])
    expect(seen.arg).toBeUndefined()
    expect(seen.call).toBeUndefined()
    await click(host, '#on')
    expect([text(host, 'i'), text(host, 'u'), text(host, 's'), text(host, 'em')]).toEqual(['1x', '1x', '1x', '2'])
    const calls = seen.call
    setOther('y')
    await settle()
    expect(seen.call).toBe(calls)
    expect(text(host, 'i')).toBe('1x')
    await click(host, '#c')
    expect([text(host, 'i'), text(host, 'u'), text(host, 's'), text(host, 'em')]).toEqual(['2y', '2y', '2y', '2'])
    expect(seen.call - calls).toBe(4)
  })

  it('{tag`…${x}…`} is a call: it re-runs on x, not on what the tag reads', async () => {
    const [other, setOther] = runtime.createSignal('a')
    const sites = new Set()
    const store = { tag: (s, v) => { sites.add(s); return s[0] + v + s[1] + other() } }
    const host = await mount(`<script>
      import { tag } from './store.js'
      let x = 1
    </script>
    <button onclick={() => x++}>+</button><b>{tag\`<\${x}>\`}</b>`, store)
    expect(text(host, 'b')).toBe('<1>a')
    setOther('b')
    await settle()
    expect(text(host, 'b')).toBe('<1>a')
    await click(host, 'button')
    expect(text(host, 'b')).toBe('<2>b')
    expect(sites.size).toBe(1)
  })
})

// Step 1.1's remaining template sites: each re-runs on a trigger written in
// it, and never on a read made only inside a helper it calls.
describe('every template site follows the rule (step 1.1)', () => {
  const helpers = `
      import { count } from './store.js'
      let n = 1
      let m = 1
      function label(p) { count('label'); return 'L' + p + ':' + m }`
  const buttons = `<button id="n" onclick={() => n++}>n</button><button id="m" onclick={() => m++}>m</button>`

  // Clicks n, then m: the site re-ran once for n and not for m.
  async function rerunsOnNOnly(host, read, before, after) {
    expect(read()).toBe(before)
    const at = seen.label
    await click(host, '#n')
    expect(read()).toBe(after)
    expect(seen.label - at).toBe(1)
    await click(host, '#m')
    expect(read()).toBe(after)
    expect(seen.label - at).toBe(1)
  }

  it('a component prop {label(n)}', async () => {
    const Child = await compile(`<script>export let value</script><b>{value}</b>`, {})
    const host = await mount(`<script>${helpers}
      import { Child } from './store.js'
    </script>${buttons}<Child value={label(n)} />`, { count, Child })
    await rerunsOnNOnly(host, () => text(host, 'b'), 'L1:1', 'L2:1')
  })

  it('a callback prop has no triggers: it is passed once, and reads fresh when called', async () => {
    const Child = await compile(`<script>
      import { count } from './store.js'
      export let onpick
      function seenProp(f) { count('prop'); return typeof f }
    </script><i>{seenProp(onpick)}</i><button id="pick" onclick={() => onpick()}>pick</button>`, { count })
    const host = await mount(`<script>
      import { Child } from './store.js'
      let k = 'a'
      let picked = ''
      function remove(x) { picked = x }
    </script><button id="k" onclick={() => k = 'b'}>k</button><b>{picked}</b><Child onpick={() => remove(k)} />`, { count, Child })
    expect(seen.prop).toBe(1)
    await click(host, '#k')
    await click(host, '#pick')
    expect(text(host, 'b')).toBe('b')
    expect(seen.prop).toBe(1)
  })

  it('{#if} and {:else if} tests', async () => {
    const host = await mount(`<script>${helpers}
      function big(p) { return label(p) === 'L2:' + m }
    </script>${buttons}{#if big(n)}<b>big</b>{:else if label(n) === 'never'}<b>no</b>{:else}<b>small</b>{/if}`, { count })
    // The {#if} test calls label once; the {:else if} test calls it again while
    // the first is false.
    expect(text(host, 'b')).toBe('small')
    const at = seen.label
    await click(host, '#n')
    expect(text(host, 'b')).toBe('big')
    expect(seen.label - at).toBe(1)
    await click(host, '#m')
    expect(text(host, 'b')).toBe('big')
    expect(seen.label - at).toBe(1)
  })

  it('a {#key} expression', async () => {
    const host = await mount(`<script>${helpers}
      let built = 0
      function build() { return ++built }
    </script>${buttons}{#key label(n)}<b>{build()}</b>{/key}`, { count })
    await rerunsOnNOnly(host, () => text(host, 'b'), '1', '2')
  })

  it('an {#await} promise', async () => {
    const host = await mount(`<script>${helpers}
      function load(p) { return Promise.resolve(label(p)) }
    </script>${buttons}{#await load(n)}{:then v}<b>{v}</b>{/await}`, { count })
    await settle()
    expect(text(host, 'b')).toBe('L1:1')
    const at = seen.label
    await click(host, '#n'); await settle()
    expect(text(host, 'b')).toBe('L2:1')
    await click(host, '#m'); await settle()
    expect(text(host, 'b')).toBe('L2:1')
    expect(seen.label - at).toBe(1)
  })

  it('{#each} items and its key', async () => {
    const host = await mount(`<script>${helpers}
      function rows(p) { return [label(p)] }
      function keyOf(r) { count('key'); return r + m }
    </script>${buttons}<ul>{#each rows(n) as r (keyOf(r))}<li>{r}</li>{/each}</ul>`, { count })
    const keys = seen.key
    await rerunsOnNOnly(host, () => text(host, 'li'), 'L1:1', 'L2:1')
    expect(seen.key - keys).toBe(1)
  })

  it('{@html}, {@const} and a spread attribute', async () => {
    const host = await mount(`<script>${helpers}
      function attrs(p) { return { title: label(p) } }
    </script>${buttons}<p id="h">{@html label(n)}</p>{#if true}{@const c = label(n)}<i>{c}</i>{/if}<s {...attrs(n)}>s</s>`, { count })
    const read = () => [text(host, '#h'), text(host, 'i'), host.querySelector('s').title].join(' ')
    expect(read()).toBe('L1:1 L1:1 L1:1')
    const at = seen.label
    await click(host, '#n')
    expect(read()).toBe('L2:1 L2:1 L2:1')
    expect(seen.label - at).toBe(3)
    await click(host, '#m')
    expect(read()).toBe('L2:1 L2:1 L2:1')
    expect(seen.label - at).toBe(3)
  })

  it('{@attach zone(rosterZone)} has no triggers from the body; an inline getter re-attaches (Q5)', async () => {
    const zone = (opts) => () => { count(typeof opts === 'function' && opts.name ? 'named' : 'inline') }
    const host = await mount(`<script>
      import { zone } from './store.js'
      let roster = [1]
      function rosterZone() { return { items: roster } }
    </script><button id="r" onclick={() => roster = [...roster, 2]}>r</button>
    <ul {@attach zone(rosterZone)}></ul><ol {@attach zone(() => ({ items: roster }))}></ol>`, { zone })
    expect([seen.named, seen.inline]).toEqual([1, 1])
    await click(host, '#r')
    expect([seen.named, seen.inline]).toEqual([1, 2])
  })
})

describe('a derived const re-derives on what is written in it (steps 1.1, 1.2)', () => {
  it('const rows = list.rows over a handle is live, and never warned', async () => {
    const [r, setR] = runtime.createSignal([1])
    const store = { resource: () => ({ get rows() { count('rows'); return r() } }) }
    const src = `<script>
      import { resource } from './store.js'
      const list = resource('x')
      const rows = list.rows
    </script>
    <b>{rows.length}</b>`
    const ctx = await compileSource(src, { filename: '/W.mesa', dev: false, css: false })
    expect(ctx.analysis.warnings).toEqual([])
    const host = await mount(src, store)
    expect(text(host, 'b')).toBe('1')
    setR([1, 2])
    await settle()
    expect(text(host, 'b')).toBe('2')
  })

  it('const x = load(), a local load reading userId, is computed once', async () => {
    const host = await mount(`<script>
      import { count } from './store.js'
      let userId = 1
      function load() { count('load'); return 'u' + userId }
      const x = load()
    </script>
    <button id="inc" onclick={() => userId++}>+</button><b>{x}</b><i>{userId}</i>`, { count })
    await click(host, '#inc')
    expect(text(host, 'i')).toBe('2')
    expect(text(host, 'b')).toBe('u1')
    expect(seen.load).toBe(1)
  })

  it('const save = debounce(() => send(query)) re-derives on query, not on what debounce reads (Q5)', async () => {
    const [other, setOther] = runtime.createSignal(0)
    const debounce = (fn) => { count('debounce'); other(); return fn }
    const host = await mount(`<script>
      import { debounce } from './store.js'
      let query = 'a'
      function send(q) { return q }
      const save = debounce(() => send(query))
    </script>
    <button id="q" onclick={() => query = 'b'}>q</button><b>{save()}</b>`, { debounce })
    expect(text(host, 'b')).toBe('a')
    await click(host, '#q')
    expect(text(host, 'b')).toBe('b')
    expect(seen.debounce).toBe(2)
    setOther(1)
    await settle()
    expect(seen.debounce).toBe(2)
  })

  it('const f = (p) => … is a helper, and var is read once (Q11)', async () => {
    const host = await mount(`<script>
      import { count } from './store.js'
      let n = 1
      let k = 10
      const f = (p) => { count('f'); return p + n }
      var snap = n
    </script>
    <button id="n" onclick={() => n++}>n</button><button id="k" onclick={() => k++}>k</button>
    <b>{f(k)}</b><i>{snap}</i>`, { count })
    expect(text(host, 'b')).toBe('11')
    await click(host, '#n')
    expect(text(host, 'b')).toBe('11')
    expect(text(host, 'i')).toBe('1')
    expect(seen.f).toBe(1)
    await click(host, '#k')
    expect(text(host, 'b')).toBe('13')
    expect(seen.f).toBe(2)
  })

  it('destructuring is a property read like any other (Q6)', async () => {
    const host = await mount(`<script>
      import { count } from './store.js'
      let user = { name: 'a' }
      let userId = 1
      function load() { count('load'); return { title: 't' + userId } }
      const { name } = user
      const { title } = load()
    </script>
    <button id="u" onclick={() => user = { name: 'b' }}>u</button><button id="id" onclick={() => userId++}>id</button>
    <b>{name}</b><i>{title}</i>`, { count })
    await click(host, '#u')
    expect(text(host, 'b')).toBe('b')
    await click(host, '#id')
    expect(text(host, 'i')).toBe('t1')
    expect(seen.load).toBe(1)
  })
})

describe('a $: re-runs on what is written in it (step 1.4)', () => {
  it('$: { total += delta; log() } re-runs on delta only: a target is a write (Q7)', async () => {
    const host = await mount(`<script>
      import { count } from './store.js'
      let total = 0
      let delta = 1
      let other = 0
      function log() { count('log'); return other }
      $: { total += delta; log() }
    </script>
    <button id="d" onclick={() => delta++}>d</button><button id="o" onclick={() => other++}>o</button>
    <button id="t" onclick={() => total = 100}>t</button><b>{total}</b>`, { count })
    expect(text(host, 'b')).toBe('1')
    await click(host, '#d')
    expect(text(host, 'b')).toBe('3')
    expect(seen.log).toBe(2)
    await click(host, '#o')
    expect(seen.log).toBe(2)
    await click(host, '#t')
    expect(text(host, 'b')).toBe('100')
    expect(seen.log).toBe(2)
  })

  it('$: { other; log() } re-runs on other, not on what log reads (Q2)', async () => {
    const host = await mount(`<script>
      import { count } from './store.js'
      let other = 0
      let n = 0
      function log() { count('log'); return n }
      $: { other; log() }
    </script>
    <button id="o" onclick={() => other++}>o</button><button id="n" onclick={() => n++}>n</button>`, { count })
    expect(seen.log).toBe(1)
    await click(host, '#n')
    expect(seen.log).toBe(1)
    await click(host, '#o')
    expect(seen.log).toBe(2)
  })

  it('$: report(a) re-runs on a, not on what report reads', async () => {
    const host = await mount(`<script>
      import { count } from './store.js'
      let a = 0
      let b = 0
      function report(x) { count('report'); return x + b }
      $: report(a)
    </script>
    <button id="a" onclick={() => a++}>a</button><button id="b" onclick={() => b++}>b</button>`, { count })
    expect(seen.report).toBe(1)
    await click(host, '#b')
    expect(seen.report).toBe(1)
    await click(host, '#a')
    expect(seen.report).toBe(2)
  })

  it('$: avail = availableOf(sku) re-derives on sku, not on what availableOf reads (FJS-D2373)', async () => {
    const host = await mount(`<script>
      let sku = 1
      let live = 0
      function availableOf(s) { return s * 10 + live }
      $: avail = availableOf(sku)
    </script>
    <button id="s" onclick={() => sku++}>s</button><button id="l" onclick={() => live++}>l</button>
    <button id="a" onclick={() => avail = 99}>a</button><b>{avail}</b>`, {})
    expect(text(host, 'b')).toBe('10')
    await click(host, '#l')
    expect(text(host, 'b')).toBe('10')
    await click(host, '#s')
    expect(text(host, 'b')).toBe('21')
    await click(host, '#a')
    expect(text(host, 'b')).toBe('99')
    await click(host, '#s')
    expect(text(host, 'b')).toBe('31')
  })

  it('$: avail = availableOf(sku, live) re-derives on both when both are passed', async () => {
    const host = await mount(`<script>
      let sku = 1
      let live = 0
      function availableOf(s, l) { return s * 10 + l }
      $: avail = availableOf(sku, live)
    </script>
    <button id="s" onclick={() => sku++}>s</button><button id="l" onclick={() => live++}>l</button><b>{avail}</b>`, {})
    expect(text(host, 'b')).toBe('10')
    await click(host, '#l')
    expect(text(host, 'b')).toBe('11')
    await click(host, '#s')
    expect(text(host, 'b')).toBe('21')
  })

  it('$: re-runs on a watched import path it names, and not on one read only inside a call (RULE 44)', async () => {
    const host = await mount(`<script>
      import { prefs, page, count } from './store.js'
      function route() { return page.route }
      $: { prefs.currency; route(); count('block') }
      $: page.route, () => {}
      $: prefs.currency, () => {}
    </script>
    <button id="r" onclick={() => page.route = '/b'}>r</button><button id="c" onclick={() => prefs.currency = 'EUR'}>c</button>`, { prefs, page, count })
    expect(seen.block).toBe(1)
    await click(host, '#r')
    expect(seen.block).toBe(1)
    await click(host, '#c')
    expect(seen.block).toBe(2)
  })
})

describe('a local helper’s unnamed read is warned (step 2.1, FJS-D2376)', () => {
  const warned = async (src) => (await compileSource(src, { filename: `/W${Math.random()}.mesa`, dev: false, css: false })).analysis.warnings
  const s = (script, markup) => `<script>\n${script}\n</script>\n${markup}`

  it('names the read a call-only binding misses, and how to pass it', async () => {
    const w = await warned(s(`let n = 0\nconst label = () => 'n=' + n`, '<p>{label()}</p>'))
    expect(w).toEqual([`{label()} will not re-run when 'n' changes: 'label' reads 'n', and a function's body is not tracked. Pass 'n' to 'label' as an argument, or name it in the expression.`])
  })

  it('names every miss in one warning when the expression names other state (Q4)', async () => {
    const w = await warned(s(`let day = 1\nlet start = 0\nlet end = 9\nconst inRange = (d) => d > start && d < end`, '<p class:on={inRange(day)}>x</p>'))
    expect(w).toEqual([`{inRange(day)} will not re-run when 'start' or 'end' changes: 'inRange' reads 'start' and 'end', and a function's body is not tracked. Pass 'start' and 'end' to 'inRange' as arguments, or name them in the expression.`])
  })

  it('names each helper’s misses in the one warning for its expression', async () => {
    const w = await warned(s(`let a = 0\nlet b = 0\nlet c = 0\nconst f = () => a + b\nconst g = () => c`, '<p>{f() + g()}</p>'))
    expect(w).toEqual([`{f() + g()} will not re-run when 'a', 'b' or 'c' changes: 'f' reads 'a' and 'b'; 'g' reads 'c', and a function's body is not tracked. Pass 'a' and 'b' to 'f' and 'c' to 'g' as arguments, or name them in the expression.`])
  })

  it('follows a helper into the helper it calls, and into an arrow handed to a call', async () => {
    const nested = await warned(s(`let n = 0\nconst inner = () => n\nconst outer = () => inner()`, '<p>{outer()}</p>'))
    expect(nested[0]).toContain(`'outer' calls 'inner', which reads 'n'`)
    const handed = await warned(s(`let items = []\nlet max = 3\nconst ok = (i) => i < max`, '<p>{items.filter((i) => ok(i)).length}</p>'))
    expect(handed[0]).toContain(`will not re-run when 'max' changes: 'ok' reads 'max'`)
  })

  it('warns both const forms and offers var (Q6, step 2.3)', async () => {
    const script = (decl) => `let userId = 1\nconst load = () => ({ name: 'u' + userId })\n${decl}`
    const plain = await warned(s(script('const name = load().name'), '<p>{name}</p>'))
    const destructured = await warned(s(script('const { name } = load()'), '<p>{name}</p>'))
    expect(plain).toEqual([`'const name = load().name' will not re-run when 'userId' changes: 'load' reads 'userId', and a function's body is not tracked. Pass 'userId' to 'load' as an argument, or name it in the expression; if it is read once on purpose, declare it with \`var\`.`])
    expect(destructured[0]).toMatch(/^'const \{ name \} = load\(\)' will not re-run when 'userId' changes/)
    const both = await warned(s(script('const { name, id = 0 } = load()'), '<p>{name}{id}</p>'))
    expect(both[0]).toMatch(/^'const \{ name, id = 0 \} = load\(\)' will not re-run/)
  })

  it('is silent on var in both forms: var alone marks a one-time read (Q6, step 2.3)', async () => {
    const script = (decl) => `let userId = 1\nconst load = () => ({ name: 'u' + userId })\n${decl}`
    expect(await warned(s(script('var name = load().name'), '<p>{name}</p>'))).toEqual([])
    expect(await warned(s(script('var { name } = load()'), '<p>{name}</p>'))).toEqual([])
    expect(await warned(s(script('var [first] = [load().name]'), '<p>{first}</p>'))).toEqual([])
  })

  // Only a possible handle may be a trigger (FJS-D2516).
  const placed = (decl, read) => s(`let items = []\n${decl}\nfunction rows(list) { return list.map((x) => x + ${read}) }`, '{#each rows(items) as r}<p>{r}</p>{/each}')

  it('is silent on a var holding what a local function builds as a plain object literal (Q20)', async () => {
    expect(await warned(placed(`function box(v) { const w = v * 2; return { x: v, w } }\nvar RAIL = box(1)`, 'RAIL.w'))).toEqual([])
    expect(await warned(placed(`var RAIL = box(1)\nconst box = (v) => ({ x: v })`, 'RAIL.x'))).toEqual([])
    expect(await warned(placed(`function box(v) { return { at: { x: v, y: 2 }, ...{ w: 3 } } }\nvar RAIL = box(1)`, 'RAIL.at.x'))).toEqual([])
  })

  it('still warns a var whose local function puts a handle inside its plain literal (Q20, FJS-D2516)', async () => {
    const inside = await warned(placed(`import { presence } from '@frontierjs/sierra'\nfunction box() { return { here: presence('room') } }\nvar X = box()`, 'X.here.count'))
    expect(inside).toEqual([`{rows(items)} will not re-run when 'X.here.count' changes: 'rows' reads 'X.here.count', and a function's body is not tracked. Pass 'X.here.count' to 'rows' as an argument, or name it in the expression.`])
    const spread = await warned(placed(`import { presence } from '@frontierjs/sierra'\nconst here = presence('room')\nconst box = () => ({ ...here })\nvar X = box()`, 'X.count'))
    expect(spread).toEqual([`{rows(items)} will not re-run when 'X.count' changes: 'rows' reads 'X.count', and a function's body is not tracked. Pass 'X.count' to 'rows' as an argument, or name it in the expression.`])
  })

  it('still warns a var whose local function returns a getter, and one holding an imported handle (Q20, 3.1)', async () => {
    const getter = await warned(placed(`function box(v) { return { get x() { return v } } }\nvar RAIL = box(1)`, 'RAIL.x'))
    expect(getter).toEqual([`{rows(items)} will not re-run when 'RAIL.x' changes: 'rows' reads 'RAIL.x', and a function's body is not tracked. Pass 'RAIL.x' to 'rows' as an argument, or name it in the expression.`])
    const handle = await warned(placed(`import { presence } from '@frontierjs/sierra'\nvar here = presence('room')`, 'here.count'))
    expect(handle).toEqual([`{rows(items)} will not re-run when 'here.count' changes: 'rows' reads 'here.count', and a function's body is not tracked. Pass 'here.count' to 'rows' as an argument, or name it in the expression.`])
  })

  it('is silent on a var taken from $context, a one-time read (Q20, 2.3)', async () => {
    expect(await warned(placed('var room = $context.room', 'room.name'))).toEqual([])
  })

  it('still warns a const taken from $context, which follows the provider (Q20)', async () => {
    expect(await warned(placed('const room = $context.room', 'room.name'))).toEqual([`{rows(items)} will not re-run when 'room.name' changes: 'rows' reads 'room.name', and a function's body is not tracked. Pass 'room.name' to 'rows' as an argument, or name it in the expression.`])
  })

  it('is silent when the read is passed, the helper is a value, or it runs in a handler (FJS-D2388)', async () => {
    expect(await warned(s(`let n = 0\nconst label = (v) => 'n=' + v`, '<p>{label(n)}</p>'))).toEqual([])
    expect(await warned(s(`import Child from './Child.mesa'\nlet n = 0\nconst onpick = () => n`, '<Child onpick={onpick} />'))).toEqual([])
    expect(await warned(s(`let busy = false\nconst rollback = () => { if (busy) busy = false }`, '<button onclick={() => rollback()}>x</button>'))).toEqual([])
    expect(await warned(s(`import Child from './Child.mesa'\nlet k = 1\nconst remove = () => k`, '<Child onpick={() => remove()} />'))).toEqual([])
    expect(await warned(s(`let userId = 1\nconst load = () => ({ name: 'u' + userId })\nvar name = load().name`, '<p>{name}</p>'))).toEqual([])
  })

  it('is silent on a global the helper reads, and on a closure it returns, which reads fresh when run', async () => {
    expect(await warned(s(`let n = 0\nasync function load(v) { await $.sleep(1); return v }\nconst r = load(n)`, '<p>{r}</p>'))).toEqual([])
    expect(await warned(s(`let log = []\nfunction add(m) { log = [...log, m] }\nfunction tip(t) { return (el) => { el.title = t; add(t) } }\nlet c = 0`, '<b {@attach tip(c + "x")}>{c}</b>'))).toEqual([])
    const handed = await warned(s(`let max = 3\nlet items = []\nfunction count() { return items.filter((i) => i < max).length }`, '<p>{count()}</p>'))
    expect(handed[0]).toContain(`'count' reads 'items' and 'max'`)
  })

  it('is silent on an arrow held as data, which runs later; warns one handed to a call', async () => {
    const script = `let open = false\nlet text = ''\nconst show = () => open\nconst wrap = (m) => m + text`
    expect(await warned(s(script + `\nconst keys = { next: () => show() }`, '<p>{keys.next}</p>'))).toEqual([])
    expect(await warned(s(script, `<p>{[{ run: () => wrap('**') }].length}</p>`))).toEqual([])
    const handed = await warned(s(script + `\nlet items = []`, `<p>{items.map(() => show()).length}</p>`))
    expect(handed[0]).toContain(`'show' reads 'open'`)
  })

  it('warns a helper in an arrow only when an array method runs it at once (FJS-D2392)', async () => {
    const eager = await warned(s(`let items = []\nlet start = 0\nconst inRange = (i) => i > start`, '<p>{items.filter(i => inRange(i)).length}</p>'))
    expect(eager[0]).toContain(`will not re-run when 'start' changes: 'inRange' reads 'start'`)
    const later = await warned(s(`import { svc } from './s.js'\nlet userId = 1\nconst load = () => userId\nlet items = []`, `<p>{svc.on('*', () => load()) ? items.length : 0}</p>`))
    expect(later.filter((m) => m.includes("a function's body is not tracked"))).toEqual([])
    const inHelper = await warned(s(`import { svc } from './s.js'\nlet userId = 1\nfunction watch() { svc.on('*', () => userId); return 1 }`, '<p>{watch()}</p>'))
    expect(inHelper).toEqual([])
  })

  it('warns a helper handed by name to an array method, not to any other callee', async () => {
    const script = `import { svc } from './s.js'\nlet items = []\nlet start = 0\nconst inRange = (i) => i > start\nfunction isOn(i) { return i === start }`
    const arrow = await warned(s(script, '<p>{items.filter(inRange).length}</p>'))
    expect(arrow[0]).toContain(`will not re-run when 'start' changes: 'inRange' reads 'start'`)
    const decl = await warned(s(script, '<p>{items.some(isOn)}</p>'))
    expect(decl[0]).toContain(`'isOn' reads 'start'`)
    const held = await warned(s(script, `<p>{svc.on('*', inRange) ? items.length : 0}</p>`))
    expect(held.filter((m) => m.includes("a function's body is not tracked"))).toEqual([])
  })

  it('names only array methods in its eager list (FJS-D2392)', () => {
    for (const m of EAGER_CALLBACK_METHODS) expect(Object.getOwnPropertyNames(Array.prototype)).toContain(m)
  })

  it('follows a function a helper declares and calls itself', async () => {
    const decl = await warned(s(`let n = 0\nfunction outer() { function inner() { return n } return inner() }`, '<p>{outer()}</p>'))
    expect(decl[0]).toContain(`'outer' reads 'n'`)
    const arrow = await warned(s(`let n = 0\nfunction outer() { const inner = () => n; return inner() }`, '<p>{outer()}</p>'))
    expect(arrow[0]).toContain(`'outer' reads 'n'`)
    expect(await warned(s(`let n = 0\nfunction outer() { function inner() { return n } return inner }`, '<p>{outer()}</p>'))).toEqual([])
  })

  it('warns each $: effect form, which tracks what is written in it (FJS-D2373)', async () => {
    const bare = await warned(s(`let n = 0\nconst report = () => console.log(n)\n$: report()`, '<p>x</p>'))
    expect(bare).toEqual([`'$: report()' will not re-run when 'n' changes: 'report' reads 'n', and a function's body is not tracked. Pass 'n' to 'report' as an argument, or name it in the expression.`])
    const block = await warned(s(`let list = { rows: [] }\nlet seen = 0\nconst rows = () => list.rows\n$: { if (rows().length) seen++ }`, '<p>{seen}</p>'))
    expect(block[0]).toMatch(/^'\$: \{ if \(rows\(\)\.length\) seen\+\+ \}' will not re-run when 'list.rows' changes: 'rows' reads/)
  })

  it('warns $: x = helper() reading state it is not passed, and is silent when it is passed (FJS-D2373)', async () => {
    const stale = await warned(s(`let sku = 1\nlet live = 0\nfunction availableOf(s) { return s + live }\n$: avail = availableOf(sku)`, '<p>{avail}</p>'))
    expect(stale).toEqual([`'$: avail = availableOf(sku)' will not re-run when 'live' changes: 'availableOf' reads 'live', and a function's body is not tracked. Pass 'live' to 'availableOf' as an argument, or name it in the expression.`])
    expect(await warned(s(`let sku = 1\nlet live = 0\nfunction availableOf(s, l) { return s + l }\n$: avail = availableOf(sku, live)`, '<p>{avail}</p>'))).toEqual([])
  })

  it('is silent on a $: watch, which names its triggers, and on a $: that passes the read', async () => {
    expect(await warned(s(`let n = 0\nlet a = 0\nconst report = () => console.log(n)\n$: a, () => { report() }`, '<p>x</p>'))).toEqual([])
    expect(await warned(s(`let n = 0\nlet a = 0\nconst report = () => console.log(n)\n$: { a, () => { report() } }`, '<p>x</p>'))).toEqual([])
    expect(await warned(s(`let n = 0\nconst report = (v) => console.log(v)\n$: report(n)`, '<p>x</p>'))).toEqual([])
    expect(await warned(s(`let list = { rows: [] }\nlet seen = 0\nconst count = (rs) => rs.length\n$: { if (count(list.rows)) console.log(seen) }`, '<p>{seen}</p>'))).toEqual([])
    expect(await warned(s(`import { svc } from './s.js'\nlet items = []\nlet start = 0\nconst inRange = (i) => i > start\n$: { svc.on(items.length, () => inRange(1)) }`, '<p>x</p>'))).toEqual([])
  })

  // FJS-D2391: a path on a plain import is inert until a `$:` arms it, and one
  // another file arms is the dev runtime's to name (2.2).
  it('names an import path a helper reads only when this file watches that import', async () => {
    const tones = `import { TONES } from './answer.js'\nlet x = 1\nconst muted = (t) => [{ text: t, color: TONES.muted }]`
    expect(await warned(s(`${tones}\n$: rows = muted(x)`, '<p>{rows.length}</p>'))).toEqual([])
    expect(await warned(s(`${tones}\n$: TONES.muted\n$: rows = muted(x)`, '<p>{rows.length}</p>'))).toEqual([`'$: rows = muted(x)' will not re-run when 'TONES.muted' changes: 'muted' reads 'TONES.muted', and a function's body is not tracked. Pass 'TONES.muted' to 'muted' as an argument, or name it in the expression.`])
  })

  it('names a handle a helper reads, watched or not: a tethered list, a Sierra import', async () => {
    const list = await warned(s(`import { tethered } from '@frontierjs/sierra'\nconst list = tethered('lead')\nlet q = ''\nconst count = (t) => list.rows.filter((r) => r.name.includes(t)).length`, '<p>{count(q)}</p>'))
    expect(list).toEqual([`{count(q)} will not re-run when 'list.rows' changes: 'count' reads 'list.rows', and a function's body is not tracked. Pass 'list.rows' to 'count' as an argument, or name it in the expression.`])
    const session = await warned(s(`import { session } from '@frontierjs/sierra'\nlet n = 1\nconst who = (v) => session.level + v`, '<p>{who(n)}</p>'))
    expect(session[0]).toContain(`'who' reads 'session.level'`)
  })

  // FJS-4804: a correct loader was asked to name what cannot change, what it
  // fills itself, and what it reads once its caller has returned.
  const lead = `import { leads, TONES } from './resources/Lead.mesa'\nlet id = 1\nlet n = 0\n`

  it('is silent on a resource constant a helper reads, and a const taken from one', async () => {
    for (const read of ['leads.service.find(v)', 'leads.fields', 'leads.options', 'TONES[v]']) {
      expect(await warned(s(`${lead}const load = (v) => ${read}`, '<p>{load(id)}</p>'))).toEqual([])
    }
    expect(await warned(s(`${lead}const idField = leads.context.idField\nconst keyOf = (v) => v[idField]`, '<p>{keyOf(id)}</p>'))).toEqual([])
  })

  it('still names what moves on a resource, and .service on a handle that is not one', async () => {
    const cached = await warned(s(`${lead}const age = (v) => leads.cachedAt + v`, '<p>{age(id)}</p>'))
    expect(cached[0]).toContain(`'age' reads 'leads.cachedAt'`)
    const other = await warned(s(`import { status } from '@frontierjs/sierra'\nlet id = 1\nconst at = (v) => status.service + v`, '<p>{at(id)}</p>'))
    expect(other[0]).toContain(`'at' reads 'status.service'`)
    const mixed = await warned(s(`${lead}const both = leads.context.idField + n\nconst keyOf = (v) => v[both]`, '<p>{keyOf(id)}</p>'))
    expect(mixed[0]).toContain(`'keyOf' reads 'both'`)
  })

  it('is silent on state the helper a $: calls assigns itself, and names the rest', async () => {
    const loader = (extra = '') => `${lead}let loadedFor = null\nlet rows = []\nfunction fill(v) { rows = [...rows, v] }\nfunction load(v) { if (loadedFor === v) return; loadedFor = v; fill(v)${extra} }\n$: load(id)`
    expect(await warned(s(loader(), '<p>{rows.length}</p>'))).toEqual([])
    const rest = await warned(s(loader('; console.log(n)'), '<p>{rows.length}</p>'))
    expect(rest).toEqual([`'$: load(id)' will not re-run when 'n' changes: 'load' reads 'n', and a function's body is not tracked. Pass 'n' to 'load' as an argument, or name it in the expression.`])
  })

  it('still names state a helper assigns when the call shows a value, or writes only a field of it', async () => {
    const memo = `let cache = null\nfunction label() { if (!cache) cache = 'x'; return cache }`
    expect((await warned(s(memo, '<p>{label()}</p>')))[0]).toContain(`'label' reads 'cache'`)
    expect((await warned(s(`${memo}\nconst shown = label()`, '<p>{shown}</p>')))[0]).toContain(`'label' reads 'cache'`)
    expect((await warned(s(`${memo}\n$: shown = label()`, '<p>{shown}</p>')))[0]).toContain(`'label' reads 'cache'`)
    const field = await warned(s(`let o = { a: 1, b: 2 }\nfunction sync() { o.a = o.b }\n$: sync()`, '<p>x</p>'))
    expect(field.join()).toContain(`'sync' reads 'o.b'`)
  })

  it('is silent on a read after an await, and on a helper called there', async () => {
    const after = (body) => warned(s(`${lead}const show = () => n\nasync function load(v) { ${body} }\n$: load(id)`, '<p>x</p>'))
    for (const body of ['await v; return n', 'await v; return show()', 'const x = await v; return x + n', 'try { await v; return n } catch {}',
      'if (v) await v; else await 1; return n', 'for await (const x of v) console.log(n)']) {
      expect(await after(body), body).toEqual([])
    }
  })

  it('still names a read an await may not have run before', async () => {
    const before = (body) => warned(s(`${lead}const show = () => n\nasync function load(v) { ${body} }\n$: load(id)`, '<p>x</p>'))
    for (const body of ['await n', 'const x = n; await v', 'if (v) await v; return n', 'v && await v; return n', 'v ??= await 1; return n',
      'for (const x of v) await x; return n', 'try { await v } catch {} return n', 'const f = async () => { await v }; f(); return n',
      'switch (v) { case 1: await v } return n', 'show(); await v; show()']) {
      expect((await before(body))[0], body).toContain(`reads 'n'`)
    }
  })

  it('is silent on let x = load(): a let is set once and written by hand', async () => {
    expect(await warned(s(`let userId = 1\nconst load = () => 'u' + userId\nlet x = load()`, '<p>{x}</p>'))).toEqual([])
  })
})

describe('a write the graph never sees is warned (steps 2.4, 2.5)', () => {
  const warned = async (src) => (await compileSource(src, { filename: `/V${Math.random()}.mesa`, dev: false, css: false })).analysis.warnings
  const s = (script, markup) => `<script>\n${script}\n</script>\n${markup}`
  // The location suffix names a random filename.
  const unplaced = async (src) => (await warned(src)).map((w) => w.replace(/ — \S+:\d+:\d+$/, ''))

  it('a var a function or a handler writes later, read in a binding or a derived const (2.4)', async () => {
    expect(await warned(s(`var count = 0\nfunction inc() { count++ }`, '<p>{count}</p>'))).toEqual([`{count} will not re-run when 'count' changes: 'count' is a \`var\`, read once, and 'inc' writes it later. Declare it with \`let\`.`])
    expect(await warned(s(`var count = 0`, '<button onclick={() => count = 1}>{count * 2}</button>'))).toEqual([`{count * 2} will not re-run when 'count' changes: 'count' is a \`var\`, read once, and an 'onclick' handler writes it later. Declare it with \`let\`.`])
    const derived = await warned(s(`let n = 0\nvar base = 1\nconst d = n + base\nfunction setBase() { base = 2 }`, '<p>{d}</p>'))
    expect(derived).toEqual([`'const d = n + base' will not re-run when 'base' changes: 'base' is a \`var\`, read once, and 'setBase' writes it later. Declare it with \`let\`.`])
  })

  it('is silent on a var set before the first render, one a handler only reads, and a shadowed name (2.4)', async () => {
    expect(await warned(s(`var count = 0\ncount = 5`, '<p>{count}</p>'))).toEqual([])
    expect(await warned(s(`var count = 0\nfunction inc() { let count = 1; count++ }`, '<p>{count}</p>'))).toEqual([])
    expect(await warned(s(`var draft = ''`, '<input oninput={(e) => { draft = e.target.value }} />'))).toEqual([])
    expect(await warned(s(`let count = 0\nfunction inc() { count++ }`, '<p>{count}</p>'))).toEqual([])
  })

  it('a let a binding reads, mutated in place by a method or a member write (2.5)', async () => {
    // One owner (FJS-D2510): toEqual on the whole list counts, so a second check warning the same write fails here.
    expect(await unplaced(s(`let items = []\nfunction add(x) { items.push(x) }`, '<p>{items.length}</p>'))).toEqual([`MUTATION_NOT_RENDERED: {items.length} will not re-run when 'add' changes 'items' in place with '.push()': a \`let\` notifies its readers when it is assigned, not when it is mutated (RULE 43). Replace it (\`items = [...items, …]\`), follow the change with \`items = items\` in the same function, or watch it deeply with \`$: items\`.`])
    expect(await unplaced(s(`let o = { n: 1 }`, '<button onclick={() => o.n++}>{o.n}</button>'))).toEqual([`MUTATION_NOT_RENDERED: {o.n} will not re-run when an 'onclick' handler writes 'o.n': a \`let\` notifies its readers when it is assigned, not when it is mutated (RULE 43). Replace it (\`o = { ...o, … }\`), follow the change with \`o = o\` in the same function, or watch it deeply with \`$: o\`.`])
    expect(await warned(s(`let items = []\nfunction add(x) { items.push(x) }`, '<p>{items.length}</p>'))).toHaveLength(1)
    expect((await warned(s(`let o = { n: 1 }\nfunction go() { o.n = 2 }`, '<p>{o.n}</p>')))[0]).toMatch(/ — \S+\.mesa:\d+:\d+$/)
  })

  it('warns a member write only on a binding that reads that property, the value whole, or a computed key (2.5)', async () => {
    const tabs = (markup, write = 'tabs[at].unread = false') =>
      warned(s(`let tabs = [{ reads: 1, unread: true }]\nlet at = 0\nfunction show() { ${write} }`, markup))
    expect(await tabs('<p>{tabs[at].reads}</p>')).toEqual([])
    expect(await tabs('<p>{tabs[at].unread}</p>')).toHaveLength(1)
    expect((await tabs('<p>{tabs[at].unread}</p>'))[0]).toMatch(/^MUTATION_NOT_RENDERED: \{tabs\[at\]\.unread\} will not re-run when 'show' writes 'tabs'/)
    expect((await tabs('<p>{tabs[at].unread.toString()}</p>'))[0]).toMatch(/^MUTATION_NOT_RENDERED: \{tabs\[at\]\.unread\.toString\(\)\} will not re-run/)
    expect((await tabs('<p>{JSON.stringify(tabs)}</p>'))[0]).toMatch(/^MUTATION_NOT_RENDERED: \{JSON\.stringify\(tabs\)\} will not re-run/)
    expect((await tabs('<p>{String(tabs[at])}</p>'))[0]).toMatch(/^MUTATION_NOT_RENDERED: \{String\(tabs\[at\]\)\} will not re-run/)
    expect((await tabs('<p>{tabs[at][key]}</p>'))[0]).toMatch(/^MUTATION_NOT_RENDERED: \{tabs\[at\]\[key\]\} will not re-run/)
    expect((await tabs('<p>{tabs[at].reads}</p>', 'tabs[at] = {}'))[0]).toMatch(/^MUTATION_NOT_RENDERED: \{tabs\[at\]\.reads\} will not re-run when 'show' writes 'tabs'/)
    expect((await tabs('<p>{tabs[at].reads}</p>', 'tabs.push({})'))[0]).toMatch(/^MUTATION_NOT_RENDERED: \{tabs\[at\]\.reads\} will not re-run when 'show' changes 'tabs' in place with '\.push\(\)'/)
  })

  it('is silent when the same function assigns it, a $: watches it, or nothing reads it (2.5, RULE 43)', async () => {
    expect(await warned(s(`let items = []\nfunction add(x) { items.push(x); items = items }`, '<p>{items.length}</p>'))).toEqual([])
    expect(await warned(s(`let o = { n: 1 }\n$: o.n`, '<button onclick={() => o.n++}>{o.n}</button>'))).toEqual([])
    expect(await warned(s(`let seen = []\nfunction add(x) { seen.push(x) }\nlet n = 0`, '<p>{n}</p>'))).toEqual([])
    expect(await warned(s(`let items = []\nfunction add(items) { items.push(1) }`, '<p>{items.length}</p>'))).toEqual([])
  })
})

describe('an inline function holding every trigger is warned (step 2.6)', () => {
  const warned = async (src) => (await compileSource(src, { filename: `/A${Math.random()}.mesa`, dev: false, css: false })).analysis.warnings
  const s = (script, markup) => `<script>\n${script}\n</script>\n${markup}`

  it('names the re-run and offers a named function, and var in the script', async () => {
    expect(await warned(s(`import { zone } from './z.js'\nlet roster = []`, '<b {@attach zone(() => ({ items: roster }))}>x</b>'))).toEqual([`{zone(() => ({ items: roster }))} re-runs when 'roster' changes, read only inside the inline function, so 'zone' runs again and is handed a new function each time: an attachment re-attaches, a subscription subscribes again. If 'zone' should run once, declare the function by name and pass the name.`])
    const sub = await warned(s(`import { svc } from './s.js'\nlet rows = []\nconst off = svc.on('*', () => rows.length)`, '<p>{off}</p>'))
    expect(sub).toEqual([`'const off = svc.on('*', () => rows.length)' re-runs when 'rows.length' changes, read only inside the inline function, so 'svc.on' runs again and is handed a new function each time: an attachment re-attaches, a subscription subscribes again. If 'svc.on' should run once, declare the function by name and pass the name, or declare it with \`var\`. If it is set up for its effect and has a cleanup, it belongs in an \`{@attach}\` on the element it serves, which runs the function the attachment returns before each re-run and on destroy.`])
  })

  it('names {@attach} only for a script const kept for its effect', async () => {
    const value = await warned(s(`import { pick } from './s.js'\nlet rows = []\nconst first = pick(() => rows)[0]`, '<p>{first}</p>'))
    expect(value).toHaveLength(1)
    expect(value[0]).not.toContain('@attach')
  })

  it('is silent with a trigger outside the function, a named function, var, or a callback prop (Q11)', async () => {
    expect(await warned(s(`let items = []\nlet max = 3\nconst cheap = items.filter(i => i.price < max)`, '<p>{cheap.length}{items.filter(i => i < max).length}</p>'))).toEqual([])
    expect(await warned(s(`import { svc } from './s.js'\nlet rows = []\nfunction onServer() { return rows.length }\nconst off = svc.on('*', onServer)`, '<p>{off}</p>'))).toEqual([])
    expect(await warned(s(`import { svc } from './s.js'\nlet rows = []\nvar off = svc.on('*', () => rows.length)`, '<p>{off}</p>'))).toEqual([])
    expect(await warned(s(`import Child from './Child.mesa'\nlet k = 1`, '<Child onpick={() => k} />'))).toEqual([])
  })
})

// Last in the file, the two dev describes: the runtime's dev switch latches on
// at the first dev build.
describe('an imported helper’s unnamed signal read is warned in dev (step 2.2, FJS-D2383)', () => {
  async function devMount(src, store) {
    const ctx = await compileSource(src, { filename: `/D${Math.random()}.mesa`, dev: true, css: false, loc: false, externalSignals: { './store.js': ['level'] } })
    acorn.parse(ctx.result, { ecmaVersion: 'latest', sourceType: 'module' })
    let code = ctx.result.replace(/^import \{ ([^}]+) \} from '\.\/store\.js';$/gm, 'const { $1 } = __store;')
    code = code.replace(/^import\s+.+?from\s+'[^']+';$/gm, '').trim()
    code = code.replace(/^export default\s+/m, 'const __c = ') + '\nreturn __c'
    const Comp = new Function('$$runtime', '__store', code)(runtime, store)
    const host = document.createElement('div')
    const anchor = document.createElement('span')
    host.appendChild(anchor)
    document.body.appendChild(host)
    runtime.mount(anchor, Comp, {})
    await settle()
    return host
  }
  const store = () => {
    const level = runtime.track(1)
    runtime.__dev.r(level, 'session.level', 'let')
    const hidden = runtime.track('x')
    return {
      level: { get: () => runtime.get(level) },
      fmt: (v) => `${v}:${runtime.get(level)}`,
      tag: () => runtime.get(hidden),
      session: { can: (op) => op + runtime.get(level) },
      pass: (v) => v,
    }
  }
  const warnings = async (markup, script = '') => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await devMount(`<script>\nimport { fmt, tag, session, pass } from './store.js'\nlet x = 1\nlet y = 2\n${script}\n</script>\n${markup}`, store())
      await settle()
      return spy.mock.calls.map((c) => c[0]).filter((m) => typeof m === 'string' && m.includes("a function's body is not tracked"))
    } finally { spy.mockRestore() }
  }

  it('names the signal an imported call reads that the binding does not, partial or not (Q8)', async () => {
    expect(await warnings('<p>{fmt(x) + y}</p>')).toEqual([`[Mesa] {fmt(x) + y} will not re-run when 'session.level' changes: the imported 'fmt' read it, and a function's body is not tracked. Pass it to 'fmt' as an argument, or name it in the expression.`])
    expect(await warnings(`<p title={session.can('a')}>x</p>`)).toEqual([`[Mesa] {session.can('a')} will not re-run when 'session.level' changes: the imported 'session.can' read it, and a function's body is not tracked. Pass it to 'session.can' as an argument, or name it in the expression.`])
    expect(await warnings('<p>{tag()}</p>')).toEqual([`[Mesa] {tag()} will not re-run when a signal with no name here changes: the imported 'tag' read it, and a function's body is not tracked. Pass it to 'tag' as an argument, or name it in the expression.`])
  })

  it('is silent when the binding names the read, after the call included, or the helper reads none', async () => {
    expect(await warnings('<p>{pass(x) + y}</p>')).toEqual([])
    expect(await warnings('<p>{fmt(x) + level}</p>', `import { level } from './store.js'`)).toEqual([])
  })

  it('names a watched path an imported call reads that the binding does not (FJS-D2391)', async () => {
    runtime.__dev.r(runtime.track(0), 'on', 'let')
    const prefs = runtime.watchProxy({ currency: 'USD' })
    runtime.watchPath(prefs, 'currency', 'prefs')
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await devMount(`<script>\nimport { money } from './store.js'\nlet x = 1\n</script>\n<p>{money(x)}</p>`, { money: (v) => v + prefs.currency })
      await settle()
      const got = spy.mock.calls.map((c) => c[0]).filter((m) => typeof m === 'string' && m.includes("a function's body is not tracked"))
      expect(got).toEqual([`[Mesa] {money(x)} will not re-run when 'prefs.currency' changes: the imported 'money' read it, and a function's body is not tracked. Pass it to 'money' as an argument, or name it in the expression.`])
    } finally { spy.mockRestore() }
  })

  it('names the read of an import called inside an optional chain', async () => {
    const want = (site) => [`[Mesa] ${site} will not re-run when 'session.level' changes: the imported 'session.can' read it, and a function's body is not tracked. Pass it to 'session.can' as an argument, or name it in the expression.`]
    expect(await warnings(`<p>{session?.can('a')}</p>`)).toEqual(want(`{session?.can('a')}`))
    expect(await warnings(`<p>{session.can?.('a')?.length}</p>`)).toEqual(want(`{session.can?.('a')?.length}`))
  })

  it('names the read of an import used as a template tag, which keeps its site\'s one strings object', async () => {
    const sites = new Set()
    const rate = runtime.track(1)
    runtime.__dev.r(rate, 'rate', 'let')
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const host = await devMount('<script>\nimport { money } from \'./store.js\'\nlet x = 1\n</script>\n<button onclick={() => x++}>+</button><p>{money`n=${x}`}</p>', {
        money: (s, v) => { sites.add(s); return s[0] + v + runtime.get(rate) },
      })
      await click(host, 'button')
      expect(text(host, 'p')).toBe('n=21')
      expect(sites.size).toBe(1)
      const got = spy.mock.calls.map((c) => c[0]).filter((m) => typeof m === 'string' && m.includes("a function's body is not tracked"))
      expect(got).toEqual([`[Mesa] {money\`n=\${x}\`} will not re-run when 'rate' changes: the imported 'money' read it, and a function's body is not tracked. Pass it to 'money' as an argument, or name it in the expression.`])
    } finally { spy.mockRestore() }
  })

  it('is silent when the helper reads a watched path nobody has declared, which fires nothing (FJS-D2391)', async () => {
    const prefs = runtime.watchProxy({ currency: 'USD' })
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const host = await devMount(`<script>\nimport { money } from './store.js'\nlet x = 1\n</script>\n<p>{money(x)}</p>`, { money: (v) => v + prefs.currency })
      await settle()
      expect(text(host, 'p')).toBe('1USD')
      expect(spy.mock.calls.map((c) => c[0]).filter((m) => typeof m === 'string' && m.includes("a function's body is not tracked"))).toEqual([])
    } finally { spy.mockRestore() }
  })

  // A store with `a`, `a.b`, `x` and `y` declared, as other components' `$:` would.
  const watched = async (markup, helpers) => {
    const store = runtime.watchProxy({ a: { b: 1, c: 1 }, x: 1, y: 1 })
    for (const path of ['a', 'a.b', 'x', 'y']) runtime.watchPath(store, path, 'store')
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const fns = helpers(store)
      const host = await devMount(`<script>\nimport { store, ${Object.keys(fns).join(', ')} } from './store.js'\n</script>\n${markup}`, { store, ...fns })
      await settle()
      const warned = spy.mock.calls.map((c) => c[0]).filter((m) => typeof m === 'string' && m.includes("a function's body is not tracked"))
      return { host, store, warned }
    } finally { spy.mockRestore() }
  }

  it('is silent when the binding names an ancestor of the watched path the helper reads, which every write beneath fires', async () => {
    const { host, store, warned } = await watched('<p>{peek(store.a)}</p>', () => ({ peek: (o) => o.b }))
    expect(warned).toEqual([])
    expect(text(host, 'p')).toBe('1')
    store.a.b = 2
    await settle()
    expect(text(host, 'p')).toBe('2')
  })

  it('names a sibling path the helper reads, which the binding\'s own watch does not see', async () => {
    const { warned } = await watched('<p>{other(store.x)}</p>', (store) => ({ other: (v) => v + store.y }))
    expect(warned).toEqual([`[Mesa] {other(store.x)} will not re-run when 'store.y' changes: the imported 'other' read it, and a function's body is not tracked. Pass it to 'other' as an argument, or name it in the expression.`])
  })

  it('is silent on a parent the helper reads when the binding names the child, since reaching the child reads every segment above it', async () => {
    const { host, store, warned } = await watched('<p>{sum(store.a.b)}</p>', (store) => ({ sum: (v) => v + store.a.c }))
    expect(warned).toEqual([])
    expect(text(host, 'p')).toBe('2')
    store.a = { b: 1, c: 5 }
    await settle()
    expect(text(host, 'p')).toBe('6')
    store.a.c = 9
    await settle()
    expect(text(host, 'p')).toBe('10')
  })

  it('leaves a local helper to the compile-time warning, so it is not warned twice', async () => {
    expect(await warnings('<p>{label()}</p>', `const label = () => 'n=' + y`)).toEqual([])
  })
})

describe('a derived const that dropped a closable value is warned in dev (step 2.7)', () => {
  const run = async (script, closable = true) => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const ctx = await compileSource(`<script>\nimport { Conn } from './store.js'\nlet n = 0\n${script}\n</script>\n<p>{c.id}</p><button onclick={() => n++}>+</button>`, { filename: `/L${Math.random()}.mesa`, dev: true, css: false, loc: false })
      let code = ctx.result.replace(/^import \{ ([^}]+) \} from '\.\/store\.js';$/gm, 'const { $1 } = __store;')
      code = code.replace(/^import\s+.+?from\s+'[^']+';$/gm, '').trim()
      code = code.replace(/^export default\s+/m, 'const __c = ') + '\nreturn __c'
      class Conn { constructor(id) { this.id = id } close() {} }
      class Plain { constructor(id) { this.id = id } }
      const Comp = new Function('$$runtime', '__store', code)(runtime, { Conn: closable ? Conn : Plain })
      const host = document.createElement('div')
      const anchor = document.createElement('span')
      host.appendChild(anchor)
      document.body.appendChild(host)
      runtime.mount(anchor, Comp, {})
      await settle()
      await click(host, 'button')
      return { text: text(host, 'p'), warned: spy.mock.calls.map((c) => c[0]).filter((m) => typeof m === 'string' && m.includes('was derived again')) }
    } finally { spy.mockRestore() }
  }

  it('names the const, what it re-derived on, the closer, and var or a $: returning cleanup', async () => {
    const { text: shown, warned } = await run('const c = new Conn(n)')
    expect(shown).toBe('1')
    expect(warned).toEqual([`[Mesa] 'const c' was derived again when 'n' changed, and the value it replaced has 'close()', which nothing called: the old one leaked. Declare it with \`var\` to create it once, or create it in \`$: n, () => { … return () => c.close() }\`, which closes each one before the next.`])
  })

  it('is silent on var, and on a value with nothing to close', async () => {
    expect((await run('var c = new Conn(n)')).warned).toEqual([])
    expect((await run('const c = new Conn(n)', false)).warned).toEqual([])
  })
})
