/**
 * `const { a, b } = await load()` compiled each name to a read of the awaited
 * value taken once, during setup, while that value is still undefined, so the
 * component threw out of mount and a <mesa:boundary> in it never got to run.
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { compileSource } from '../src/compiler.js'
import * as $rt from '../src/runtime.js'

const build = async (src) => {
  const ctx = await compileSource(src, { filename: '/t/T.mesa', css: false, debug: false, dev: false })
  expect(ctx.analysis.errors).toEqual([])
  const code = ctx.result.replace(/^import\s+.+?from\s+'[^']+';$/gm, '')
    .replace(/^export default\s+/m, 'const __c = ')
  return new Function('$$runtime', code + '\nreturn __c')($rt)
}

const mount = (Comp) => {
  const c = document.createElement('div')
  document.body.appendChild(c)
  const l = document.createElement('span')
  c.appendChild(l)
  $rt.mount(l, Comp, { props: {} })
  $rt.flushSync()
  return c
}

const settle = async () => { await new Promise((r) => setTimeout(r, 0)); $rt.flushSync() }

const page = (script) => `<script>
const load = async () => ({ a: 1, b: 2 })
${script}
</script>
<mesa:boundary>{#snippet failed(e)}F{/snippet}<p>{a}{b}</p></mesa:boundary>`

beforeEach(() => { document.body.innerHTML = '' })

describe('a destructured top-level await', () => {
  it('control: the same load bound to one name shows its values once loaded', async () => {
    const c = mount(await build(page('const d = await load()\nconst a = d?.a\nconst b = d?.b')))
    await settle()
    expect(c.textContent).toBe('12')
  })

  it('shows the destructured values once loaded', async () => {
    const c = mount(await build(page('const { a, b } = await load()')))
    await settle()
    expect(c.textContent).toBe('12')
  })
})
