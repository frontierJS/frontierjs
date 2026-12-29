// A reactive `style=` rewrites the element's whole style. The `style:` directives
// written after it must still be there once it changes, as they are on first render.
import { describe, it, expect } from 'vitest'
import { compileSource } from '../src/compiler.js'
import * as $rt from '../src/runtime.js'

async function mount(src) {
  const ctx = await compileSource(src, { filename: 'T.mesa', css: false, debug: false })
  expect(ctx.analysis.errors).toEqual([])
  const code = ctx.result.replace(/^import\s+.+?from\s+'[^']+';$/gm, '').replace(/^export default\s+/m, 'const __c = ')
  const Comp = new Function('$$runtime', code + '\nreturn __c')($rt)
  const host = document.createElement('div')
  const label = document.createElement('span')
  host.appendChild(label)
  document.body.appendChild(host)
  $rt.mount(label, Comp, { props: {} })
  $rt.flushSync()
  const style = host.querySelector('p').style
  return {
    read: () => ({ margin: style.getPropertyValue('margin-top'), color: style.color }),
    remove: () => host.remove(),
    click: () => { host.querySelector('button').click(); $rt.flushSync() },
  }
}

const page = (p, change) => `<script>
  let s = 'margin-top: 1px'
  let m = '1px'
  let c = 'red'
  const go = () => { ${change} }
</script>
${p}<button onclick={go}>go</button>`

describe('style: directives beside a reactive style attribute', () => {
  it('control: the directive changes alone and the style attribute stays', async () => {
    const t = await mount(page('<p style={s} style:color={c}>x</p>', `c = 'blue'`))
    expect(t.read()).toEqual({ margin: '1px', color: 'red' })
    t.click()
    expect(t.read()).toEqual({ margin: '1px', color: 'blue' })
    t.remove()
  })

  it('style={s}: the directive survives a change of s', async () => {
    const t = await mount(page('<p style={s} style:color={c}>x</p>', `s = 'margin-top: 2px'`))
    expect(t.read()).toEqual({ margin: '1px', color: 'red' })
    t.click()
    expect(t.read()).toEqual({ margin: '2px', color: 'red' })
    t.remove()
  })

  it('style="margin-top: {m}": the directive survives a change of m', async () => {
    const t = await mount(page('<p style="margin-top: {m}" style:color={c}>x</p>', `m = '2px'`))
    expect(t.read()).toEqual({ margin: '1px', color: 'red' })
    t.click()
    expect(t.read()).toEqual({ margin: '2px', color: 'red' })
    t.remove()
  })
})
