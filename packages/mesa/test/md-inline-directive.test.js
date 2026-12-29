/**
 * An inline block directive in a `.md` prose line keeps its expression.
 *
 * Only a directive ALONE on its line was held aside from the Markdown step. One
 * inside a sentence was escaped with the prose, so `{#if a && b}` reached Mesa as
 * `{#if a &#x26;&#x26; b}` and the file was refused.
 */

import { describe, it, expect } from 'vitest'
import { renderComponent } from '../src/render-component.js'

const SCRIPT = '<script>\n  let a = 1\n  let b = 2\n</script>\n\n'

const textOf = async (body, filename = 'Page.md') => {
  const { html } = await renderComponent(SCRIPT + body + '\n', { filename, target: 'html' })
  return html.replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]*>/g, '').trim()
}

describe('an inline directive in Markdown prose', () => {
  // Controls: the same line with no `&` or `<`, the directive alone on its line,
  // and the same line in a .mesa file.
  it('control: the ordinary neighbors render', async () => {
    expect(await textOf('Hi {#if a}yes{/if} there')).toBe('Hi yes there')
    expect(await textOf('{#if a && b}\nyes\n{/if}')).toBe('yes')
    expect(await textOf('<p>Hi {#if a && b}yes{/if} there</p>', 'Page.mesa')).toBe('Hi yes there')
    expect(await textOf('<p>Hi {#if a < b}yes{/if} there</p>', 'Page.mesa')).toBe('Hi yes there')
  })

  it('{#if a && b} renders its branch', async () => {
    expect(await textOf('Hi {#if a && b}yes{/if} there')).toBe('Hi yes there')
  })

  it('{#if a < b} renders its branch', async () => {
    expect(await textOf('Hi {#if a < b}yes{/if} there')).toBe('Hi yes there')
  })
})
