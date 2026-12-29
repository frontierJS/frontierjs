/**
 * compactDOM collapses whitespace in template TEXT. A text node's value still
 * holds its `{expression}` source at that point, so a string, template or regex
 * literal inside the expression lost its whitespace too.
 */

import { describe, it, expect } from 'vitest'
import { renderComponent } from '../src/render-component.js'

const render = async (src) =>
  (await renderComponent(src, { cwd: '/tmp/mesa', target: 'fragment' })).html
    .replace(/<!--[^>]*-->/g, '')

// Two spaces between q and r; one between r and s.
const script = `<script>let a = 'q  r s'</script>`

describe('compactDOM — whitespace inside a {expression} is JavaScript, not text', () => {
  it('controls: the same expression in an attribute, in an {#if}, and a literal with one space', async () => {
    expect(await render(`${script}<p title={a.split('  ').length}>x</p>`)).toContain('title="2"')
    expect(await render(`${script}{#if a}<p>{a.split('  ').length}</p>{/if}`)).toContain('<p>2</p>')
    expect(await render(`${script}<p>{a.split(' ').length}</p>`)).toContain('<p>4</p>')
  })

  it('keeps two spaces in a string literal', async () => {
    expect(await render(`${script}<p>{a.split('  ').length}</p>`)).toContain('<p>2</p>')
  })

  it('keeps two spaces in a template literal', async () => {
    expect(await render(`${script}<p>{a.split(\`  \`).length}</p>`)).toContain('<p>2</p>')
  })

  it('still collapses the text around the expression', async () => {
    expect(await render(`${script}<p>one\n   {a.split('  ').length}\n   two   three</p>`))
      .toContain('<p>one 2 two three</p>')
  })
})
