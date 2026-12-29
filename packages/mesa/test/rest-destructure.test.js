/**
 * A top-level destructure with a rest element declares each of its names once.
 *
 * `const { a, ...rest } = obj` emitted `const a = …` for the name the compiler
 * expanded AND the author's whole statement beside it, so the module declared
 * `a` twice and did not parse.
 */

import { describe, it, expect, afterEach } from 'vitest'
import * as acorn from 'acorn'
import { compile } from '../src/compiler.js'
import * as runtime from '../src/runtime.js'

let host, app
afterEach(() => { app?.destroy(); host?.remove(); app = host = null })

/** Compile, refuse a module that does not parse, mount, and return the text. */
async function render(src) {
  const ctx = await compile(src, { debug: false, css: false })
  expect(ctx.analysis.errors).toEqual([])
  acorn.parse(ctx.result, { sourceType: 'module', ecmaVersion: 'latest' })
  const code = ctx.result
    .replace(/^import\s+.+?from\s+'[^']+';$/gm, '')
    .replace(/^export default\s+/m, 'const __component = ')
  const Component = new Function('$$runtime', code + '\nreturn __component')(runtime)
  host = document.createElement('div')
  const anchor = document.createComment('')
  host.appendChild(anchor)
  document.body.appendChild(host)
  app = runtime.mount(anchor, Component, { props: {} })
  runtime.flushSync()
  return host.querySelector('p').textContent
}

describe('a rest element in a top-level destructure', () => {
  it('control: the same destructure without a rest element renders', async () => {
    expect(await render(`<script>
const { a, b } = { a: 1, b: 2 }
</script>
<p>{a}|{b}</p>`)).toBe('1|2')
  })

  it('control: a rest element alone renders', async () => {
    expect(await render(`<script>
const { ...rest } = { a: 1, b: 2 }
</script>
<p>{rest.a}|{rest.b}</p>`)).toBe('1|2')
  })

  it('object: const { a, ...rest } = obj', async () => {
    expect(await render(`<script>
const { a, ...rest } = { a: 1, b: 2 }
</script>
<p>{a}|{rest.b}|{'a' in rest}</p>`)).toBe('1|2|false')
  })

  it('array: const [a, ...rest] = xs', async () => {
    expect(await render(`<script>
const [a, ...rest] = [1, 2, 3]
</script>
<p>{a}|{rest.join()}</p>`)).toBe('1|2,3')
  })
})
