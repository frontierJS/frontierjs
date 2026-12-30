/**
 * A stylesheet on its way into an email and onto a phone (FJS-5111): a
 * `:global` list that lost its grouping, a variable read wrong, one
 * component's rule on another's markup, and what an email's text leaves out.
 */
// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { compileSource } from '../src/compiler.js'
import { inlineCSS, resolveCSSVars } from '../src/css-inliner.js'
import { lowerSheet } from '../src/native/sheet.js'
import { renderComponent } from '../src/render-component.js'

const sheet = async (css) =>
  (await compileSource(`<div class="card"><p class="a b c">x</p></div><style>${css}</style>`, { filename: '/x/T.mesa', css: false })).css.result

describe('a scoped stylesheet', () => {
  it.each([
    ['after a scoped part', '.card :global(.a, .b) { color: red }'],
    ['with a state', ':global(.a, .b):hover { color: red }'],
    ['before a scoped part', ':global(.a, .b) .c { color: red }'],
  ])('a :global list %s stays one group', async (_, css) => {
    expect(await sheet(css)).toMatch(/:is\(\s*\.a,\s*\.b\s*\)/)
  })

  it('a comment opener inside a quoted value is text', async () => {
    const out = await sheet('input[accept="image/*,*/*"] { color: red } a[href="/*z*/"] { color: red }')
    expect(out).toContain('image/*,*/*')
    expect(out).toContain('/*z*/')
  })
})

describe('variables for an email', () => {
  it.each([
    ['a function as the fallback', 'var(--c, rgb(0, 0, 0))', { '--c': 'red' }, 'red'],
    ['a nested fallback', 'var(--a, var(--b, blue))', {}, 'blue'],
    ['a nested variable', 'var(--a, var(--b))', { '--b': 'red' }, 'red'],
  ])('%s', (_, value, vars, want) => { expect(resolveCSSVars(value, vars)).toBe(want) })

  it('a kept media query does not name a variable that is gone', () => {
    const out = inlineCSS('<style>:root{--c:red}@media (max-width:600px){.a{color:var(--c)}}</style><p class="a">x</p>', '', {})
    expect(out).toMatch(/@media[\s\S]*color:\s*red/)
  })
})

describe('a stylesheet on a phone', () => {
  const lowered = (css) => { const out = lowerSheet(css); return JSON.stringify(out.css ?? out) }

  it('a variable set on the rule wins over the one it inherits', () => {
    expect(lowered('.btn{--x:1px}.card .btn{--x:2px;width:calc(var(--x) * 2)}')).toContain('calc(2px * 2)')
    expect(lowered('.btn{--x:1px}.card > .btn{--x:2px;width:calc(var(--x) * 2)}')).toContain('calc(2px * 2)')
  })

  it('the nearest ancestor that sets a variable wins', () => {
    expect(lowered('.card{--x:2px}.hd{--x:5px}.card .hd .t{width:calc(var(--x) * 2)}')).toContain('calc(5px * 2)')
  })
})

describe('an email', () => {
  let dir
  beforeAll(() => { dir = mkdtempSync(path.join(process.cwd(), '_email_')) })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  const render = (source, target = 'email') => renderComponent(source, { cwd: dir, target })

  it.each(['email', 'fragment'])("one component's styles stay off another's (%s)", async (target) => {
    writeFileSync(path.join(dir, 'A.mesa'), '<p class=t>A</p><style>.t{color:red}</style>')
    writeFileSync(path.join(dir, 'B.mesa'), '<p class=t>B</p><style>.t{color:blue}</style>')
    const { html } = await render("<script>import A from './A.mesa'\nimport B from './B.mesa'</script><A/><B/><p class=t>root</p>", target)
    const styleOf = (text) => html.match(new RegExp(`<p([^>]*)>${text}</p>`))[1]
    expect(styleOf('A')).toContain('red')
    expect(styleOf('B')).toContain('blue')
    expect(styleOf('root')).not.toContain('style=')
  })

  it("a parent's :global sheet reaches every child, and a child overrides it for itself", async () => {
    writeFileSync(path.join(dir, 'Brand.mesa'), '<div><slot/></div><style>:global { :root{--brand:green} .btn{background:var(--brand);padding:12px} @media (max-width:600px){ .btn{padding:4px} } }</style>')
    writeFileSync(path.join(dir, 'Plain.mesa'), '<a class="btn">Buy</a>')
    writeFileSync(path.join(dir, 'Sale.mesa'), '<a class="btn">Sale</a><style>.btn{background:red}</style>')
    const { html } = await render("<script>import Brand from './Brand.mesa'\nimport Plain from './Plain.mesa'\nimport Sale from './Sale.mesa'</script><Brand><Plain/><Sale/></Brand>")
    const styleOf = (text) => html.match(new RegExp(`<a([^>]*)>${text}</a>`))[1]
    expect(styleOf('Buy')).toMatch(/background:green/)
    expect(styleOf('Sale')).toMatch(/background:red/)
    expect(styleOf('Sale')).toMatch(/padding:12px/)
    expect(html).toMatch(/@media[^{]*\{\s*\.btn/)
  })

  it('a <br> with an attribute is still a line break in the text', async () => {
    expect((await render('<p>one<br class="x">two<br/>three</p>')).text).toBe('one\ntwo\nthree')
  })

  it('a linked image is named in the text', async () => {
    expect((await render('<a href="https://x.com"><img src="l.png" alt="Acme"></a>')).text).toBe('[Acme] (https://x.com)')
  })
})
