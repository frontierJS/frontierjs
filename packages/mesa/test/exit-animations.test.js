/**
 * An element whose {@attach} cleanup answers a promise stays on screen until it
 * settles, whichever block takes it out, with its effects already disposed; and
 * what $.fade, $.slide and $.fly leave on the element's inline style.
 */
// @vitest-environment happy-dom
import { describe, it, expect, vi, afterAll, afterEach } from 'vitest'
import { writeFileSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import * as acorn from 'acorn'
import { compile } from '../src/compiler.js'
import * as R from '../src/runtime.js'

const { mount, flushSync } = R
let n = 0
const written = []
afterAll(() => { for (const f of written) try { unlinkSync(f) } catch {} })
afterEach(() => { vi.restoreAllMocks(); document.body.innerHTML = '' })

async function load(source, o = {}) {
  const { result } = await compile(source, { filename: '/x/T.mesa', css: false, warning: () => {}, ...o })
  acorn.parse(result, { ecmaVersion: 'latest', sourceType: 'module' })
  const file = path.join(process.cwd(), `_tmp_exits_${process.pid}_${n++}.mjs`)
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

// `leave` holds every element it is on until `done.splice(0)` is called through.
const SETUP = `<script>export let done; export let seen = () => {}
  let open = true; let rows = [1, 2, 3]; let k = 1; let n = 0
  const leave = () => () => new Promise((r) => done.push(r))
  const go = () => { open = false; rows = [2]; k = 2 }</script>
  <button id="go" onclick={go}>go</button><button id="n" onclick={() => n++}>n</button>`

const PLACES = {
  '{#if} branch': ['{#if open}<b {@attach leave}>x{seen(n)}</b>{/if}', ['x'], []],
  'keyed {#each} row': ['{#each rows as r (r)}<b {@attach leave}>{r}{seen(n)}</b>{/each}', ['1', '2', '3'], ['2']],
  '{#each} row below its top element': ['<ul>{#each rows as r (r)}<li><b {@attach leave}>{r}</b></li>{/each}</ul>', ['1', '2', '3'], ['2']],
  '{:else} of an {#each}': ['{#each open ? [] : [1] as r}<i>{r}</i>{:else}<b {@attach leave}>none</b>{/each}', ['none'], []],
  '{#key}': ['{#key k}<b {@attach leave}>{k}</b>{/key}', ['1', '2'], ['2']],
  'replaced {#await} branch': ['{#await open ? 1 : Promise.resolve(2)}{:then v}<b {@attach leave}>{v}</b>{/await}', ['1', '2'], ['2']],
  '<mesa:portal> in an {#if}': ['{#if open}<mesa:portal to={document.body}><b {@attach leave}>x</b></mesa:portal>{/if}', ['x'], []],
}

describe('an exit holds its element until it settles', () => {
  for (const [place, [body, during, after]] of Object.entries(PLACES)) {
    it(place, async () => {
      const done = []
      const c = await show(SETUP + body, { done })
      await c.click('#go')
      expect(c.text('b')).toEqual(during)
      for (const r of done.splice(0)) r()
      await tick()
      expect(c.text('b')).toEqual(after)
    })
  }

  it('in a cleared list, where the {:else} shows beside it', async () => {
    const done = []
    const c = await show(`<script>export let done; let rows = [1, 2]
      const leave = (el) => el.textContent === '1' ? () => new Promise((r) => done.push(r)) : undefined</script>
      <button onclick={() => rows = []}>x</button><ul>{#each rows as r (r)}<li {@attach leave}>{r}</li>{:else}<li>none</li>{/each}</ul>`, { done })
    await c.click()
    expect(c.text('li')).toEqual(['1', 'none'])
    done[0]()
    await tick()
    expect(c.text('li')).toEqual(['none'])
  })

  it('and a row already leaving outlives the clear of the rest', async () => {
    const done = []
    const c = await show(`<script>export let done; let rows = [1, 2]
      const leave = (el) => el.textContent === '1' ? () => new Promise((r) => done.push(r)) : undefined</script>
      <button onclick={() => rows = rows.slice(1)}>x</button><ul>{#each rows as r (r)}<li {@attach leave}>{r}</li>{/each}</ul>`, { done })
    await c.click()
    await c.click()
    expect(c.text('li')).toEqual(['1'])
    done[0]()
    await tick()
    expect(c.text('li')).toEqual([])
  })

  it('with nothing in it still running, and no owner left behind', async () => {
    const count = R.trackOwners()
    const done = []
    const seen = vi.fn()
    const c = await show(SETUP + '{#each rows as r (r)}<b {@attach leave}>{r}{seen(n)}</b>{/each}', { done, seen })
    const before = count()
    await c.click('#go')
    expect(c.text('b')).toHaveLength(3)
    expect(count()).toBeLessThan(before)
    seen.mockClear()
    await c.click('#n')
    expect(seen).toHaveBeenCalledTimes(1)
  })

  it('control: a plain cleanup takes the row out at once', async () => {
    const c = await show(`<script>let rows = [1, 2]; const f = () => () => {}</script>
      <button onclick={() => rows = [2]}>x</button>{#each rows as r (r)}<b {@attach f}>{r}</b>{/each}`)
    await c.click()
    expect(c.text('b')).toEqual(['2'])
  })

  it('takes out every node of a row whose cleanup removed one of them itself', async () => {
    const c = await show(`<script>let rows = [1, 2]; const f = (el) => () => el.remove()</script>
      <button onclick={() => rows = [2]}>x</button>{#each rows as r (r)}<b {@attach f}>{r}</b><i>{r}</i>{/each}<u>end</u>`)
    await c.click()
    expect([c.text('b'), c.text('i'), c.text('u')]).toEqual([['2'], ['2'], ['end']])
  })
})

describe('$.fade, $.slide and $.fly', () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms))
  const box = (css = '') => {
    const el = document.body.appendChild(document.createElement('div'))
    el.style.cssText = css
    el.innerHTML = '<i></i>'
    Object.defineProperty(el, 'scrollHeight', { value: 100 })
    return el
  }
  const settled = async (p) => { let yes = false; p.then(() => { yes = true }); await wait(0); return yes }

  it('end on their own transitionend, not one bubbling from a child', async () => {
    const el = box()
    const exit = R.fade({ duration: 5000 })(el)()
    el.firstChild.dispatchEvent(new Event('transitionend', { bubbles: true }))
    expect(await settled(exit)).toBe(false)
    el.dispatchEvent(new Event('transitionend'))
    expect(await settled(exit)).toBe(true)
  })

  const CSS = 'opacity: 0.5; transform: rotate(3deg); height: 40px; overflow: auto; transition: color 1s'
  for (const name of ['fade', 'slide', 'fly']) {
    it(`$.${name} arrives at the author's inline styles`, () => {
      const el = box(CSS)
      const before = el.style.cssText
      R[name]({ duration: 10 })(el)
      expect(el.style.cssText).not.toBe(before)
      el.dispatchEvent(new Event('transitionend'))
      for (const p of ['opacity', 'transform', 'height', 'overflow', 'transition']) expect([p, el.style[p]]).toEqual([p, box(CSS).style[p]])
    })
  }

  it('finish without a transitionend', async () => {
    const el = box()
    R.slide({ duration: 0 })(el)
    expect(el.style.overflow).toBe('hidden')
    await wait(80)
    expect([el.style.height, el.style.overflow, el.style.transition]).toEqual(['', '', ''])
  })

  it('leave from the middle of an entrance, which then stops writing', async () => {
    const el = box()
    const leave = R.slide({ duration: 60 })(el)
    await wait(40)
    leave()
    await wait(80)
    expect([el.style.height, el.style.overflow]).toEqual(['0px', 'hidden'])
  })

  it('entered again while leaving, still arrive at the author\'s styles', async () => {
    const el = box('opacity: 0.5')
    R.fade({ duration: 10 })(el)()
    R.fly({ duration: 10 })(el)
    await wait(80)
    expect([el.style.opacity, el.style.transform, el.style.transition]).toEqual(['0.5', '', ''])
  })
})
