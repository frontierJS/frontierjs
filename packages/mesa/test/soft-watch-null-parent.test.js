// A soft watch, `$: s.sel?.n`, is written because `s.sel` may be missing
// (VISION RULE 6). The markup's read of `s.sel?.n` stops at the missing parent,
// so it never reaches the key the watch sits on; it still has to follow the
// watch, or the parent arriving later changes nothing on screen.

import { describe, it, expect, beforeEach } from 'vitest'
import { compileSource } from '../src/compiler.js'
import * as runtime from '../src/runtime.js'

const tick = () => new Promise((r) => setTimeout(r, 0))
const settle = async () => { runtime.flushSync(); await tick() }

// `./store.js` resolves to the object handed in, as one ESM instance would.
async function comp(src, store = {}) {
  const ctx = await compileSource(src, { filename: `/C${Math.random()}.mesa`, dev: false, css: false })
  if (ctx.analysis.errors.length) throw new Error(ctx.analysis.errors[0])
  let code = ctx.result.replace(/^import \{ ([^}]+) \} from '\.\/store\.js';$/m, 'const { $1 } = __store;')
  code = code.replace(/^import\s+.+?from\s+'[^']+';$/gm, '').trim()
  code = code.replace(/^export default\s+/m, 'const __c = ') + '\nreturn __c'
  const Comp = new Function('$$runtime', '__store', code)(runtime, store)
  const a = document.createElement('span')
  document.body.appendChild(a)
  runtime.mount(a, Comp, {})
  await tick()
}

const p = () => document.querySelector('p').textContent
const click = async (sel) => { document.querySelector(sel).click(); await settle() }

const local = (init) => `<script>
  let s = ${init}
  $: s.sel?.n
</script>
<button class="z" onclick={() => { s.sel = { n: 'z' } }}>z</button>
<button class="none" onclick={() => { s.sel = null }}>none</button>
<p>{s.sel?.n}</p>`

beforeEach(() => { document.body.innerHTML = '' })

describe('a soft watch whose parent is missing', () => {
  it('control: a parent present at first render is followed when replaced', async () => {
    await comp(local(`{ sel: { n: 'a' } }`))
    expect(p()).toBe('a')
    await click('.z')
    expect(p()).toBe('z')
  })

  it('shows the value when a null parent arrives', async () => {
    await comp(local(`{ sel: null }`))
    expect(p()).toBe('')
    await click('.z')
    expect(p()).toBe('z')
  })

  it('still follows after the parent was cleared once', async () => {
    await comp(local(`{ sel: { n: 'a' } }`))
    await click('.none')
    expect(p()).toBe('')
    await click('.z')
    expect(p()).toBe('z')
  })

  it('over an import, with the parent undefined (the RULE 6 example)', async () => {
    const store = { cart: {} }
    await comp(`<script>
  import { cart } from './store.js'
  $: cart.items?.length
</script>
<p>{cart.items?.length ?? 'none'}</p>`, store)
    expect(p()).toBe('none')
    runtime.watchProxy(store.cart).items = ['x', 'y']
    await settle()
    expect(p()).toBe('2')
  })
})
