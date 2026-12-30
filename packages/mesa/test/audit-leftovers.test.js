/**
 * Neighbors of the 2026-12-28 audit's bugs: each is the same fault one form
 * over from a case the audit's own tests cover.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { writeFileSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import * as acorn from 'acorn'
import { compileSource } from '../src/compiler.js'
import { mount, flushSync } from '../src/runtime.js'

const DIR = process.cwd()
let n = 0
afterEach(() => { document.body.innerHTML = '' })

const compile = (source) => compileSource(source, { filename: '/x/T.mesa', css: false })

async function show(source) {
  const ctx = await compile(source)
  expect(ctx.analysis.errors).toEqual([])
  const file = path.join(DIR, `_leftover_${process.pid}_${n++}.mjs`)
  writeFileSync(file, ctx.result.replace(/'@frontierjs\/mesa\/runtime'/g, `'${path.join(DIR, 'src/runtime.js')}'`))
  const host = document.createElement('div')
  document.body.append(host)
  const anchor = host.appendChild(document.createElement('span'))
  try { mount(anchor, (await import('file://' + file)).default, { props: {} }) } finally { unlinkSync(file) }
  flushSync()
  return {
    host,
    q: (sel) => host.querySelector(sel),
    text: (sel) => host.querySelector(sel).textContent,
    click(sel = 'button') { host.querySelector(sel).click(); flushSync() },
  }
}
const tick = () => new Promise((r) => setTimeout(r, 5))

const LOAD = 'const load = async () => ({ v: 1 })\n'

describe('a top-level await outside a plain const', () => {
  it.each([
    'let a = await load()', 'var a = await load()', 'let { v } = await load()',
    'export let a = await load()', 'export const a = await load()',
    '$: a = await load()', '$: a = (await load()).v', '$: { console.log(await load()) }',
  ])('%s is refused by name', async (line) => {
    await expect(compile(`<script>${LOAD}${line}</script><p>x</p>`)).rejects.toThrow(/await.*RULE 15/)
  })

  it('the refusal names the line', async () => {
    await expect(compile(`<p>x</p>\n<script>\nconst n = 1\n  let a = await f()\n</script>`))
      .rejects.toThrow(/T\.mesa:4:7$/)
  })

  it.each([
    'let g = async () => { await load() }', 'let d = 0\n$: d, async () => { await load() }',
    'for await (const x of []) { console.log(x) }',
  ])('%s compiles to a module that parses', async (line) => {
    const { result } = await compile(`<script>${LOAD}${line}</script><p>x</p>`)
    acorn.parse(result, { ecmaVersion: 'latest', sourceType: 'module' })
  })

  it('two awaited assignments on neighboring lines both run', async () => {
    const t = await show(`<script>let a = 0, b = 0\na = await Promise.resolve(1) // one\nb = await Promise.resolve(2)\n</script><p>{a}{b}</p>`)
    await tick(); flushSync()
    expect(t.text('p')).toBe('12')
  })
})

it('a destructured load read outside a boundary is refused, as a named one is', async () => {
  const { analysis } = await compile(`<script>${LOAD}const { v } = await load()</script><p>{v}</p>`)
  expect(analysis.errors.join('\n')).toMatch(/UNHANDLED_FAILURE: the template reads 'v'/)
  expect(analysis.errors.join('\n')).toMatch(/ASYNC_OUTSIDE_LOADING_BOUNDARY: the template reads 'v'/)
})

it('a script comment may mention the closing tag beside a string holding an opening one', async () => {
  const t = await show(`<script>\n// ends at </script> here\nlet a = 1\nconst t = '<script src=x>'\n</script>\n<p>{a}{t.length}</p>`)
  expect(t.text('p')).toBe('114')
})

describe('bind:group reads the value the input has', () => {
  it.each([[`it's`, `it's`], ['a &amp; b', 'a & b'], ['', '']])('value="%s"', async (attr, value) => {
    const t = await show(`<script>let g = 'none'</script><input type="radio" bind:group={g} value="${attr}"><p>[{g}]</p>`)
    const el = t.q('input')
    el.checked = true
    el.dispatchEvent(new Event('change', { bubbles: true }))
    flushSync()
    expect(t.text('p')).toBe(`[${value}]`)
  })
})

it('a prop default may be a handler that writes a let or another prop', async () => {
  const t = await show(`<script>let open = true\nexport let n = 1\nexport let onclose = () => { open = false; n++ }</script><button onclick={onclose}>{open} {n}</button>`)
  t.click()
  expect(t.text('button')).toBe('false 2')
})

it('{#each} over a writable derived list draws a row mutated in place', async () => {
  const t = await show(`<script>let rows = [{ id: 1, t: 'a' }]\n$: open = rows.filter((r) => r.id)\nconst go = () => { rows[0].t = 'X'; rows = rows }</script><button onclick={go}>b</button>{#each open as r (r.id)}<b>{r.t}</b>{/each}`)
  t.click()
  expect(t.text('b')).toBe('X')
})

describe('a write that resizes a watched array', () => {
  const list = (watch, write, read) => show(`<script>let s = { items: ['a'] }\n$: ${watch}\nconst go = () => { ${write} }</script><button onclick={go}>b</button><p>{${read}}</p>`)
  it('past the end moves length', async () => {
    const t = await list('s.items.length', "s.items[1] = 'b'", 's.items.length')
    t.click()
    expect(t.text('p')).toBe('2')
  })
  it('length = 0 takes the elements', async () => {
    const t = await show(`<script>let s = { items: [{ n: 'a' }] }\n$: void s.items[0]?.n\n$: s.items.length\nconst go = () => { s.items.length = 0 }</script><button onclick={go}>b</button><p>{s.items.length}</p>`)
    t.click()
    expect(t.text('p')).toBe('0')
  })
})

it('a spread that carries style leaves the style: directive after it', async () => {
  const t = await show(`<script>let s = { style: 'margin-top: 1px' }, c = 'red'\nconst go = () => { s = { style: 'margin-top: 2px' } }\nconst off = () => { s = {} }</script><button onclick={go}>b</button><i onclick={off}>x</i><p {...s} style:color={c}>x</p>`)
  t.click()
  expect([t.q('p').style.marginTop, t.q('p').style.color]).toEqual(['2px', 'red'])
  t.click('i')
  expect([t.q('p').style.marginTop, t.q('p').style.color]).toEqual(['', 'red'])
})

it('a spread hands a custom element its null property', async () => {
  if (!customElements.get('left-over')) {
    customElements.define('left-over', class extends HTMLElement {
      #d = 'default'
      get data() { return this.#d }
      set data(v) { this.#d = v }
    })
  }
  const t = await show(`<script>let a = { data: null, title: null }</script><left-over {...a}></left-over>`)
  expect(t.q('left-over').data).toBe(null)
  expect(t.q('left-over').hasAttribute('title')).toBe(false)
})
