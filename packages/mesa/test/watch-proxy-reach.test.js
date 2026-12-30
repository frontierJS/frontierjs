/**
 * Which reads a `$:` reaches: an import another component watches, a prop bag,
 * a value handed over whole. With the warnings for a write nothing hears, what
 * a `<script module>` may hold, and what a watch proxy hands back.
 *
 * Trap: each module is written to the package root so its runtime imports
 * resolve, and removed after the run.
 */
// @vitest-environment happy-dom
import { describe, it, expect, afterAll, beforeEach } from 'vitest'
import { writeFileSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import * as acorn from 'acorn'
import { compile } from '../src/compiler.js'
import { mount, hydrate, flushSync, watchProxy, track, get, set } from '../src/runtime.js'
import { renderToHTML } from '../src/render.js'

const written = []
let n = 0

const src = (script, markup) => `<script>\n${script}\n</script>\n${markup}`
const build = (source, options) => compile(source, { filename: '/x/T.mesa', css: false, warning: () => {}, ...options })
const errorsOf = async (source) => (await build(source)).analysis.errors.map((e) => e.message ?? e)
const warningsOf = async (script, markup) => (await build(src(script, markup))).analysis.warnings
const settle = async () => { flushSync(); await new Promise((r) => setTimeout(r, 5)); flushSync() }

function file(code) {
  const name = `_tmp_reach_${process.pid}_${n++}.mjs`
  writeFileSync(path.join(process.cwd(), name), code)
  written.push(name)
  return './' + name
}
const load = (name) => import('file://' + path.join(process.cwd(), name))

// `swaps` names the file each relative import resolves to.
async function component(source, options, swaps = {}) {
  let { result, analysis } = await build(source, options)
  expect(analysis.errors).toEqual([])
  acorn.parse(result, { ecmaVersion: 'latest', sourceType: 'module' })
  result = result
    .replace(/'@frontierjs\/mesa\/runtime\/server'/g, `'./src/runtime-server.js'`)
    .replace(/'@frontierjs\/mesa\/runtime'/g, `'./src/runtime.js'`)
  for (const [from, to] of Object.entries(swaps)) result = result.replaceAll(`'${from}'`, `'${to}'`)
  return (await load(file(result))).default
}

function place(Component, props = {}) {
  const host = document.body.appendChild(document.createElement('div'))
  mount(host.appendChild(document.createElement('span')), Component, { props })
  flushSync()
  return {
    host,
    q: (sel) => host.querySelector(sel),
    text: () => host.textContent.trim(),
    async click(sel = 'button') { host.querySelector(sel).click(); await settle() },
  }
}
const show = async (script, markup, props) => place(await component(src(script, markup)), props)

// A reader that watches nothing, beside a component whose `$: store` arms every path.
async function besideAWatcher(script, markup) {
  const store = file(`export const store = { a: 1, b: { title: 'one' } }\n// ${n}`)
  const swaps = { './store.js': store }
  const watcher = place(await component(src(`import { store } from './store.js'\n$: store\nfunction write() { store.a = 2; store.b = { title: 'two' } }`, '<button onclick={write}>w</button>'), {}, swaps))
  const reader = place(await component(src(`import { store } from './store.js'\n${script}`, markup), {}, swaps))
  await settle()
  const before = reader.text()
  await watcher.click()
  await settle()
  return { reader, before }
}

afterAll(() => { for (const f of written) try { unlinkSync(f) } catch {} })
beforeEach(() => { document.body.innerHTML = ''; globalThis.__log = [] })

describe('an import another component watches', () => {
  it.each([
    ['a path', '', '<p>{store.a}</p>', '2'],
    ['a destructured name', 'const { a } = store', '<p>{a}</p>', '2'],
    ['a hole with nested objects', '', '<p>{JSON.stringify({ a: { b: store.a } })}</p>', '{"a":{"b":2}}'],
    ['a hole with a brace in a string', '', '<p>{store.a + "{"}</p>', '2{'],
    ['a hole with a block in a callback', 'let xs = [1]', '<p>{xs.map(() => { if (1) { return store.a } })}</p>', '2'],
  ])('is followed through %s', async (_, script, markup, want) => {
    expect((await besideAWatcher(script, markup)).reader.text()).toBe(want)
  })

  it('is followed through bind:value and a spread', async () => {
    expect((await besideAWatcher('', '<input bind:value={store.a}>')).reader.q('input').value).toBe('2')
    expect((await besideAWatcher('', '<p {...store.b}>x</p>')).reader.q('p').getAttribute('title')).toBe('two')
  })

  it('is not proxied for a bind:this, whose node a proxy would break', async () => {
    const { result } = await build(src(`import { store } from './store.js'`, '<p bind:this={store.el}>x</p>'))
    expect(result).not.toContain('watchProxy')
  })

  it('reloads an awaited const that names its path', async () => {
    const markup = '<mesa:boundary><p>{d}</p>{#snippet failed(e)}{/snippet}</mesa:boundary>'
    for (const own of ['', '$: store.a\n']) {
      const { reader, before } = await besideAWatcher(`${own}const load = async (x) => x\nconst d = await load(store.a)`, markup)
      expect([before, reader.text()]).toEqual(['1', '2'])
    }
  })
})

it('an awaited const reloads when an external signal it names moves', async () => {
  const signal = track({ id: 7 })
  globalThis.__signal = { get: () => get(signal) }
  const ext = file('export const params = globalThis.__signal')
  const C = await component(src(`import { params } from './ext.js'\nconst load = async (x) => x\nconst d = await load(params.id)`,
    '<mesa:boundary><p>{d}</p>{#snippet failed(e)}{/snippet}</mesa:boundary>'), { externalSignals: { './ext.js': ['params'] } }, { './ext.js': ext })
  const c = place(C)
  await settle()
  expect(c.text()).toBe('7')
  set(signal, { id: 8 })
  await settle()
  expect(c.text()).toBe('8')
})

describe('a watch on the prop and attribute bags', () => {
  it('hears an attribute it does not declare', async () => {
    const child = file((await build(src('$: $.attributes.id, (v) => __log.push(v)', '<i>x</i>'))).result.replace(/'@frontierjs\/mesa\/runtime'/g, `'./src/runtime.js'`))
    const c = place(await component(src(`import Child from './Child.mesa'\nlet n = 1`, '<Child id={n}/><button onclick={() => n++}>b</button>'), {}, { './Child.mesa': child }))
    await c.click()
    expect(__log).toEqual([2])
  })

  it('refuses a bare attribute, which is live already', async () => {
    expect(await errorsOf(src('$: $.attributes.id', 'x'))).toEqual([expect.stringContaining(`'$: $.attributes.id' watches nothing: a read`)])
    expect(await errorsOf(src('let a = {}\n$: (a.b, $attributes.id)', 'x'))).toEqual([expect.stringContaining('watches nothing')])
  })

  it.each(['$: $.props.q, (v) => v', '$: $props.q, (v) => v', '$: { $.props.q, (v) => v }', '$: $.props.q'])('refuses %s, a snapshot, and names the prop', async (line) => {
    expect(await errorsOf(src(`export let q = 1\n${line}`, '{q}'))).toEqual([expect.stringContaining(`Declare the prop and watch it: 'export let q' and '$: q, () => { … }'`)])
  })
})

it.each([
  ['a default the script computes', 'const base = { id: 1 }\nexport let v = base'],
  ['a top-level reassignment', 'let v = { id: 1 }\nv = { id: 2 }'],
  ['a literal default', 'export let v = { id: 1 }'],
])('a watch handler waits for a change over %s', async (_, script) => {
  const c = await show(`${script}\n$: v.id, (id) => __log.push(id)`, '<p>{v.id}</p><button onclick={() => { v = { id: 9 } }}>b</button>')
  await settle()
  expect(__log).toEqual([])
  await c.click()
  expect(__log).toEqual([9])
})

it('a watched path under a value handed whole to a call re-runs the call', async () => {
  const store = file(`export const store = { a: 1 }; export const fmt = (s) => 'v' + s.a`)
  const c = place(await component(src(`import { store, fmt } from './x.js'\nconst own = { a: 1 }\n$: store.a\n$: own.a\nconst d = fmt(store)`,
    '<p>{fmt(store)} {fmt(own)} {d}</p><button onclick={() => { store.a++; own.a++ }}>b</button>'), {}, { './x.js': store }))
  await c.click()
  expect(c.q('p').textContent).toBe('v2 v2 v2')
})

describe('a write nothing hears is warned about', () => {
  const button = '<button onclick={f}>x</button>'
  const user = `let user = { name: 'a', age: 1 }\n$: user.name\n`

  it('when the $: watches another field', async () => {
    expect(await warningsOf(`${user}function f() { user.age = 2 }`, `{user.age}${button}`)).toEqual([expect.stringContaining('MUTATION_NOT_RENDERED: {user.age}')])
    expect(await warningsOf(`${user}function f() { user.name = 'b' }`, `{user.name}${button}`)).toEqual([])
  })

  it('when only a derived const reads it', async () => {
    const script = `let a = [1]\nconst count = a.length\n`
    expect(await warningsOf(`${script}function f() { a.push(1) }`, `{count}${button}`)).toEqual([expect.stringContaining(`'const count = a.length' will not re-run`)])
    expect(await warningsOf(`${script}function f() { a.push(1); a = a }`, `{count}${button}`)).toEqual([])
    expect(await warningsOf(`let u = { x: 1, y: 1 }\nconst d = u.x + 1\nfunction f() { u.y = 2 }`, `{d}${button}`)).toEqual([])
  })
})

describe('<script module>', () => {
  const both = (module, script, markup = '{x}') => `<script module>\n${module}\n</script>\n<script>\n${script}\n</script>\n${markup}`

  it('may write $.onMount in a comment, and have a $ of its own', async () => {
    for (const code of ['// there is no $.onMount here\nexport const x = 1', 'const price$ = { every() {} }\nprice$.every(1)',
      `import $ from 'jquery'\n$.slide()`, 'export const f = ($) => $.focus()', `export const x = '$.tick'`]) {
      expect(await errorsOf(`<script module>\n${code}\n</script><p>a</p>`)).toEqual([])
    }
  })

  it('may not reach through the component door', async () => {
    await expect(build('<script module>\nexport const f = () => $.onMount(() => 1)\n</script><p>a</p>')).rejects.toThrow(/'\$\.onMount' is not available/)
  })

  it('shares an import written in both scripts', async () => {
    const dep = file('export const x = 1; export const z = 3')
    const C = await component(both(`import { x } from './x.js'\nexport const y = x`, `import { x, z } from './x.js'`, '<p>{x}{z}</p>'), {}, { './x.js': dep })
    expect(place(C).text()).toBe('13')
  })

  it('refuses one name for two things', async () => {
    const clash = [expect.stringContaining(`'x' is imported in <script> and declared in <script module>`)]
    expect(await errorsOf(both(`import { x } from './a.js'`, `import { x } from './b.js'`))).toEqual(clash)
    expect(await errorsOf(both('export const x = 1', `import { x } from './b.js'`))).toEqual(clash)
    expect(await errorsOf(both('export const x = 1', 'let x = 2'))).toEqual([])
  })
})

describe('a hydratable page', () => {
  async function adopt(source) {
    const Server = await component(source, { target: 'server', hydratable: true })
    const Client = await component(source, { hydratable: true })
    const root = document.body.appendChild(document.createElement('div'))
    const html = await renderToHTML(Server, {}, { target: 'server', hydratable: true })
    root.innerHTML = html.html ?? html
    const first = root.querySelector('b')
    hydrate(root, Client, { props: {} })
    flushSync()
    return { root, adopted: root.querySelector('b') === first }
  }

  it('is adopted with a constant attribute written over several lines', async () => {
    expect((await adopt(src('const cond = true\nlet n = 1', `<div><b>{n}</b><p title={cond\n ? 'a'\n : 'b'}>q</p></div>`))).adopted).toBe(true)
  })

  it('is adopted with a constant spread, whose handler is attached', async () => {
    const { root, adopted } = await adopt(src(`const t = { title: 'v', onclick: () => n++ }\nlet n = 1`, '<a {...t}>k</a><b>{n}</b>'))
    expect(adopted).toBe(true)
    root.querySelector('a').click()
    flushSync()
    expect(root.querySelector('b').textContent).toBe('2')
  })

  it.each(['table[id].p', 'load(table[id].p)', 'table[id]?.p'])('re-runs {#await %s} when the key moves', async (expr) => {
    const { root } = await adopt(src(`const table = { 1: { p: Promise.resolve('one') }, 2: { p: Promise.resolve('two') } }\nconst load = (x) => x\nlet id = 1`,
      `<b>b</b><p>{#await ${expr}}w{:then v}{v}{/await}</p><button onclick={() => id = 2}>x</button>`))
    await settle()
    expect(root.querySelector('p').textContent).toBe('one')
    root.querySelector('button').click()
    await settle()
    expect(root.querySelector('p').textContent).toBe('two')
  })
})

it('a handle inside a literal is live, and a plain value beside it is not', async () => {
  const live = async (markup, decl) => /\$\$runtime\.render\(/.test((await build(src(`import { presence } from '@frontierjs/sierra/presence'\n${decl}`, markup))).result)
  const object = 'const X = { here: presence(), w: Math.max(1, 2), k: 1, get g() { return 1 } }'
  expect(await live('<p>{X.here.count}</p>', object)).toBe(true)
  expect(await live('<p>{X.g}</p>', object)).toBe(true)
  expect(await live('<p>{X[0].count}</p>', 'const X = [presence()]')).toBe(true)
  expect(await live('<p>{X[k].count}</p>', `${object}\nconst k = 'here'`)).toBe(true)
  expect(await live('<p>{X.w} {X.k}</p>', object)).toBe(false)
  expect(await live('<p>{X[k]}</p>', `const X = { w: Math.max(1, 2) }\nconst k = 'w'`)).toBe(false)
  expect(await live('<p>{X.a.b}</p>', 'const X = { a: { b: 1 } }')).toBe(false)
})

describe('a watch proxy', () => {
  it('hands a platform object back unwrapped, so its methods run', () => {
    const p = watchProxy({ q: new URLSearchParams('a=1'), ref: new WeakRef({}), gen: (function* () { yield 1 })(), h: new Headers({ a: '1' }), at: new URL('http://x/y'), el: document.createElement('p') })
    expect([p.q.get('a'), typeof p.ref.deref(), p.gen.next().value, p.h.get('a'), p.at.pathname, p.el.tagName]).toEqual(['1', 'object', 1, '1', '/y', 'P'])
  })

  it('still watches an object of an app class', () => {
    class Cart { items = [] }
    const raw = new Cart()
    expect(watchProxy({ cart: raw }).cart).not.toBe(raw)
  })

  it('finds a raw object in a watched array, and its proxy', () => {
    const item = { id: 1 }
    const p = watchProxy({ items: [{ id: 0 }, item] })
    expect([p.items.indexOf(item), p.items.includes(item), p.items.lastIndexOf(item), p.items.indexOf(p.items[1])]).toEqual([1, true, 1, 1])
    expect([p.items.indexOf({ id: 1 }), p.items.includes({})]).toEqual([-1, false])
  })

  it('prints $.inspect again on a deep write', async () => {
    const C = await component(src('let store = { u: { a: 1 } }\n$: store\n$.inspect(store).with((_, [s]) => __log.push(s.u.a))', '<button onclick={() => { store.u.a = 2 }}>b</button>'), { dev: true })
    const c = place(C)
    await c.click()
    expect(__log).toEqual([1, 2])
  })
})

it('scopes a selector ending in :placeholder-shown', async () => {
  const { css, result } = await compile('<div class="f"><input></div><style>.f :placeholder-shown { color: red } .f input::placeholder { color: blue }</style>', { filename: '/x/T.mesa', warning: () => {} })
  const text = (css?.result ?? '') + result
  expect(text).toMatch(/:placeholder-shown\.[\w-]+/)
  expect(text).toMatch(/input\.[\w-]+::placeholder/)
})

describe('a value handed whole to a call', () => {
  it('follows every watched field of a let, one level down too', async () => {
    const c = await show(`let user = { name: 'a', age: 1, home: { city: 'x' } }\n$: user.name\n$: user.age\n$: user.home.city\nconst fmt = (u) => u.name + u.age\nconst at = (h) => h.city`,
      `<p>{fmt(user)}</p><i>{at(user.home)}</i><button id="n" onclick={() => { user.name = 'b' }}>n</button><button id="g" onclick={() => { user.age = 2 }}>g</button><button id="c" onclick={() => { user.home.city = 'y' }}>c</button>`)
    await c.click('#n')
    expect(c.q('p').textContent).toBe('b1')
    await c.click('#g')
    expect(c.q('p').textContent).toBe('b2')
    await c.click('#c')
    expect(c.q('i').textContent).toBe('y')
  })
})
