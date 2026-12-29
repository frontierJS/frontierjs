// A load whose FIRST run failed still has no value while it is retried, so a
// `<mesa:boundary>` must hold its body until the retry lands (VISION.md RULE 16:
// "A boundary holds its body until the values it reads land").

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { compileSource } from '../src/compiler.js'
import * as runtime from '../src/runtime.js'
import { flushSync, mount } from '../src/runtime.js'

const settle = async () => { flushSync(); await new Promise((r) => setTimeout(r, 0)); flushSync() }

async function render(src, load) {
  const ctx = await compileSource(src, { filename: '/B.mesa', dev: false, css: false })
  if (ctx.analysis?.errors?.length) throw new Error(ctx.analysis.errors[0])
  let code = ctx.result.replace(/^import\s+.+?from\s+'[^']+';$/gm, '').trim()
  code = code.replace(/^export default\s+/m, 'const __component = ') + '\nreturn __component'
  const Comp = new Function('$$runtime', 'load', code)(runtime, load)
  const wrap = document.createElement('div')
  document.body.appendChild(wrap)
  const label = document.createElement('span')
  wrap.appendChild(label)
  mount(label, Comp, { props: {} })
  await settle()
  return wrap
}

// Each call is settled by hand, so no timer decides what is on screen.
function loader() {
  const calls = []
  const load = () => new Promise((resolve, reject) => calls.push({ resolve, reject }))
  return { load, calls }
}

const shown = (wrap) => [...wrap.querySelectorAll('p')].map((p) => `${p.id}:${p.textContent}`)

const BOUNDARY = `
<mesa:boundary>
  {#snippet pending()}<p id="pending">Loading</p>{/snippet}
  {#snippet failed(e)}<p id="failed">{e.message}</p>{/snippet}
  <p id="content">{user.name}</p>
</mesa:boundary>`

const REFRESH = `
<script>
  const user = await load()
</script>
<button onclick={() => $async.user.refresh()}>retry</button>${BOUNDARY}`

const DEP = `
<script>
  let id = 1
  const user = await load(id)
</script>
<button onclick={() => id++}>next</button>${BOUNDARY}`

let errorSpy
beforeEach(() => {
  document.body.innerHTML = ''
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => { errorSpy.mockRestore() })

describe('a boundary whose first load failed and is run again', () => {
  for (const [how, src] of [['refresh()', REFRESH], ['a dependency change', DEP]]) {
    it(`by ${how}: pending while it runs, then the content`, async () => {
      const { load, calls } = loader()
      const wrap = await render(src, load)
      expect(shown(wrap)).toEqual(['pending:Loading'])
      calls[0].reject(new Error('offline'))
      await settle()
      expect(shown(wrap)).toEqual(['failed:offline'])

      wrap.querySelector('button').click()
      await settle()
      expect(calls.length).toBe(2)
      const during = shown(wrap)
      calls[1].resolve({ name: 'Ann' })
      await settle()
      expect({ during, after: shown(wrap) }).toEqual({ during: ['pending:Loading'], after: ['content:Ann'] })
    })
  }

  it('control: a first load that worked keeps its content through a refresh', async () => {
    const { load, calls } = loader()
    const wrap = await render(REFRESH, load)
    calls[0].resolve({ name: 'Ann' })
    await settle()
    expect(shown(wrap)).toEqual(['content:Ann'])
    wrap.querySelector('button').click()
    await settle()
    expect(shown(wrap)).toEqual(['content:Ann'])
    calls[1].resolve({ name: 'Bea' })
    await settle()
    expect(shown(wrap)).toEqual(['content:Bea'])
  })
})
