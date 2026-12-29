/**
 * An instance script runs in source order (VISION RULE 1b), so a statement
 * below `export let start = min` reads the prop's value, default included.
 */
import { describe, it, expect } from 'vitest'
import { compileSource } from '../src/compiler.js'
import * as $rt from '../src/runtime.js'

const render = async (src, props = {}) => {
  const ctx = await compileSource(src, { filename: 'T.mesa', css: false, debug: false })
  expect(ctx.analysis.errors).toEqual([])
  const code = ctx.result.replace(/^import\s+.+?from\s+'[^']+';$/gm, '')
    .replace(/^export default\s+/m, 'const __c = ')
  const C = new Function('$$runtime', code + '\nreturn __c')($rt)
  const host = document.createElement('div')
  const anchor = document.createElement('span')
  host.appendChild(anchor)
  $rt.mount(anchor, C, { props })
  $rt.flushSync()
  return host.textContent
}

const READS_PROP = `<script>
  export let min = 3
  export let start = min
  let current = start
</script>
<p>{current}|{start}</p>`

describe('a prop default that reads another variable is set before the next statement', () => {
  it('control: a literal default is seen by the let below it', async () => {
    expect(await render(READS_PROP.replace('start = min', 'start = 3'))).toBe('3|3')
  })

  it('control: a value the parent passes is seen by the let below it', async () => {
    expect(await render(READS_PROP, { start: 9 })).toBe('9|9')
  })

  it('a default that reads another prop is seen by the let below it', async () => {
    expect(await render(READS_PROP)).toBe('3|3')
  })
})
