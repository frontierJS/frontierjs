/*
 * A snippet that destructures its parameter, nested in another that does.
 *
 * Each pattern compiles to one getter parameter and a read per name. Both
 * getters were called `$$arg0`, so inside the inner snippet every name the
 * OUTER pattern bound read the inner snippet's argument instead.
 */
import { describe, it, expect } from 'vitest'
import { compileSource } from '../src/compiler.js'
import * as $rt from '../src/runtime.js'

const build = async (src, name, Child) => {
  const ctx = await compileSource(src, { filename: name, css: false, debug: false })
  expect(ctx.analysis.errors, name).toEqual([])
  const code = ctx.result.replace(/^import\s+.+?from\s+'[^']+';$/gm, '')
    .replace(/^export default\s+/m, 'const __c = ')
  return new Function('$$runtime', 'Child', code + '\nreturn __c')($rt, Child)
}
const mount = (Comp) => {
  const host = document.createElement('div')
  const at = document.createElement('span')
  host.appendChild(at)
  $rt.mount(at, Comp, { props: {} })
  $rt.flushSync()
  return host
}
const text = (host) => host.querySelector('i').textContent

const nested = (outer, inner, a, b) => `<script>
  let o = { a: 'A' }, q = { b: 'B' }
</script>
{#snippet outer(${outer})}
  {#snippet inner(${inner})}<i>{${a}}-{${b}}</i>{/snippet}
  {@render inner(q)}
{/snippet}
{@render outer(o)}`

describe('nested snippets that each destructure their parameter', () => {
  it('control: a pattern inside a plain parameter reads both arguments', async () => {
    expect(text(mount(await build(nested('p', '{ b }', 'p.a', 'b'), 'T.mesa')))).toBe('A-B')
  })

  it('control: a plain parameter inside a pattern reads both arguments', async () => {
    expect(text(mount(await build(nested('{ a }', 'p', 'a', 'p.b'), 'T.mesa')))).toBe('A-B')
  })

  it('the outer name keeps reading the outer argument', async () => {
    expect(text(mount(await build(nested('{ a }', '{ b }', 'a', 'b'), 'T.mesa')))).toBe('A-B')
  })

  it('so does one read in a snippet handed to a component', async () => {
    const Child = await build(`<script>export let children = null
  const menu = { id: 'menu-1' }</script>{@render children?.(menu)}`, 'Child.mesa')
    const Page = await build(`<script>
  import Child from './Child.mesa'
  const user = { id: 'user-7' }
</script>
{#snippet row({ id })}
  <Child>{#snippet children({ id: menuId })}<i>{id}-{menuId}</i>{/snippet}</Child>
{/snippet}
{@render row(user)}`, 'Page.mesa', Child)
    expect(text(mount(Page))).toBe('user-7-menu-1')
  })
})
