// derived-write-order.test.js
//
// What a derived value answers BETWEEN a write and the flush, and what `o = o`
// reaches through one. Both are about the same graph: a reader two derivations
// away from a write, or behind a prop, once saw the value from before it.

import { describe, it, expect, afterEach, vi } from 'vitest'
import { compile } from '../src/compiler.js'
import * as runtime from '../src/runtime.js'

const {
  createSignal, createMemo, createWritableSignal, createEffect, createRoot, flushSync, untrack,
} = runtime

async function build(src, imports = {}) {
  const js = (await compile(src, { debug: false, css: false })).result
  const names = [], values = []
  for (const [, name, from] of js.matchAll(/^import\s+(.+?)\s+from\s+'([^']+)';$/gm)) {
    if (from === '@frontierjs/mesa/runtime') continue
    names.push(name)
    values.push(imports[from])
  }
  const code = js
    .replace(/^import\s+.+?from\s+'[^']+';$/gm, '').trim()
    .replace(/^export default\s+/m, 'const __c = ') + '\nreturn __c'
  return new Function('$$runtime', ...names, code)(runtime, ...values)
}

let app
async function show(src, kids = {}) {
  const imports = {}
  for (const [name, kid] of Object.entries(kids)) imports[`./${name}.mesa`] = typeof kid === 'string' ? await build(kid, imports) : kid
  const anchor = document.body.appendChild(document.createElement('span'))
  app = runtime.mount(anchor, await build(src, imports), {})
  flushSync()
  const text = (sel) => document.querySelector(sel).textContent
  const click = (sel = 'button') => { document.querySelector(sel).click(); flushSync() }
  return { text, click }
}

afterEach(() => { app?.destroy?.(); document.body.innerHTML = ''; vi.restoreAllMocks() })

describe('a read between a write and the flush', () => {
  it('U322: a `$:` value read in the handler that wrote its source is fresh', async () => {
    const s = await show(`<script>
      let i = 1; $: s = i * 10; const c = i * 10; let out = ''
      function go() { i = 2; out = s + ',' + c }
    </script><button onclick={go}>x</button><p>{out}</p><u>{s}</u>`)
    s.click()
    expect([s.text('p'), s.text('u')]).toEqual(['20,20', '20'])
  })

  it('U327: a const of a const read there is as fresh as the one it reads', async () => {
    const s = await show(`<script>
      let n = 1; const a = n * 2; const b = a + 1; const c = b + 1; let out = ''
      function go() { n = 5; out = a + ',' + b + ',' + c }
    </script><button onclick={go}>x</button><p>{out}</p><u>{c}</u>`)
    s.click()
    expect([s.text('p'), s.text('u')]).toEqual(['10,11,12', '12'])
  })

  it('through a mix of both kinds, whichever is read first', () => {
    const [n, setN] = createSignal(1)
    const a = createMemo(() => n() * 2)
    const [w] = createWritableSignal(() => a() + 1)
    const d = createMemo(() => w() * 10)
    createRoot(() => createEffect(() => d()))
    setN(2)
    expect([d(), w(), a()]).toEqual([50, 5, 4])
    setN(3)
    expect([a(), w(), d()]).toEqual([6, 7, 70])
  })

  it('computes once, so the object a handler read is the one the page shows', () => {
    const [n, setN] = createSignal(1)
    let runs = 0, seen, effects = 0
    const a = createMemo(() => n() * 2)
    const b = createMemo(() => { runs++; return { v: a() } })
    createRoot(() => createEffect(() => { effects++; seen = b() }))
    setN(2)
    const read = b()
    flushSync()
    expect(seen).toBe(read)
    expect([runs, effects]).toEqual([2, 2])
  })

  it('an upstream that lands on the same value recomputes nothing below it', () => {
    const [n, setN] = createSignal(1)
    let runs = 0
    const pos = createMemo(() => n() > 0)
    const b = createMemo(() => { runs++; return { v: pos() } })
    createRoot(() => createEffect(() => b()))
    const before = b()
    setN(2)
    expect(b()).toBe(before)
    flushSync()
    expect(runs).toBe(1)
  })

  it('a dependency the first one guards is not computed to answer', () => {
    const [user, setUser] = createSignal({ name: 'a' })
    const has = createMemo(() => !!user())
    const name = createMemo(() => user().name)
    const label = createMemo(() => (has() ? name() : 'none'))
    createRoot(() => createEffect(() => label()))
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    setUser(null)
    expect(label()).toBe('none')
    flushSync()
    expect(errors).not.toHaveBeenCalled()
  })

  it('an upstream that throws reaches the reader, and clears when it recovers', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const [n, setN] = createSignal(1)
    const a = createMemo(() => { if (n() === 2) throw new Error('two'); return n() })
    const b = createMemo(() => a() + 1)
    let seen
    createRoot(() => createEffect(() => { seen = b() }))
    setN(2)
    expect(() => b()).toThrow('two')
    flushSync()
    setN(3)
    expect(b()).toBe(4)
    flushSync()
    expect(seen).toBe(4)
  })
})

