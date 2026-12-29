/**
 * An entity-written brace is text. `$&lbrace;name&rbrace;` beside an
 * `{expression}` decodes to `${name}` and is then emitted inside a JavaScript
 * template literal, so the page ran it instead of showing it.
 */

import { describe, it, expect } from 'vitest'
import { compile } from '../src/compiler.js'
import * as runtime from '../src/runtime.js'

/** Compile, mount on the client DOM path, and hand back the container. */
async function mount(src) {
  const ctx = await compile(src, { debug: false, css: false })
  if (ctx.analysis.errors.length) throw new Error(ctx.analysis.errors[0])
  const code = ctx.result.replace(/^import\s+.+?from\s+'[^']+';$/gm, '').trim()
    .replace(/^export default\s+/m, 'const __component = ')
  const Component = new Function('$$runtime', code + '\nreturn __component')(runtime)
  const container = document.createElement('div')
  const anchor = document.createComment('')
  container.appendChild(anchor)
  Component(anchor, {}, null)
  runtime.flushSync()
  return container
}

const script = '<script>let c = 1</script>'

describe('decoded text is never run as JavaScript', () => {
  it('control: the same braces without the dollar sign are text', async () => {
    const el = await mount(`${script}<p title="&lbrace;name&rbrace; {c}">&lbrace;name&rbrace; {c}</p>`)
    expect(el.querySelector('p').textContent).toBe('{name} 1')
    expect(el.querySelector('p').getAttribute('title')).toBe('{name} 1')
  })

  it('text beside an expression', async () => {
    const el = await mount(`${script}<p>$&lbrace;name&rbrace; {c}</p>`)
    expect(el.querySelector('p').textContent).toBe('${name} 1')
  })

  it('text beside an expression, where the content is valid JavaScript', async () => {
    const el = await mount(`${script}<p>$&#123;1+1&#125; {c}</p>`)
    expect(el.querySelector('p').textContent).toBe('${1+1} 1')
  })

  it('an attribute value beside an expression', async () => {
    const el = await mount(`${script}<p title="$&lbrace;name&rbrace; {c}">x</p>`)
    expect(el.querySelector('p').getAttribute('title')).toBe('${name} 1')
  })
})
