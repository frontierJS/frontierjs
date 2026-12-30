/**
 * A failure at the edge of a flush: an {#await} or $.mounted nothing shows, a
 * load rejected with nothing, `reset` on a failed load, content that throws as
 * it is built, an {@attach} that throws as its element mounts; and the teardown
 * and dev write check beside them.
 */
// @vitest-environment happy-dom
import { describe, it, expect, vi, afterAll, afterEach, beforeEach } from 'vitest'
import { writeFileSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import * as acorn from 'acorn'
import { compile } from '../src/compiler.js'
import { mount, flushSync } from '../src/runtime.js'
import { renderToHTML } from '../src/render.js'

let n = 0
const written = []
afterAll(() => { for (const f of written) try { unlinkSync(f) } catch {} })
afterEach(() => { vi.restoreAllMocks(); document.body.innerHTML = '' })

async function load(source, o = {}) {
  const { result } = await compile(source, { filename: '/x/T.mesa', css: false, warning: () => {}, ...o })
  acorn.parse(result, { ecmaVersion: 'latest', sourceType: 'module' })
  const file = path.join(process.cwd(), `_tmp_bfail_${process.pid}_${n++}.mjs`)
  written.push(file)
  writeFileSync(file, result
    .replace(/'@frontierjs\/mesa\/runtime\/server'/g, `'./src/runtime-server.js'`)
    .replace(/'@frontierjs\/mesa\/runtime'/g, `'./src/runtime.js'`))
  return (await import('file://' + file)).default
}

async function show(source, props = {}, o = {}) {
  const C = await load(source, o)
  const host = document.body.appendChild(document.createElement('div'))
  const app = mount(host.appendChild(document.createComment('')), C, { props })
  flushSync()
  await tick()
  return {
    host, app,
    text: (s) => [...document.querySelectorAll(s)].map((e) => e.textContent),
    async click(s = 'button') { host.querySelector(s).click(); flushSync(); await tick() },
  }
}
const tick = () => new Promise((r) => setTimeout(r, 5))

let errors
beforeEach(() => { errors = vi.spyOn(console, 'error').mockImplementation(() => {}) })
const logged = () => errors.mock.calls.map((a) => a.join(' ')).join('\n')
const boom = () => Promise.reject(new Error('boom'))

describe('a rejection nothing shows is logged', () => {
  const AWAIT = `<script>export let load</script>{#await load()}<i>wait</i>{:then v}<b>{v}</b>{/await}`

  it('for an {#await} with no {:catch}', async () => {
    const c = await show(AWAIT, { load: boom })
    expect(c.text('i')).toEqual([])
    expect(logged()).toMatch(/UNHANDLED_FAILURE.*\{:catch error\}.*boom/)
  })

  it('and for a $.mounted with no failed and no onerror', async () => {
    await show(`<script>export let load; const ready = $.mounted(load)</script><mesa:mounted /><p>body</p>`, { load: boom })
    expect(logged()).toMatch(/UNHANDLED_FAILURE.*boom/)
  })

  for (const hydratable of [false, true]) {
    it(`on a server render too, hydratable: ${hydratable}`, async () => {
      const C = await load(AWAIT, { target: 'server', hydratable })
      const html = await renderToHTML(C, { load: boom }, { target: 'server', hydratable })
      expect(html).not.toContain('<b>')
      expect(logged()).toMatch(/UNHANDLED_FAILURE.*boom/)
    })
  }

  it('control: not when a {:catch} shows it, or it was superseded', async () => {
    await show(`<script>export let load</script>{#await load()}{:catch e}<b>{e.message}</b>{/await}`, { load: boom })
    let fail
    const c = await show(`<script>export let first; let p = first</script><button onclick={() => p = 1}>x</button>{#await p}{:then v}<b>{v}</b>{/await}`,
      { first: new Promise((_, r) => { fail = r }) })
    await c.click()
    fail(new Error('late'))
    await tick()
    expect(logged()).toBe('')
  })
})

describe('a boundary around a load that failed', () => {
  const USER = `<script>export let load; const user = await load()</script>
    <mesa:boundary><p>{user?.name ?? 'none'}</p>{#snippet failed(e, reset)}<b>{e.message}</b><button onclick={reset}>again</button>{/snippet}</mesa:boundary>`

  for (const nothing of [null, undefined]) {
    it(`shows failed when it rejected with ${nothing}`, async () => {
      const c = await show(USER, { load: () => Promise.reject(nothing) })
      expect([c.text('p'), c.text('b')]).toEqual([[], ['the load rejected with no error']])
    })
  }

  it('hands failed a reset that runs the load again', async () => {
    const fn = vi.fn(boom)
    const c = await show(USER, { load: fn })
    fn.mockImplementation(async () => ({ name: 'Ann' }))
    await c.click()
    expect(fn).toHaveBeenCalledTimes(2)
    expect([c.text('p'), c.text('b')]).toEqual([['Ann'], []])
  })

  it('and runs the load it waited on, where that is the one that failed', async () => {
    const first = vi.fn(boom)
    const second = vi.fn(async (u) => ({ name: u.name + '!' }))
    const c = await show(`<script>export let first; export let second; const a = await first(); const b = await second(a)</script>
      <mesa:boundary><p>{b.name}</p>{#snippet failed(e, reset)}<button onclick={reset}>again</button>{/snippet}</mesa:boundary>`, { first, second })
    first.mockImplementation(async () => ({ name: 'Ann' }))
    await c.click()
    expect([first.mock.calls.length, second.mock.calls.length]).toEqual([2, 1])
    expect(c.text('p')).toEqual(['Ann!'])
  })
})

it('content that throws as it is built takes the pending snippet down', async () => {
  const c = await show(`<script>export let load; const a = await load(); const f = () => { throw new Error('built') }</script>
    <s>{$async.a.error?.message}</s><mesa:boundary>{#each f(a) as q}<p>{q}</p>{/each}{#snippet pending()}<u>pending</u>{/snippet}</mesa:boundary>`, { load: async () => 1 })
  expect(c.text('u')).toEqual([])
  expect(logged()).toContain('built')
})

describe('an {@attach} that throws as its element mounts', () => {
  const BAD = `<script>const bad = () => { throw new Error('att') }</script>`

  it('is caught by the boundary around it', async () => {
    const c = await show(`${BAD}<mesa:boundary><b {@attach bad}>x</b>{#snippet failed(e)}<i>{e.message}</i>{/snippet}</mesa:boundary>`)
    expect([c.text('b'), c.text('i')]).toEqual([[], ['att']])
  })

  it('and is logged with none, leaving the element', async () => {
    const c = await show(`${BAD}<b {@attach bad}>x</b>`)
    expect(c.text('b')).toEqual(['x'])
    expect(logged()).toContain('att')
  })
})

describe('the teardown an async $.onMount resolves to', () => {
  const SRC = `<script>export let gate; export let stop; $.onMount(async () => { await gate; return stop })</script><p>x</p>`

  it('runs on destroy', async () => {
    const stop = vi.fn()
    const c = await show(SRC, { stop })
    expect(stop).not.toHaveBeenCalled()
    c.app.destroy()
    expect(stop).toHaveBeenCalledTimes(1)
  })

  it('and at once when the component was destroyed first', async () => {
    const stop = vi.fn()
    let open
    const c = await show(SRC, { stop, gate: new Promise((r) => { open = r }) })
    c.app.destroy()
    open()
    await tick()
    expect(stop).toHaveBeenCalledTimes(1)
  })
})

describe('the dev check on a write from a derived value', () => {
  const src = (body) => `<script>import { createEffect, untrack, watchProxy } from '@frontierjs/mesa/runtime'
    const store = { rows: 0 }; let id = 1
    function list(i) { ${body}; return { id: i } }
    const out = list(id)</script><p>{out.id}</p>`
  const WRITE = 'untrack(() => { watchProxy(store).rows = i })'

  it('lets an effect the derivation opened write', async () => {
    const c = await show(src(`createEffect(() => ${WRITE})`), {}, { dev: true })
    expect(c.text('p')).toEqual(['1'])
  })

  it('control: still refuses the derivation\'s own write', async () => {
    await expect(show(src(WRITE), {}, { dev: true })).rejects.toThrow(/wrote 'rows' while it computed/)
  })
})
