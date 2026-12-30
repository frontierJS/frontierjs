/**
 * What a block draws after mount, on the DOM path: a `<mesa:head>` title, an
 * exit animation below the branch's top element, a branch of `{#await}` that
 * throws, a spread's `class` and `{@html}` in foreign content.
 */
// @vitest-environment happy-dom
import { describe, it, expect, vi, afterAll, afterEach } from 'vitest'
import { writeFileSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import * as acorn from 'acorn'
import { compile } from '../src/compiler.js'
import { mount, flushSync } from '../src/runtime.js'

let n = 0
const written = []
afterAll(() => { for (const f of written) try { unlinkSync(f) } catch {} })
afterEach(() => { vi.restoreAllMocks(); document.head.innerHTML = ''; document.body.innerHTML = '' })

async function load(source, o = {}) {
  const { result } = await compile(source, { filename: '/x/T.mesa', css: false, warning: () => {}, ...o })
  acorn.parse(result, { ecmaVersion: 'latest', sourceType: 'module' })
  const file = path.join(process.cwd(), `_tmp_dombr_${process.pid}_${n++}.mjs`)
  writeFileSync(file, result
    .replace(/'@frontierjs\/mesa\/runtime\/server'/g, `'./src/runtime-server.js'`)
    .replace(/'@frontierjs\/mesa\/runtime'/g, `'./src/runtime.js'`))
  written.push(file)
  return (await import('file://' + file)).default
}

async function show(source, props = {}) {
  const C = await load(source)
  const host = document.body.appendChild(document.createElement('div'))
  const app = mount(host.appendChild(document.createComment('')), C, { props })
  flushSync()
  return { host, app, click(s = 'button') { host.querySelector(s).click(); flushSync() } }
}
const tick = () => new Promise((r) => setTimeout(r, 10))

describe('<mesa:head> <title>', () => {
  const titled = (t) => `<mesa:head><title>${t}</title></mesa:head>`

  it('shows the last mounted, and the one before it again when that goes', async () => {
    document.head.innerHTML = '<title>Static</title>'
    const a = await show(titled('A'))
    const b = await show(titled('B'))
    expect(document.title).toBe('B')
    b.app.destroy()
    expect(document.title).toBe('A')
    a.app.destroy()
    expect(document.title).toBe('Static')
  })

  it('leaves a title the router wrote while the component was mounted', async () => {
    document.head.innerHTML = '<title>Static</title>'
    const p = await show(`<script>let n = 1</script><button onclick={() => n++}>x</button><mesa:head><title>Page {n}</title></mesa:head>`)
    p.click('button')
    expect(document.title).toBe('Page 2')
    document.title = 'Next page'
    p.app.destroy()
    expect(document.title).toBe('Next page')
    expect(document.querySelectorAll('title')).toHaveLength(1)
  })

  it('takes the title an {#if} draws after mount, without nesting one range in another', async () => {
    document.head.innerHTML = '<title>Static</title>'
    const cond = (t) => `<script>let on = false</script><button onclick={() => on = !on}>x</button><mesa:head>{#if on}<title>${t}</title>{/if}</mesa:head>`
    const a = await show(cond('A'))
    const b = await show(cond('B'))
    a.click(); b.click()
    expect(document.title).toBe('B')
    a.app.destroy()
    expect(document.title).toBe('B')
    b.app.destroy()
    expect(document.title).toBe('Static')
  })

})

describe('an exit animation below the branch top', () => {
  it('keeps the ancestors until every exit under them ends', async () => {
    const done = []
    const fade = () => () => new Promise((r) => done.push(r))
    const c = await show(`<script>export let fade
let on = true</script><button onclick={() => on = !on}>x</button>{#if on}<ul class="card"><li {@attach fade}>a</li><li {@attach fade}>b</li></ul><i>gone</i>{/if}`, { fade })
    c.click()
    expect(c.host.querySelectorAll('ul.card > li')).toHaveLength(2)
    expect(c.host.querySelector('i')).toBeNull()
    done[0](); await tick()
    expect(c.host.querySelector('ul.card')).not.toBeNull()
    done[1](); await tick()
    expect(c.host.querySelector('ul')).toBeNull()
  })
})

describe('a throw while building an {#await} branch', () => {
  const BAD = `<script>export let p
export let boom</script><mesa:boundary>{#await p}<i>wait</i>{:then w}<b>{boom(w)}</b>{:catch e}<em>caught {e}</em>{/await}{#snippet failed(e)}<s>{e.message}</s>{/snippet}</mesa:boundary>`
  const boom = () => { throw new Error('bad branch') }

  it('reaches the boundary', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const c = await show(BAD, { p: Promise.resolve(1), boom })
    await tick()
    expect(c.host.querySelector('s')?.textContent).toBe('bad branch')
  })

  it('is reported when there is no boundary', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    await show(`<script>export let boom</script>{#await Promise.resolve(1)}<i>wait</i>{:then w}<b>{boom(w)}</b>{/await}`, { boom })
    await tick()
    expect(error.mock.calls.flat().map(String).join()).toContain('bad branch')
  })

  it('leaves a rejected promise to {:catch}', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    // biome-ignore lint/suspicious/noThenProperty: a bare thenable is the case under test
    const c = await show(BAD, { p: { then: (_, fail) => Promise.reject('no').then(null, fail) }, boom })
    await tick()
    expect(c.host.querySelector('em').textContent).toBe('caught no')
    expect(error).not.toHaveBeenCalled()
  })
})

describe('class in an element spread', () => {
  it('adds to the authored classes and takes back only its own', async () => {
    const c = await show(`<script>let v = { class: 'k x' }
const next = () => v = v.class === 'k x' ? { class: 'y' } : {}</script><button onclick={next}>go</button><p class="k" {...v}>a</p><style>p { color: red }</style>`)
    const p = c.host.querySelector('p')
    const authored = () => [...p.classList].filter((c) => !c.startsWith('m')).join(' ')
    const scope = [...p.classList].find((c) => c.startsWith('m'))
    expect(authored()).toBe('k x')
    c.click()
    expect(authored()).toBe('k y')
    c.click()
    expect(authored()).toBe('k')
    expect(p.classList.contains(scope)).toBe(true)
  })

  it('leaves no empty class attribute behind', async () => {
    const c = await show(`<script>let v = { class: 'x' }</script><button onclick={() => v = { class: null }}>go</button><p {...v}>a</p>`)
    c.click()
    expect(c.host.querySelector('p').hasAttribute('class')).toBe(false)
  })
})

describe('{@html} in foreign content', () => {
  const SVG = 'http://www.w3.org/2000/svg'
  const HTML = 'http://www.w3.org/1999/xhtml'

  it('is read in the namespace of where it lands', async () => {
    const c = await show(`<script>let h = '<circle r="1"/>'
let on = true</script><svg class="a">{@html h}</svg><svg class="b">{#if on}{@html h}{/if}</svg><svg class="f"><foreignObject>{@html '<p>x</p>'}</foreignObject></svg>`)
    const ns = (s) => c.host.querySelector(s).namespaceURI
    expect(ns('.a circle')).toBe(SVG)
    expect(ns('.b circle')).toBe(SVG)
    expect(ns('.f p')).toBe(HTML)
  })
})
