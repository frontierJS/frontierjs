/**
 * A `//` comment on the same line as `</script>` ends where the tag starts.
 *
 * `parseHTML` finds the end of a script by tokenizing it, and acorn's comment
 * reader took the close tag, and every byte of markup after it, as comment
 * text. The component compiled clean and rendered nothing.
 */

import { describe, it, expect, afterEach } from 'vitest'
import { compile } from '../src/compiler.js'
import * as runtime from '../src/runtime.js'

let host = null
afterEach(() => { host?.remove(); host = null })

async function render(source) {
  const ctx = await compile(source, { debug: false, css: false })
  expect(ctx.analysis.errors).toEqual([])
  const code = ctx.result
    .replace(/^import\s+.+?from\s+'[^']+';$/gm, '')
    .replace(/^export default\s+/m, 'const __component = ')
  const component = new Function('$$runtime', `${code}\nreturn __component`)(runtime)
  host = document.createElement('div')
  document.body.appendChild(host)
  const anchor = document.createComment('')
  host.appendChild(anchor)
  component(anchor, {}, null)
  runtime.flushSync()
  return host.innerHTML.replace(/<!--.*?-->/g, '')
}

describe('a line comment before </script> on the same line', () => {
  it('control: the same component renders with no comment, a block comment, or a newline', async () => {
    expect(await render('<script>let a = 1</script><p>{a}</p>')).toBe('<p>1</p>')
    expect(await render('<script>let a = 1 /* count */</script><p>{a}</p>')).toBe('<p>1</p>')
    expect(await render('<script>let a = 1 // count\n</script><p>{a}</p>')).toBe('<p>1</p>')
  })

  it('does not swallow the template', async () => {
    expect(await render('<script>let a = 1 // count</script><p>{a}</p>')).toBe('<p>1</p>')
  })
})
