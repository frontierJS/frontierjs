/**
 * How a `.mesa` template is read: what is a tag, what is an expression, and
 * which namespace and content model an element has.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { writeFileSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import * as acorn from 'acorn'
import { compileSource } from '../src/compiler.js'
import { renderComponent } from '../src/render-component.js'
import { mount, flushSync } from '../src/runtime.js'

const DIR = process.cwd()
let n = 0
afterEach(() => { document.body.innerHTML = '' })

const compile = (source) => compileSource(source, { filename: '/x/T.mesa', css: false })

async function errors(source) {
  try { return (await compile(source)).analysis.errors.join('\n') } catch (e) { return e.message }
}

async function show(source) {
  const ctx = await compile(source)
  expect(ctx.analysis.errors).toEqual([])
  acorn.parse(ctx.result, { ecmaVersion: 'latest', sourceType: 'module' })
  const file = path.join(DIR, `_edges_${process.pid}_${n++}.mjs`)
  writeFileSync(file, ctx.result.replace(/'@frontierjs\/mesa\/runtime'/g, `'${path.join(DIR, 'src/runtime.js')}'`))
  const host = document.createElement('div')
  document.body.append(host)
  const anchor = host.appendChild(document.createElement('span'))
  try { mount(anchor, (await import('file://' + file)).default, { props: {} }) } finally { unlinkSync(file) }
  flushSync()
  return {
    q: (sel) => host.querySelector(sel),
    text: (sel) => host.querySelector(sel).textContent,
    click(sel = 'button') { host.querySelector(sel).click(); flushSync() },
  }
}

const SVG = 'http://www.w3.org/2000/svg'

describe('namespace of a component root', () => {
  it.each([
    '<foreignObject><p>x</p></foreignObject>',
    '<rect width="5"/><foreignObject><p>x</p></foreignObject>',
    '<script>function f(){}</script><g><rect/></g><mesa:window onclick={f}/>',
  ])('%s is built as SVG', async (source) => {
    const { result } = await compile(source)
    expect(result).toContain('svgToFragment')
  })

  it('a component sibling does not turn an SVG root into HTML', async () => {
    const { result } = await compile(`<script>import Dot from './Dot.mesa'</script><g><rect/></g><Dot/>`)
    expect(result).toContain('svgToFragment')
  })
})

describe('comments after an expression', () => {
  it.each([
    '<p>{c /* t */}</p>',
    '<p>{c // the value\n}</p>',
    '<p title={c // the value\n}>x</p>',
    '<p title="a {c /* t */}">x</p>',
    '{#if c /* t */}<p>{c}</p>{/if}',
    '<p {...{ title: c } /* t */}>x</p>',
  ])('%j compiles and renders', async (body) => {
    const t = await show(`<script>let c = 'v'</script>${body}`)
    expect(t.q('p')).not.toBeNull()
  })

  it('a handler may end in one', async () => {
    const t = await show(`<script>let c = 0</script><button onclick={() => { c++ } // hi\n}>{c}</button>`)
    t.click()
    expect(t.text('button')).toBe('1')
  })
})

describe('writes from the template', () => {
  it('a for…of over an existing let writes it each pass', async () => {
    const t = await show(`<script>let cur = 0\nlet a = 0\nlet sum = 0\nconst go = () => {\n  for (cur of [1, 2]) sum += cur\n  for ([a] of [[cur]]) { sum += a }\n}</script><button onclick={go}>{cur} {a} {sum}</button>`)
    t.click()
    expect(t.text('button')).toBe('2 2 5')
  })

  it.each([
    ['{@const}', '{#each [1] as x}{@const f = () => { r = x }}<button onclick={f}>go</button>{/each}'],
    ['a spread', '<button {...{ onclick: () => { r = 1 } }}>go</button>'],
  ])('a function inside %s may assign a let', async (_, body) => {
    const t = await show(`<script>let r = 0</script>${body}<b>{r}</b>`)
    t.click()
    expect(t.text('b')).toBe('1')
  })

  it('a function in a custom element property may assign a let', async () => {
    expect(await errors('<script>let r = 0</script><x-y cb={() => { r = 1 }}></x-y><b>{r}</b>')).toBe('')
  })

  it('a bind through a parenthesized root notifies', async () => {
    const t = await show(`<script>let u = { n: 1 }</script><input bind:value={(u).n}><b>{u.n}</b>`)
    t.q('input').value = '9'
    t.q('input').dispatchEvent(new Event('input', { bubbles: true }))
    flushSync()
    expect(t.text('b')).toBe('9')
  })
})

describe('markup', () => {
  it('a `<` before a digit is text', async () => {
    const t = await show('<p>I <3 you</p>')
    expect(t.text('p')).toBe('I <3 you')
  })

  it('white space may surround an attribute =', async () => {
    const t = await show('<p title = "a" data-x =b>x</p>')
    expect(t.q('p').title).toBe('a')
    expect(t.q('p').dataset.x).toBe('b')
  })

  it('an unquoted value interpolates on the client and the server', async () => {
    const source = '<script>let id = 3</script><a href=/u/{id}>x</a>'
    expect((await show(source)).q('a').getAttribute('href')).toBe('/u/3')
    expect((await renderComponent(source)).html).toContain('href="/u/3"')
  })

  it.each(['js', 'server'])('a static component prop decodes entities for %s', async (target) => {
    const { result } = await compileSource(`<script>import Kid from './Kid.mesa'</script><Kid title="a &amp; b"/>`,
      { filename: '/x/T.mesa', css: false, target })
    expect(result).toContain('a & b')
    expect(result).not.toContain('&amp;')
  })

  it.each([
    ['<div><template><b>x</b></template></div>', /<template> is not supported/],
    ['<ul>{#eahc xs}<li>1</li>{/eahc}</ul>', /Unknown block \{#eahc xs\}/],
    ['<textarea>a{#if x}b{/if}</textarea>', /<textarea> holds text only/],
    ['<mesa:head><title>{#if x}A{/if}</title></mesa:head>', /<title> holds text only/],
    ['<mesa:window onKeyDown={go} />', /Write onkeydown=/],
    ['<mesa:body className="a" />', /Write class=/],
  ])('%s is refused', async (source, message) => {
    expect(await errors(source)).toMatch(message)
  })

  it('an SVG <title> may hold a block', async () => {
    expect(await errors('<script>let x = true</script><svg><title>{#if x}a{/if}</title></svg>')).toBe('')
  })
})
