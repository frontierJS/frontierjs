// A `<mesa:boundary>` that is the last (or only) child of an element renders
// inside that element. It used to take the element itself as its anchor, so its
// content was inserted before the element, or dropped when the element was the
// root of its block and had no parent yet.

import { describe, it, expect, beforeEach } from 'vitest'
import { compileSource } from '../src/compiler.js'
import * as runtime from '../src/runtime.js'
import { flushSync, mount } from '../src/runtime.js'

const tick = () => new Promise((r) => setTimeout(r, 0))

async function render(src, globals = {}) {
  const ctx = await compileSource(src, { filename: '/B.mesa', dev: false, css: false })
  if (ctx.analysis?.errors?.length) throw new Error(ctx.analysis.errors[0])
  let code = ctx.result.replace(/^import\s+.+?from\s+'[^']+';$/gm, '').trim()
  code = code.replace(/^export default\s+/m, 'const __component = ') + '\nreturn __component'
  const names = Object.keys(globals)
  const Comp = new Function('$$runtime', ...names, code)(runtime, ...names.map((k) => globals[k]))
  const wrap = document.createElement('div')
  document.body.appendChild(wrap)
  const label = document.createComment('')
  wrap.appendChild(label)
  mount(label, Comp, { props: {} })
  flushSync(); await tick(); flushSync()
  return () => wrap.innerHTML.replace(/<!--.*?-->/g, '')
}

const ASYNC = `<script>
  const c = await later()
</script>
{#snippet pending()}<i>wait</i>{/snippet}
{#snippet failed(e)}<i>bad</i>{/snippet}
`
const B = '<mesa:boundary><b>{c}</b></mesa:boundary>'

beforeEach(() => { document.body.innerHTML = '' })

describe('<mesa:boundary> as the last child of an element', () => {
  it('control: with a sibling after it, the content is inside the element', async () => {
    const html = await render(`${ASYNC}<section><p>${B}<u>x</u></p></section>`, { later: async () => 'c!' })
    expect(html()).toBe('<section><p><b>c!</b><u>x</u></p></section>')
  })

  it('as the only child, pending and content are both inside the element', async () => {
    let land
    const html = await render(`${ASYNC}<section><p>${B}</p></section>`, { later: () => new Promise((r) => { land = r }) })
    expect.soft(html()).toBe('<section><p><i>wait</i></p></section>')
    land('c!')
    await tick(); flushSync()
    expect(html()).toBe('<section><p><b>c!</b></p></section>')
  })

  it('as the last child, the content follows its earlier siblings', async () => {
    const html = await render(`${ASYNC}<section><p><u>x</u>${B}</p></section>`, { later: async () => 'c!' })
    expect(html()).toBe('<section><p><u>x</u><b>c!</b></p></section>')
  })

  it('in the root element of an {#each} row, the content is not dropped', async () => {
    const html = await render(`<script>let xs = ['a', 'b']</script>
{#snippet failed(e)}<i>bad</i>{/snippet}
<ul>{#each xs as x}<li><mesa:boundary><b>{x}</b></mesa:boundary></li>{/each}</ul>`)
    expect(html()).toBe('<ul><li><b>a</b></li><li><b>b</b></li></ul>')
  })
})
