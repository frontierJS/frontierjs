/**
 * email-inlining.test.js — the CSS inliner and renderComponent's email and text output.
 */

import { writeFile, mkdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, it, expect, vi } from 'vitest'
import { inlineCSS } from '../src/css-inliner.js'
import { renderComponent, renderFile } from '../src/render-component.js'

vi.mock('@unocss/core', () => ({
  createGenerator: async () => ({ generate: async () => ({ css: '.u{color:teal}' }) }),
}))

const cwd = path.join(os.tmpdir(), 'mesa-email-inlining')

describe('inlineCSS — what cannot be inlined', () => {
  it('a nested rule keeps its own selector', () => {
    const out = inlineCSS('<p class="a">x</p><style>.a{color:red; &:hover{color:blue} @media print{color:green}}</style>')
    expect(out).toContain('<p class="a" style="color:red">')
    expect(out).toContain('.a:hover{color:blue!important}')
    expect(out).toContain('@media print{.a{color:green!important}}')
  })

  it('keeps state and pseudo-element rules in a <style>', () => {
    const out = inlineCSS('<a>x</a><p>y</p>', "a:hover{color:red} p::before{content:'a'}")
    expect(out).toContain('a:hover{color:red!important}')
    expect(out).toContain('p::before{content:"a"}')
  })

  it('leaves a <style> inside a conditional comment there', () => {
    const mso = '<!--[if mso]><style>.a{color:red}</style><![endif]-->'
    expect(inlineCSS(`${mso}<p class="a">x</p>`, 'p{margin:0}')).toBe(`${mso}<p class="a" style="margin:0">x</p>`)
  })
})

describe('inlineCSS — custom properties', () => {
  it('reads one declared on the element or an ancestor', () => {
    expect(inlineCSS('<div><p class="a">x</p></div>', 'div{--c:red} .a{color:var(--c)}')).toContain('style="color:red"')
    expect(inlineCSS('<p class="a">x</p>', '.a{--c:red;color:var(--c)}')).toContain('--c:red;color:red')
  })

  it('fills an authored style="" no rule matches', () => {
    expect(inlineCSS('<p style="color:var(--c)">x</p>', ':root{--c:red}')).toBe('<p style="color:red">x</p>')
  })
})

describe('inlineCSS — tags a <body> would drop', () => {
  it.each(['<tr><td>x</td></tr>', '<td>x</td>', '<tbody><tr><td>x</td></tr></tbody>'])('keeps %s', (html) => {
    expect(inlineCSS(html, 'td{color:red}')).toBe(html.replace('<td>', '<td style="color:red">'))
  })

  it('keeps a whole document', () => {
    const doc = '<!DOCTYPE html><html><head><title>T</title></head><body bgcolor="red"><p>x</p></body></html>'
    const out = inlineCSS(doc, 'p{margin:0} @media print{p{margin:1px}}')
    expect(out).toMatch(/^<!DOCTYPE html><html><head><title>T<\/title><style>[\s\S]*<\/style>\s*<\/head><body bgcolor="red">/)
    expect(out).toContain('<p style="margin:0">')
  })
})

describe('renderComponent — email, text and options', () => {
  it('keeps the link between !mso markers in the text part', async () => {
    const src = `<div>{@html '<!--[if !mso]><!-- --><a href="u">Real</a><!--<![endif]--><p>KEEP</p><!--[if mso]>v<![endif]-->end'}</div>`
    const { text } = await renderComponent(src, { cwd, target: 'email' })
    expect(text).toContain('Real (u)')
    expect(text).toContain('KEEP')
  })

  it('writes what <mesa:head> wrote into the document head', async () => {
    const src = '<mesa:head><title>Hi</title><meta name="x" content="y"></mesa:head><p>x</p>'
    const { html } = await renderComponent(src, { cwd, target: 'email' })
    const head = html.slice(0, html.indexOf('</head>'))
    expect(head.match(/<title>[^<]*<\/title>/g)).toEqual(['<title>Hi</title>'])
    expect(head).toContain('name="x"')
  })

  it('a subject export takes the title over <mesa:head>', async () => {
    const src = `<script module>\n  export const subject = 'S'\n</script>\n<mesa:head><title>Hi</title></mesa:head><p>x</p>`
    const { html } = await renderComponent(src, { cwd, target: 'email' })
    expect(html.match(/<title>[^<]*<\/title>/g)).toEqual(['<title>S</title>'])
  })

  it('waits for an async createGenerator', async () => {
    const { html } = await renderComponent('<p class="u">x</p>', { cwd, unocss: {} })
    expect(html).toContain('.u{color:teal}')
  })

  it('renderFile applies transformSource to the entry file', async () => {
    await mkdir(cwd, { recursive: true })
    const file = path.join(cwd, 'Entry.mesa')
    await writeFile(file, '<p>TOKEN</p>')
    const { html } = await renderFile(file, { transformSource: (s) => s.replace('TOKEN', 'DONE') })
    expect(html).toContain('DONE')
  })
})
