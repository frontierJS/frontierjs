/**
 * md-tags.test.js — tags CommonMark reads differently from Mesa, in a `.md` body.
 *
 *   FJS-5003  `<mesa:head>` was an autolink: a link on the page, nothing in the head
 *   FJS-5014  `<slot></slot>` alone on a line was a paragraph where `<slot />` is not
 *   FJS-5019  `<Script />` opened a raw-text block that never closed
 */

import { describe, it, expect } from 'vitest'
import { compileMd } from '../src/compiler-md.js'

const compiled = (body, opts) => compileMd(body, { filename: 'Page.md', warning() {}, ...opts })
const htmlOf = async (body, opts) => (await compiled(body, opts)).markdownHTML
const FENCE = '```'

describe('a mesa:* element (FJS-5003)', () => {
  const META = '<mesa:head><meta name="a" content="b"></mesa:head>'

  it('on one line reaches Mesa whole, with no link and no paragraph', async () => {
    expect(await htmlOf(`intro\n\n${META}\n\ntext\n`)).toBe(`<p>intro</p>\n${META}\n<p>text</p>`)
  })

  it('adds its children to the head', async () => {
    expect((await compiled(`${META}\n`)).result).toContain('addToHead')
  })

  it('holds children, blank lines and indentation', async () => {
    const head = '<mesa:head>\n\n    <link rel="x" href="y">\n    <meta name="q" content="z">\n</mesa:head>'
    expect(await htmlOf(`${head}\n\ntext\n`)).toBe(`${head}\n<p>text</p>`)
  })

  it('self-closed, with a > inside an expression', async () => {
    const win = '<mesa:window onkeydown={(e) => { if (e.a > 1) go() }} />'
    expect(await htmlOf(`${win}\n\ntext\n`)).toBe(`${win}\n<p>text</p>`)
  })

  it('inside a paragraph', async () => {
    expect(await htmlOf(`some ${META} prose\n`)).toBe(`<p>some ${META} prose</p>`)
  })

  it('unclosed is refused by name', async () => {
    await expect(compiled('<mesa:head>\n\ntext\n')).rejects.toThrow(/<mesa:head> is never closed/)
  })

  it('stamps its children and the prose after it with the file\'s lines', async () => {
    const { result, markdownHTML } = await compiled(
      '---\nt: x\n---\n<mesa:head>\n\n  <link rel="x" href="y">\n</mesa:head>\n\ntext\n', { dev: true })
    expect(result).toContain('Page.md:6:3')
    expect(markdownHTML).toContain('<p data-fjs-loc="9:1">')
  })
})

describe('an empty pair alone on its line (FJS-5014)', () => {
  it.each([
    ['<slot></slot>', '<slot />'],
    ['<Card></Card>', '<Card />'],
    ['<Card a={1 > 0} b="x"></Card>', '<Card a={1 > 0} b="x" />'],
  ])('%s reads as its self-closed form', async (pair, self) => {
    expect(await htmlOf(`a\n\n${pair}\n\nb\n`)).toBe(await htmlOf(`a\n\n${self}\n\nb\n`))
  })

  it('a pair with content, and a lowercase tag, stay Markdown\'s', async () => {
    expect(await htmlOf('<Card>hi</Card>\n')).toBe('<p><Card>hi</Card></p>')
    expect(await htmlOf('<b></b>\n')).toBe('<p><b></b></p>')
  })
})

describe('a component named for a raw-text element (FJS-5019)', () => {
  it.each(['Script', 'Style', 'Pre', 'Textarea'])('<%s /> does not swallow what follows', async (name) => {
    expect(await htmlOf(`intro\n\n<${name} src="x" />\n\n# Tour\n`))
      .toBe(`<p>intro</p>\n<${name} src="x" />\n<h1 id="tour">Tour</h1>`)
  })

  it('a pair keeps Markdown children, and is not dropped as a script', async () => {
    const ctx = await compiled('intro\n\n<Script>\n\n*hi*\n\n</Script>\n')
    expect(ctx.markdownHTML).toBe('<p>intro</p>\n<Script>\n<p><em>hi</em></p>\n</Script>')
    expect((ctx.analysis?.errors ?? []).join('\n')).not.toMatch(/Markdown body/)
  })

  it.each(['<SCRIPT>globalThis.ran = 1</SCRIPT>', '<Script>\n<script>globalThis.ran = 1</script>\n</Script>'])(
    '%s is still refused', async (body) => {
      const ctx = await compiled(`a\n\n${body}\n`)
      expect(ctx.analysis.errors.join('\n')).toMatch(/in a Markdown body/)
      expect(ctx.result).not.toContain('globalThis.ran')
    })

  it('a heading that shows one slugs the name written', async () => {
    expect(await htmlOf('# The `<Script>` block\n')).toContain('id="the-script-block"')
  })
})

describe('shown rather than used', () => {
  it('stays text in a fence and in inline code', async () => {
    const html = await htmlOf(`${FENCE}\n<mesa:head></mesa:head>\n<slot></slot>\n<Script />\n${FENCE}\n\n\`<mesa:head>\`\n`)
    expect(html).toContain('&#x3C;mesa:head>&#x3C;/mesa:head>\n&#x3C;slot>&#x3C;/slot>\n&#x3C;Script />')
    expect(html).toContain('<code>&#x3C;mesa:head></code>')
  })

  it('stays inside an HTML comment', async () => {
    expect(await htmlOf('<!-- <mesa:head></mesa:head> -->\n\ntext\n'))
      .toBe('<!-- <mesa:head></mesa:head> -->\n<p>text</p>')
  })
})
