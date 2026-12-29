/**
 * In a template handler, `last = key` where `key` is the handler's own
 * parameter (or local) must store that local, not the component's reactive
 * `let key`. The right-hand side was rewritten on its own, with the enclosing
 * function's parameters and declarations forgotten, so the handler stored the
 * component's value with no error.
 */
import { describe, it, expect } from 'vitest'
import { writeFileSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import { compileSource } from '../src/compiler.js'
import * as runtime from '../src/runtime.js'

let n = 0

/** Mount `src`, run `act(container)`, answer the <p>'s text afterwards. */
async function after(src, act) {
  const ctx = await compileSource(src, { filename: `/H06_${n}.mesa`, dev: false })
  const js = ctx.result.replace(/'@frontierjs\/mesa\/runtime'/g, `'./src/runtime.js'`)
  const file = path.join(process.cwd(), `_tmp_audit-06_${n++}.mjs`)
  writeFileSync(file, js)
  let Comp
  try { Comp = (await import('file://' + file)).default }
  finally { unlinkSync(file) }

  const container = document.createElement('div')
  document.body.appendChild(container)
  const anchor = document.createComment('')
  container.appendChild(anchor)
  const app = runtime.mount(anchor, Comp, {})
  try {
    runtime.flushSync()
    act(container)
    runtime.flushSync()
    return container.querySelector('p').textContent
  } finally {
    app.destroy()
    container.remove()
  }
}

const click = (c) => c.querySelector('button').click()
const button = (handler) => `<script>
  let n = 100
  let total = 0
</script>
<button onclick={${handler}}>go</button>
<p>{total}|{n}</p>`

describe('a handler local on the right of a write to a reactive let', () => {
  it('control: a local whose name no reactive let shares is stored', async () => {
    expect(await after(button('() => { const m = 5; total = m }'), click)).toBe('5|100')
  })

  it('control: the reactive let itself is stored when nothing shadows it', async () => {
    expect(await after(button('() => { total = n }'), click)).toBe('100|100')
  })

  it('a destructured event parameter, `last = key`', async () => {
    const src = `<script>
  let key = ''
  let last = 'none'
</script>
<mesa:window onkeydown={({ key }) => { last = key }} />
<p>{last}|{key}</p>`
    const press = () => {
      const e = new Event('keydown')
      e.key = 'a'
      window.dispatchEvent(e)
    }
    expect(await after(src, press)).toBe('a|')
  })

  it('a callback parameter, `total += n`', async () => {
    expect(await after(button('() => [1, 2].forEach((n) => { total += n })'), click)).toBe('3|100')
  })

  it('a local const, `total = n`', async () => {
    expect(await after(button('() => { const n = 5; total = n }'), click)).toBe('5|100')
  })

  it('a pattern on the left, `[total] = [n]`', async () => {
    expect(await after(button('() => { const n = 5; [total] = [n] }'), click)).toBe('5|100')
  })
})
