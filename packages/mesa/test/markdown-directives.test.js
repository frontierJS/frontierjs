/**
 * markdown-directives.test.js — Mesa syntax inside Markdown structure: lists,
 * quotes, comments, attributes written as prose.
 */

import { describe, it, expect } from 'vitest'
import { compileMd } from '../src/compiler-md.js'

const compiled = (body) => compileMd(body, { filename: 'Page.md', warning() {} })
const htmlOf = async (body) => (await compiled(body)).markdownHTML
const errorsOf = async (body) => (await compiled(body)).analysis?.errors ?? []

describe('held pieces inside a list item or a quote', () => {
  it('a mesa:head over several lines leaves the list whole', async () => {
    const html = await htmlOf('- a\n\n  <mesa:head>\n    <title>q</title>\n  </mesa:head>\n\n  more\n- b')
    expect(html.match(/<ul>/g)).toHaveLength(1)
    expect(html).toContain('<p>more</p>\n</li>')
  })

  it('a mesa:head in a quote carries no quote marks', async () => {
    const html = await htmlOf('> <mesa:head>\n>   <title>q</title>\n> </mesa:head>\n\nx')
    expect(html).toContain('<mesa:head>\n  <title>q</title>\n</mesa:head>\n</blockquote>')
  })

  it('an indented directive stays in its list item', async () => {
    const html = await htmlOf('1. one\n   {#if a}\n   more\n   {/if}\n2. two')
    expect(html.match(/<ol>/g)).toHaveLength(1)
    expect(html).toContain('<li>one\n{#if a}\nmore\n{/if}\n</li>')
  })

  it('a directive indented outside a list is not a code block', async () => {
    expect(await htmlOf('x\n\n    {#if a}\n\ny\n\n    {/if}')).not.toContain('<pre>')
  })
})

describe('directives in an HTML comment', () => {
  it('stay part of the comment', async () => {
    const src = '<!--\n{#if a}\nsecret\n{/if}\n-->\ndone'
    expect(await errorsOf(src)).toEqual([])
    expect(await htmlOf(src)).toBe('<!--\n{#if a}\nsecret\n{/if}\n-->\n<p>done</p>')
  })
})

describe('Markdown inside a mesa:* element', () => {
  it('is converted when a blank line sets it apart', async () => {
    const html = await htmlOf("<mesa:element this={'aside'}>\n\n**bold**\n\n- x\n\n</mesa:element>")
    expect(html).toContain('<strong>bold</strong>')
    expect(html).toContain('<li>x</li>')
  })

  it('is left as written against the opening tag', async () => {
    const html = await htmlOf("<mesa:element this={'aside'}>\n**bold**\n</mesa:element>")
    expect(html).toContain('**bold**')
  })
})

describe('a frontmatter key the script binds', () => {
  it.each(['const title = "B"', 'let { a: title } = { a: 1 }', 'import title from "./t.js"', 'function title() {}'])(
    'is not declared again: %s', async (line) => {
      expect(await errorsOf(`---\ntitle: a\n---\n<script>\n${line}\n</script>\n# x`)).toEqual([])
    })

  it('is still declared when only a nested scope binds the name', async () => {
    const { result } = await compiled('---\ntitle: a\n---\n<script>\nfunction f() { const title = 1 }\n</script>\n{title}')
    expect(result).toContain("'title' is declared `export const`")
  })
})

describe('braces written as prose', () => {
  it('are literal in an alt and a link title', async () => {
    const html = await htmlOf('![a {1, 2} c](/x.png) [q](/a "set {1, 2}") ![{n}](/y "{t}")')
    expect(html).toContain('alt="a &#123;1, 2} c"')
    expect(html).toContain('title="set &#123;1, 2}"')
    expect(html).toContain('alt="{n}" title="{t}"')
  })

  it('are literal when spelled as an entity', async () => {
    const html = await htmlOf('a &#123;name&#125; b &lbrace;name&rbrace; c &#x7B;name}')
    expect(html).toBe('<p>a &#123;name} b &#123;name} c &#123;name}</p>')
  })

  it('leave an entity in code as written', async () => {
    expect(await htmlOf('`&#123;x}`')).toContain('#123;x')
  })
})
