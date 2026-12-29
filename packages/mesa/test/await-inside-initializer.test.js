/**
 * A top-level `const` whose initializer CONTAINS an `await` without being one —
 * `(await load()).rows`, `await load() || []` — is an awaited const (RULE 15:
 * top-level `await` is valid in a component script). It was emitted as a plain
 * `const` in the non-async component function, so the module did not parse.
 */
import { describe, it, expect } from 'vitest'
import { compileSource } from '../src/compiler.js'
import * as runtime from '../src/runtime.js'

async function mount(init) {
  const src = `<script>
let id = 1
expose(() => { id++ })
const d = ${init}
</script>
<mesa:boundary>
  <p>{d}</p>
  {#snippet failed(error)}<i>{error.message}</i>{/snippet}
</mesa:boundary>`
  const ctx = await compileSource(src, { filename: '/T.mesa', dev: false })
  expect(ctx.analysis.errors).toEqual([])
  const code = ctx.result
    .replace(/^import\s+.+?from\s+'[^']+';$/gm, '')
    .replace(/^export default\s+/m, 'return ')
  const load = async (n) => ({ v: n * 10, none: null })
  let bump
  const Comp = new Function('$$runtime', 'load', 'expose', code)(runtime, load, (fn) => { bump = fn })
  const host = document.createElement('div')
  document.body.appendChild(host)
  const label = document.createComment('')
  host.appendChild(label)
  const instance = runtime.mount(label, Comp, {})
  const settle = async () => {
    runtime.flushSync()
    await new Promise((r) => setTimeout(r, 5))
    runtime.flushSync()
    return host.querySelector('p')?.textContent
  }
  return { bump, settle, destroy: () => { instance.destroy(); host.remove() } }
}

describe('a const whose initializer has an await inside it', () => {
  it.each([
    ['control: the await is the whole initializer', 'await load(id).then((r) => r.v)', '10', '20'],
    ['a member of the awaited value', '(await load(id)).v', '10', '20'],
    ['a fallback after the await', "await load(id).then((r) => r.none) || 'none'", 'none', 'none'],
  ])('%s', async (_, init, first, second) => {
    const c = await mount(init)
    expect(await c.settle()).toBe(first)
    c.bump()
    expect(await c.settle()).toBe(second)
    c.destroy()
  })

  it('control: an async arrow is still a plain function', async () => {
    const ctx = await compileSource(
      '<script>const f = async () => (await load()).v</script><button onclick={f}>go</button>',
      { filename: '/T.mesa', dev: false }
    )
    expect(ctx.analysis.errors).toEqual([])
    expect(ctx.result).not.toContain('asyncDerived')
  })
})
