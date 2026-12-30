// @vitest-environment happy-dom
/**
 * What a hydrating page adopts around a <slot> with fallback content, and what
 * a `client:*` child does when its host or its own script is not ready; with
 * the page globals a server render writes nothing for.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'
import { writeFileSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import { compile } from '../src/compiler.js'
import { initRenderer, renderToParts, renderToHTML } from '../src/render.js'
import { hydrate, mount, flushSync } from '../src/runtime.js'

const written = []
afterAll(() => { for (const f of written) try { unlinkSync(f) } catch {} })
afterEach(() => { vi.restoreAllMocks(); document.body.innerHTML = '' })

const wait = (ms = 20) => new Promise((r) => setTimeout(r, ms))
let n = 0

async function file(src, options, children) {
  const { result, analysis } = await compile(src, { filename: `T${n}.mesa`, css: false, warning: () => {}, ...options })
  if (analysis.errors.length) throw new Error(analysis.errors.join('\n'))
  let js = result
    .replace(/'@frontierjs\/mesa\/runtime\/server'/g, `'./src/runtime-server.js'`)
    .replace(/'@frontierjs\/mesa\/runtime'/g, `'./src/runtime.js'`)
  for (const [name, child] of Object.entries(children)) {
    js = js.replaceAll(`./${name}.mesa`, './' + path.basename(await file(child, options, {})))
  }
  const at = path.join(process.cwd(), `_tmp_hydslot_${process.pid}_${n++}.mjs`)
  writeFileSync(at, js)
  written.push(at)
  return at
}
const build = async (src, options = {}, children = {}) => (await import('file://' + await file(src, options, children))).default

async function hydrated(src, children) {
  const S = await build(src, { target: 'server', hydratable: true }, children)
  const parts = await renderToParts(S, {}, { target: 'server', hydratable: true })
  const C = await build(src, { hydratable: true, dev: true }, children)
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const host = document.body.appendChild(document.createElement('div'))
  host.innerHTML = parts.html
  const before = [...host.querySelectorAll('*')]
  hydrate(host, C, { state: parts.state })
  flushSync()
  await wait()
  return { host, kept: before.every((e) => e.isConnected), warned: warn.mock.calls.flat().join('\n') }
}

describe('hydrating a <slot> with fallback content', () => {
  const Box = `<script>let v = 1</script><section><slot><i>fallback {v}</i></slot></section>`

  it('adopts the content a caller passed', async () => {
    const page = await hydrated(`<script>import Box from './Box.mesa'</script><Box><b>x</b></Box>`, { Box })
    expect(page).toMatchObject({ kept: true, warned: '' })
    expect(page.host.textContent).toBe('x')
  })

  it('adopts the fallback when none was passed', async () => {
    const page = await hydrated(`<script>import Box from './Box.mesa'</script><Box />`, { Box })
    expect(page).toMatchObject({ kept: true, warned: '' })
    expect(page.host.textContent).toBe('fallback 1')
  })

  it('adopts passed content that is live, and it still answers', async () => {
    const page = await hydrated(
      `<script>import Box from './Box.mesa'\nlet n = 0</script><Box><button onclick={() => n++}>{n}</button></Box>`, { Box })
    expect(page.kept).toBe(true)
    page.host.querySelector('button').click()
    flushSync()
    expect(page.host.textContent).toBe('1')
  })
})

describe('a client:* child mounted fresh in a hydratable build', () => {
  const page = (extra = '') => `<script>import Kid from './Kid.mesa'</script>${extra || '<Kid client:load v={3} />'}`
  const Kid = `<script>export let v</script><i>{v}</i>`
  const show = async (src, children, attached = true) => {
    const C = await build(src, { hydratable: true }, children)
    const host = document.createElement('div')
    if (attached) document.body.append(host)
    const app = mount(host.appendChild(document.createElement('span')), C, { props: {} })
    flushSync()
    return { host, app }
  }

  it('renders in a host that is not in the document yet', async () => {
    const { host } = await show(page(), { Kid }, false)
    await vi.waitFor(() => expect(host.querySelector('i')?.textContent).toBe('3'))
  })

  it('renders nothing once its page was destroyed', async () => {
    const { host, app } = await show(page(), { Kid })
    app.destroy()
    await wait(200)
    expect(host.querySelector('i')).toBeNull()
  })

  const Bad = `<script>export let v\nthrow new Error('bad')</script><i>{v}</i>`

  it('shows the failed snippet of the boundary around it when it throws', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { host } = await show(
      `<script>import Bad from './Bad.mesa'</script><mesa:boundary><Bad client:load v={3} />{#snippet failed(e)}<b>failed {e.message}</b>{/snippet}</mesa:boundary>`, { Bad })
    await vi.waitFor(() => expect(host.querySelector('b')?.textContent).toBe('failed bad'))
    expect(error.mock.calls.flat().map(String).join()).toContain('bad')
  })

  it('that throws with no boundary is reported, and its neighbor still renders', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { host } = await show(
      `<script>import Bad from './Bad.mesa'\nimport Kid from './Kid.mesa'</script><Bad client:load v={3} /><Kid client:load v={4} />`, { Bad, Kid })
    await vi.waitFor(() => expect(host.querySelector('i')?.textContent).toBe('4'))
    expect(error.mock.calls.flat().map(String).join()).toContain('bad')
  })
})

describe('<mesa:window bind:scrollY>', () => {
  it('scrolls the window when the variable is assigned, and not for a scroll it read', async () => {
    const calls = []
    vi.spyOn(window, 'scrollTo').mockImplementation((to) => calls.push(to))
    let at = 0
    const real = Object.getOwnPropertyDescriptor(window, 'scrollY')
    Object.defineProperty(window, 'scrollY', { configurable: true, get: () => at })
    try {
      const C = await build(`<script>let y = 0</script><mesa:window bind:scrollY={y} /><button onclick={() => y = 300}>{y}</button>`)
      const host = document.body.appendChild(document.createElement('div'))
      const app = mount(host.appendChild(document.createElement('span')), C, { props: {} })
      flushSync()
      at = 40
      window.dispatchEvent(new Event('scroll'))
      flushSync()
      expect(host.textContent).toBe('40')
      expect(calls).toEqual([])
      host.querySelector('button').click()
      flushSync()
      expect(calls).toEqual([{ top: 300 }])
      app.destroy()
    } finally {
      if (real) Object.defineProperty(window, 'scrollY', real)
      else delete window.scrollY
    }
  })
})

describe('page globals in a server render', () => {
  beforeAll(() => initRenderer())
  const both = async (src) => [
    await renderToHTML(await build(src, { target: 'server' }), {}, { target: 'server' }),
    await renderToHTML(await build(src), {}),
  ]

  for (const [name, tag] of [
    ['<mesa:document>', '<mesa:document onclick={() => y++} />'],
    ['<mesa:body>', '<mesa:body onclick={() => y++} />'],
    ['<mesa:window bind:scrollY>', '<mesa:window bind:scrollY={y} />'],
  ]) {
    it(`${name} writes nothing, as the DOM render does`, async () => {
      const [string, dom] = await both(`<script>let y = 5</script>${tag}<p>{y}</p>`)
      expect(string).toContain(tag.includes('bind:') ? '<p>0</p>' : '<p>5</p>')
      expect(string).toBe(dom)
    })
  }

  it('bind:innerWidth is still refused, since the string render has no window to measure', async () => {
    await expect(build(`<script>let w = 0</script><mesa:window bind:innerWidth={w} /><p>{w}</p>`, { target: 'server' }))
      .rejects.toThrow(/bind:innerWidth/)
  })
})
