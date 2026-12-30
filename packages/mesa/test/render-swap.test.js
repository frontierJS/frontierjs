// `{@render name()}` and `<slot>` over a prop or a variable: a snippet that
// changes while the page is open replaces the old one, as `<C/>` does
// (`FJS-D2648`). Read once, one handed over after mount never appeared.
import { it, expect, afterEach } from 'vitest'
import { writeFileSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import { compileSource } from '../src/compiler.js'
import { mount, flushSync } from '../src/runtime.js'

let n = 0
const made = []
afterEach(() => {
  document.body.innerHTML = ''
  for (const file of made.splice(0)) unlinkSync(file)
})

async function build(src, kids = {}) {
  const ctx = await compileSource(src, { filename: `/x/Swap${n}.mesa`, css: false, warning() {} })
  expect(ctx.analysis.errors).toEqual([])
  let code = ctx.result.replace(/'@frontierjs\/mesa\/runtime'/g, `'${path.join(process.cwd(), 'src/runtime.js')}'`)
  for (const [name, file] of Object.entries(kids)) code = code.replaceAll(`'./${name}.mesa'`, `'${file}'`)
  const file = path.join(process.cwd(), `_swap_${process.pid}_${n++}.mjs`)
  writeFileSync(file, code)
  made.push(file)
  return file
}
async function show(src, kids) {
  const C = (await import('file://' + await build(src, kids))).default
  const host = document.body.appendChild(document.createElement('div'))
  mount(host.appendChild(document.createElement('span')), C, { props: {} })
  flushSync()
  return host
}
const click = (h, sel) => { h.querySelector(sel).click(); flushSync() }

it('draws, swaps and clears a snippet held in a let', async () => {
  const h = await show(`<script>let view = null</script>
{#snippet a()}A{/snippet}{#snippet b()}<b>B</b>{/snippet}
<button id="a" onclick={() => view = a}></button><button id="b" onclick={() => view = b}></button><button id="off" onclick={() => view = null}></button>
<p>{@render view?.()}</p>`)
  const seen = [h.querySelector('p').textContent]
  for (const id of ['#a', '#b', '#off', '#a']) { click(h, id); seen.push(h.querySelector('p').textContent) }
  expect(seen).toEqual(['', 'A', 'B', '', 'A'])
})

it('swaps a snippet prop and a slot, tears the old one down, and leaves the rest alone', async () => {
  globalThis.__swapGone = 0
  const Gone = await build(`<script>$.onDestroy(() => globalThis.__swapGone++)</script><input>`)
  const Kid = await build(`<script>export let head; export let n</script>
<h1>{@render head(n)}</h1><h2><slot name="foot">none</slot></h2><h3><slot/></h3>`)
  const h = await show(`<script>import Kid from './Kid.mesa'
import Gone from './Gone.mesa'
let on = true
let n = 1</script>
{#snippet a(x)}<Gone/>a{x}{/snippet}{#snippet b(x)}b{x}{/snippet}
<Kid {n} head={on ? a : b} foot={on ? null : b}>kid{n}<input class="kept"></Kid>
<button id="on" onclick={() => on = !on}></button><button id="n" onclick={() => n++}></button>`, { Kid, Gone })
  const text = () => ['h1', 'h2', 'h3'].map((t) => h.querySelector(t).textContent).join(' ')
  const inside = h.querySelector('h1 input')
  const kept = h.querySelector('.kept')
  expect(text()).toBe('a1 none kid1')

  // An argument moving is not a new snippet, so what somebody typed stays.
  click(h, '#n')
  expect(text()).toBe('a2 none kid2')
  expect(h.querySelector('h1 input')).toBe(inside)

  click(h, '#on')
  expect(text()).toBe('b2 b kid2')
  expect(globalThis.__swapGone).toBe(1)
  click(h, '#n')
  click(h, '#on')
  expect(text()).toBe('a3 none kid3')
  expect(h.querySelector('.kept')).toBe(kept)
})

it('still throws for a {@render name()} nobody gave a snippet', async () => {
  const log = console.error
  const said = []
  console.error = (...a) => said.push(a.join(' '))
  let threw = ''
  try { await show(`<script>export let row</script>{@render row()}`) } catch (e) { threw = e.message } finally { console.error = log }
  expect(threw + said.join('\n')).toMatch(/not a function/)
})

it('calls a snippet nothing can replace directly', async () => {
  const { result } = await compileSource(`<script>const held = (at) => at.before('x')</script>{#snippet own()}o{/snippet}{@render own()}{@render held()}`, { css: false })
  expect(result).not.toContain('renderSnippet')
})
