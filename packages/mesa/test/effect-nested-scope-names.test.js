// A `$: { }` effect re-runs on a signal it reads even when a nested scope inside
// the block declares its own binding of the same name.

import { describe, it, expect, beforeEach } from 'vitest'
import { compileSource } from '../src/compiler.js'
import * as runtime from '../src/runtime.js'

async function runEffect(body) {
  const log = []
  const src = `<script>
  import { log } from './store.js'
  let n = 0
  $: { ${body} }
</script>
<u onclick={() => n++}>{n}</u>`
  const ctx = await compileSource(src, { filename: `/C${Math.random()}.mesa`, dev: false, css: false })
  if (ctx.analysis.errors.length) throw new Error(ctx.analysis.errors[0])
  const code = ctx.result
    .replace(/^import \{ ([^}]+) \} from '\.\/store\.js';$/gm, 'const { $1 } = __store;')
    .replace(/^import\s+.+?from\s+'[^']+';$/gm, '').trim()
    .replace(/^export default\s+/m, 'const __c = ') + '\nreturn __c'
  const Comp = new Function('$$runtime', '__store', code)(runtime, { log })
  const host = document.createElement('div')
  const anchor = document.createElement('span')
  host.appendChild(anchor)
  document.body.appendChild(host)
  runtime.mount(anchor, Comp, {})
  runtime.flushSync()
  for (let i = 0; i < 2; i++) { host.querySelector('u').click(); runtime.flushSync() }
  expect(host.querySelector('u').textContent).toBe('2')
  return log
}

beforeEach(() => { document.body.innerHTML = '' })

describe('$: { } re-runs on a signal a nested scope happens to shadow', () => {
  it('control: a nested binding with another name', async () => {
    expect(await runEffect('log.push(n); { const m = 5; void m }')).toEqual([0, 1, 2])
  })

  it('control: a read of the inner binding alone is not a read of the signal', async () => {
    expect(await runEffect('{ const n = 5; log.push(n) }')).toEqual([5])
  })

  it('a const in a nested block', async () => {
    expect(await runEffect('log.push(n); { const n = 5; void n }')).toEqual([0, 1, 2])
  })

  it('a for loop variable', async () => {
    expect(await runEffect('log.push(n); for (let n = 0; n < 1; n++) {}')).toEqual([0, 1, 2])
  })

  it('a catch parameter', async () => {
    expect(await runEffect('log.push(n); try { throw 1 } catch (n) { void n }')).toEqual([0, 1, 2])
  })
})