describe('U324: the last write in program order wins (RULE 14a)', () => {
  it('a manual write after its dependency moved holds', async () => {
    const s = await show(`<script>
      let cities = ['a', 'b']; $: sel = cities[0]
      const both = sel + '!'
      function go() { cities = ['c', 'd']; sel = cities[1] }
    </script><button onclick={go}>x</button><p>{sel}</p><u>{both}</u>`)
    s.click()
    expect([s.text('p'), s.text('u')]).toEqual(['d', 'd!'])
  })

  it('a dependency moving after the manual write takes over', () => {
    const [i, setI] = createSignal(1)
    const [s, setS] = createWritableSignal(() => i() * 10)
    setS(99); setI(2)
    expect(s()).toBe(20)
    flushSync()
    expect(s()).toBe(20)
    setI(3); setS(99); setI(4); flushSync()
    expect(s()).toBe(40)
  })

  it('an override gives way even where the derivation lands on its old value', () => {
    const [i, setI] = createSignal(1)
    const [s, setS] = createWritableSignal(() => i() > 0)
    setS(false); flushSync()
    setI(2); flushSync()
    expect(s()).toBe(true)
  })

  it('holds through a const between them, and follows what the derivation reads now', () => {
    const [on, setOn] = createSignal(true)
    const [b, setB] = createSignal('b')
    const which = createMemo(() => on())
    const [s, setS] = createWritableSignal(() => (which() ? 'a' : b()))
    setOn(false); setS('mine'); flushSync()
    expect(s()).toBe('mine')
    setB('b2'); flushSync()
    expect(s()).toBe('b2')
  })

  it('holds over a derivation that throws', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const [xs, setXs] = createSignal([1])
    const [s, setS] = createWritableSignal(() => xs()[0])
    setXs(null); setS('mine'); flushSync()
    expect(s()).toBe('mine')
    expect(errors).not.toHaveBeenCalled()
    setXs([2]); flushSync()
    expect(s()).toBe(2)
  })

  it('a throw nothing wrote over is reported once and the last value stays', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const [xs, setXs] = createSignal([1])
    const [s] = createWritableSignal(() => xs()[0])
    setXs(null)
    expect(s()).toBe(1)
    flushSync()
    expect(errors).toHaveBeenCalledTimes(1)
  })

  it('runs the statement with nobody reading it', () => {
    const [i, setI] = createSignal(1)
    const log = []
    createWritableSignal(() => log.push(i()))
    setI(2); flushSync()
    expect(log).toEqual([1, 2])
  })
})

describe('U325: `o = o` through a derived value that answers the same object', () => {
  it('reaches a const over an element, and a const over that', async () => {
    const s = await show(`<script>
      let items = [{ n: 1, tags: ['a'] }]; const first = items[0]; const tags = first.tags; $: own = items[0]
      function go() { items[0].n = 5; items[0].tags.push('b'); items = items }
    </script><button onclick={go}>x</button><p>{first.n}</p><u>{tags.length}</u><i>{own.n}</i>`)
    s.click()
    expect([s.text('p'), s.text('u'), s.text('i')]).toEqual(['5', '2', '5'])
  })

  it('wakes nobody behind a primitive that did not change, nor on a later plain write', () => {
    const [o, setO] = createSignal({ n: 1, inner: {} })
    const [t, setT] = createSignal(0)
    const n = createMemo(() => o().n)
    const inner = createMemo(() => (t(), o().inner))
    const runs = { n: 0, inner: 0 }
    createRoot(() => {
      createEffect(() => { n(); runs.n++ })
      createEffect(() => { inner(); runs.inner++ })
    })
    setO(untrack(o), true); flushSync()
    expect(runs).toEqual({ n: 1, inner: 2 })
    setT(1); flushSync()
    expect(runs).toEqual({ n: 1, inner: 2 })
  })

  it('a handler that announces its own change is not woken by it', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const s = await show(`<script>
      let items = [{ n: 1 }]; let runs = 0; const first = items[0]
      $: first, () => { runs++; items[0].n++; items = items }
    </script><button onclick={() => (items = [{ n: 10 }])}>x</button><p>{first.n}</p><u>{runs}</u>`)
    s.click()
    expect([s.text('p'), s.text('u')]).toEqual(['11', '1'])
    expect(errors).not.toHaveBeenCalled()
  })
})

