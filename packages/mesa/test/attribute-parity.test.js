// @vitest-environment happy-dom
/*
 * What a spread or attribute value means, on the DOM path and the server's.
 */
import { describe, it, expect, afterAll } from 'vitest'
import { writeFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { compileSource } from '../src/compiler.js'
import { mount, flushSync } from '../src/runtime.js'
import { renderToHTML } from '../src/render.js'

const DIR = path.resolve(import.meta.dirname, '..')
const made = []
afterAll(() => made.forEach((f) => rmSync(f, { force: true })))
let n = 0

async function build(source, options = {}, children = {}) {
  const ctx = await compileSource(source, { filename: 'T.mesa', css: false, debug: false, ...options })
  expect(ctx.analysis.errors).toEqual([])
  let code = ctx.result.replace(/(['"])@frontierjs\/mesa\/runtime\1/g, `'${path.join(DIR, 'src/runtime.js')}'`)
  for (const [name, child] of Object.entries(children)) {
    code = code.replace(new RegExp(`(['"])\\./${name}\\.mesa\\1`, 'g'), `'${(await build(child, options)).file}'`)
  }
  const file = path.join(DIR, `_attrs_${process.pid}_${n++}.mjs`)
  writeFileSync(file, code)
  made.push(file)
  return { file, Component: (await import('file://' + file)).default }
}

async function show(source, children) {
  const { Component } = await build(source, {}, children)
  const host = document.body.appendChild(document.createElement('div'))
  mount(host.appendChild(document.createElement('span')), Component, { props: {} })
  flushSync()
  const q = (s) => host.querySelector(s)
  return { q, click: (s = 'u') => { q(s).click(); flushSync() } }
}

async function served(source) {
  const { Component } = await build(source, { target: 'server' })
  const out = await renderToHTML(Component, {}, { target: 'server' })
  const box = document.createElement('div')
  box.innerHTML = typeof out === 'string' ? out : out.html
  return (s) => box.querySelector(s)
}

/** The same source on both paths. */
async function both(source) {
  return [(await show(source)).q, await served(source)]
}

const script = (decl, markup) => `<script>${decl}</script>\n${markup}`

describe('a boolean attribute', () => {
  it('is off for 0, the empty string and NaN, on for 1', async () => {
    for (const q of await both(script(`let z=0, e='', x=NaN, y=1`,
      `<ul hidden={z}></ul><button disabled={e}>b</button><input required={x} readonly={y}>`))) {
      expect(q('ul').hasAttribute('hidden')).toBe(false)
      expect(q('button').hasAttribute('disabled')).toBe(false)
      expect(q('input').hasAttribute('required')).toBe(false)
      expect(q('input').hasAttribute('readonly')).toBe(true)
    }
  })

  it('means the same from a spread, by its attribute or property name', async () => {
    for (const q of await both(script(`let v={readOnly:false, noValidate:false, inert:false, disabled:0}`,
      `<input {...v}>`))) {
      for (const name of ['readonly', 'novalidate', 'inert', 'disabled']) expect(q('input').hasAttribute(name)).toBe(false)
    }
  })
})

describe('a spread', () => {
  it('writes className and htmlFor as class and for', async () => {
    for (const q of await both(script(`let v={className:'x', htmlFor:'y'}`, `<label class="m" {...v}>a</label>`))) {
      const label = q('label')
      expect([...label.classList]).toEqual(expect.arrayContaining(['m', 'x']))
      expect(label.getAttribute('for')).toBe('y')
      expect(label.hasAttribute('classname')).toBe(false)
    }
  })

  it('sets an object on a custom element whose property is a class field', async () => {
    customElements.define('x-field', class extends HTMLElement { data = null })
    const c = await show(script(`let o={data:{a:1}}`, `<x-field {...o}></x-field>`))
    expect(c.q('x-field').data).toEqual({ a: 1 })
  })

  it('keeps an object value on an option', async () => {
    globalThis.__picked = null
    const c = await show(script(`const b={id:2}; let sel; $: globalThis.__picked = sel`,
      `<select bind:value={sel}><option value="a">A</option><option {...{value: b}}>B</option></select>`))
    const s = c.q('select')
    s.selectedIndex = 1
    s.dispatchEvent(new Event('change', { bubbles: true }))
    await new Promise((r) => setTimeout(r))
    expect(globalThis.__picked).toEqual({ id: 2 })
  })

  it('loses to an attribute written after it, on every update', async () => {
    const c = await show(script(`let s={id:'s'}; let d='dyn'`,
      `<u onclick={()=>s={id:'s2'}}>u</u><p {...s} id={d}>x</p>`))
    expect(c.q('p').id).toBe('dyn')
    c.click()
    expect(c.q('p').id).toBe('dyn')
  })

  it('loses to a later spread when the earlier one changes', async () => {
    const c = await show(script(`let a={title:'a', lang:'en'}; let s={title:'s'}`,
      `<u onclick={()=>a={title:'a2', lang:'fr'}}>u</u><p {...a} {...s}>x</p>`))
    c.click()
    expect([c.q('p').title, c.q('p').lang]).toEqual(['s', 'fr'])
  })

  it('gives back what the element was written with when a key leaves', async () => {
    const c = await show(script(`let s={'data-a':'2', style:'color: red'}`,
      `<u onclick={()=>s={}}>u</u><p data-a="1" style="margin: 0px" {...s}>x</p>`))
    expect(c.q('p').getAttribute('data-a')).toBe('2')
    c.click()
    expect(c.q('p').getAttribute('data-a')).toBe('1')
    expect(c.q('p').style.margin).toBe('0px')
    expect(c.q('p').style.color).toBe('')
  })

  it('returns a child prop to its default when the key leaves', async () => {
    const c = await show(script(`import C from './C.mesa'; let sp={x:'s', count:5}`,
      `<u onclick={()=>sp={}}>u</u><C {...sp}/>`),
    { C: script(`export let x='d'; export let count=0`, `<i>{x}|{count}</i>`) })
    expect(c.q('i').textContent).toBe('s|5')
    c.click()
    expect(c.q('i').textContent).toBe('d|0')
  })
})

describe('style:', () => {
  it('false takes the property off', async () => {
    const c = await show(script(`let on=true`, `<u onclick={()=>on=false}>u</u><p style:color={on && 'red'}>x</p>`))
    c.click()
    expect(c.q('p').style.color).toBe('')
  })

  it('null takes off the written declaration', async () => {
    for (const q of await both(script(`let v=null`, `<p style="color: red; top: 0px" style:color={v}>x</p>`))) {
      expect(q('p').style.color).toBe('')
      expect(q('p').style.top).toBe('0px')
    }
  })

  it('cannot add a second declaration from its value', async () => {
    const q = await served(script(`let v='red; position:fixed'`, `<p style:color={v}>x</p>`))
    expect(q('p').getAttribute('style') ?? '').not.toContain('fixed')
  })
})

describe('bind: on a form control', () => {
  it('shows the placeholder option while there is no value', async () => {
    const c = await show(script(`let a; let b=null`,
      `<select id="a" bind:value={a}><option value="">Choose</option><option>x</option></select>` +
      `<select id="b" bind:value={b}><option value="">Choose</option><option>x</option></select>`))
    expect([c.q('#a').selectedIndex, c.q('#b').selectedIndex]).toEqual([0, 0])
  })

  it.each(['', '-0', '1.0'])('leaves a number box reading %j as typed', async (typed) => {
    const c = await show(script(`let q=5`, `<input type="number" bind:value={q}>`))
    const input = c.q('input')
    const native = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')
    const writes = []
    Object.defineProperty(input, 'value', { configurable: true, get: () => typed, set: (v) => writes.push(v) })
    Object.defineProperty(input, 'valueAsNumber', { configurable: true, get: () => (typed === '' ? NaN : Number(typed)) })
    input.dispatchEvent(new Event('input'))
    flushSync()
    Object.defineProperty(input, 'value', native)
    expect(writes).toEqual([])
  })
})

describe('bind:value on a range', () => {
  it('is written again when its bounds move', async () => {
    const c = await show(script(`let v=150; let max=100`,
      `<u onclick={()=>max=200}>u</u><input type="range" bind:value={v} max={max}>`))
    const input = c.q('input')
    const writes = []
    Object.defineProperty(input, 'value', { configurable: true, get: () => '100', set: (x) => writes.push(x) })
    Object.defineProperty(input, 'valueAsNumber', { configurable: true, get: () => 100 })
    c.click()
    await new Promise((r) => setTimeout(r))
    expect(writes).toEqual([150])
  })
})

describe('a custom element with the property', () => {
  it('is handed a function, not its source', async () => {
    customElements.define('x-fn', class extends HTMLElement { fn = null })
    const c = await show(script(`let f=(x)=>x`, `<x-fn fn={f}></x-fn>`))
    expect(typeof c.q('x-fn').fn).toBe('function')
    expect(c.q('x-fn').hasAttribute('fn')).toBe(false)
  })
})

describe('<mesa:element>', () => {
  it.each([['svg', 'http://www.w3.org/2000/svg', 'rect']])(
    'builds <%s> and its children in its namespace', async (tag, ns, child) => {
      const c = await show(script(`let t='${tag}'; let w=3`, `<mesa:element this={t}><${child} data-w={w}/></mesa:element>`))
      expect(c.q(tag).namespaceURI).toBe(ns)
      expect(c.q(child).namespaceURI).toBe(ns)
      expect(c.q(child).getAttribute('data-w')).toBe('3')
    })
})

describe('a spread before one that carries a handler', () => {
  it('lets the handler write a let', async () => {
    const { q, click } = await show(script(`let n=0, a={title:'x'}`,
      `<b {...a} {...{ onclick: () => { n = n + 1 } }}>{n}</b>`))
    click('b')
    expect(q('b').textContent).toBe('1')
  })
})