describe('U452: `o = o` in the parent reaches a child holding it', () => {
  const LEN = '<script>export let rows; export let label = ""</script><i>{rows.length}{label}</i>'

  it('as a prop, through a grandchild, a spread and an {#each} row', async () => {
    const s = await show(`<script>
      import Len from './Len.mesa'
      import Mid from './Mid.mesa'
      import Pass from './Pass.mesa'
      import Row from './Row.mesa'
      let rows = [{ n: 1 }]
    </script>
    <button onclick={() => { rows[0].n = 7; rows.push({ n: 2 }); rows = rows }}>x</button>
    <p><Len {rows} /></p><u><Mid {rows} /></u><s><Pass {rows} /></s><em>{#each rows as row}<Row {row} />{/each}</em>`, {
      Len: LEN,
      Mid: `<script>import Len from './Len.mesa'; export let rows</script><Len {rows} />`,
      Pass: `<script>import Len from './Len.mesa'</script><Len {...$attributes} />`,
      Row: '<script>export let row</script><b>{row.n}</b>',
    })
    s.click()
    expect([s.text('p'), s.text('u'), s.text('s'), s.text('em')]).toEqual(['2', '2', '2', '72'])
  })

  it('leaves a primitive or an object the child replaced alone (FJS-2589)', async () => {
    const s = await show(`<script>
      import Kid from './Kid.mesa'
      let rows = [1]; let name = 'old'; let opts = { v: 'old' }
    </script>
    <button id="go" onclick={() => { rows.push(2); rows = rows; opts = opts }}>x</button>
    <Kid {rows} {name} {opts} />`, {
      Kid: `<script>export let rows; export let name; export let opts
        function edit() { name = 'mine'; opts = { v: 'mine' } }</script>
        <button id="edit" onclick={edit}>e</button><p>{rows.length} {name} {opts.v}</p>`,
    })
    s.click('#edit')
    s.click('#go')
    expect(s.text('p')).toBe('2 mine mine')
  })

  it('reaches a child whose own `$:` watches the prop', async () => {
    const s = await show(`<script>
      import Kid from './Kid.mesa'
      let o = { n: 1 }
    </script><button onclick={() => { o.n = 2; o = o }}>x</button><Kid {o} />`, {
      Kid: '<script>export let o; $: o.n; const m = o.n * 10</script><p>{o.n},{m}</p>',
    })
    s.click()
    expect(s.text('p')).toBe('2,20')
  })

  it('does not echo a bound child its own `o = o`', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const s = await show(`<script>
      import Kid from './Kid.mesa'
      let rows = [2, 1]
    </script><button onclick={() => (rows = [3, 2, 1])}>x</button><u>{rows.join('')}</u><Kid bind:rows />`, {
      Kid: `<script>export let rows; let runs = 0
        $: rows, () => { runs++; rows.sort(); rows = rows }</script><p>{rows.join('')},{runs}</p>`,
    })
    s.click()
    expect([s.text('p'), s.text('u')]).toEqual(['123,1', '123'])
    expect(errors).not.toHaveBeenCalled()
  })
})

describe('U431: asking a watched object which keys it has', () => {
  it('follows a key added and one deleted', async () => {
    const s = await show(`<script>
      let store = {}; $: store
      const spread = { ...store }
    </script>
    <button id="add" onclick={() => (store.k = 1)}>a</button><button id="del" onclick={() => delete store.k}>d</button>
    <u>{'k' in store}</u><b>{JSON.stringify(spread)}</b>`)
    const all = () => ['u', 'b'].map(s.text)
    expect(all()).toEqual(['false', '{}'])
    s.click('#add')
    expect(all()).toEqual(['true', '{"k":1}'])
    s.click('#del')
    expect(all()).toEqual(['false', '{}'])
  })

  it('in markup, by a call the watched object is handed to or called on', async () => {
    const s = await show(`<script>
      let store = {}, list = ['a']; $: (store, list)
      const fmt = (o) => Object.entries(o).join(';')
    </script>
    <button onclick={() => { store.k = 1; list.push('b') }}>a</button>
    <u>{Object.keys(store).length}</u><b>{fmt(store)}</b><i>{list.join('-')}</i><s>{new Set(list).size}</s>`)
    const all = () => ['u', 'b', 'i', 's'].map(s.text)
    expect(all()).toEqual(['0', '', 'a', '1'])
    s.click()
    expect(all()).toEqual(['1', 'k,1', 'a-b', '2'])
  })

  it('and a call handed an object nothing watches stays as it was', async () => {
    const s = await show(`<script>
      let plain = { n: 1 }
      const fmt = (o) => o.n
    </script><button onclick={() => { plain.n = 2 }}>x</button><u>{fmt(plain)}</u>`)
    s.click()
    expect(s.text('u')).toBe('1')
  })

  it('from an effect, by Object.keys, Object.hasOwn and for…in', () => {
    const p = runtime.watchProxy({ a: { n: 1 } })
    runtime.watchPath(p, '')
    const seen = {}
    createRoot(() => {
      createEffect(() => { seen.keys = Object.keys(p).join() })
      createEffect(() => { seen.own = Object.hasOwn(p, 'b') })
      createEffect(() => { seen.each = ''; for (const k in p) seen.each += k })
    })
    p.b = 1; flushSync()
    expect(seen).toEqual({ keys: 'a,b', own: true, each: 'ab' })
    delete p.b; flushSync()
    expect(seen).toEqual({ keys: 'a', own: false, each: 'a' })
  })

  it('a watch on one path follows `in` for that path and no other', () => {
    const p = runtime.watchProxy({})
    runtime.watchPath(p, 'k')
    const runs = { k: 0, z: 0 }
    createRoot(() => {
      createEffect(() => { void ('k' in p); runs.k++ })
      createEffect(() => { void ('z' in p); runs.z++ })
    })
    p.k = 1; flushSync()
    expect(runs).toEqual({ k: 2, z: 1 })
  })
})
