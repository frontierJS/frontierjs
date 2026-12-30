/**
 * md-loc.test.js
 *
 * `data-fjs-loc` on a `.md` file's elements names a line of the FILE. The
 * Markdown compiles to a Mesa template whose lines are not the file's, so an
 * 11-line file stamped its heading `x.md:12:1` and alt-click opened the wrong
 * line (FJS-1711).
 */

import { describe, it, expect } from 'vitest'
import { compileMd } from '../src/compiler-md.js'

const locs = (ctx) => [...ctx.result.matchAll(/<(\w+)[^>]* data-fjs-loc="([^"]*)"/g)].map((m) => `${m[1]} ${m[2]}`)

const SRC =
  '---\ntitle: T\n---\n<script>\n  let n = 1\n</script>\n\n# Head\n\nPara one\nstill one.\n\n- a\n- b\n\n{#if n}\nyes **bold**\n{/if}\n'

describe('data-fjs-loc on Markdown', () => {
  it('names the line of the file, past frontmatter and the script block', async () => {
    const ctx = await compileMd(SRC, { filename: '/r/x.md', locRoot: '/r', loc: true })
    expect(locs(ctx)).toEqual([
      'h1 x.md:8:1',
      'p x.md:10:1',
      'ul x.md:13:1',
      'li x.md:13:1',
      'li x.md:14:1',
      'p x.md:17:1',
      'strong x.md:17:5',
    ])
  })

  it('counts from the top of a file with no frontmatter and no script', async () => {
    const ctx = await compileMd('# One\n\ntwo\n', { filename: '/r/y.md', locRoot: '/r', loc: true })
    expect(locs(ctx)).toEqual(['h1 y.md:1:1', 'p y.md:3:1'])
  })

  // Sierra synthesizes a script block for an auto-import, so the source handed
  // over is four lines longer than the file; every prose stamp was four past its own.
  it('maps each line back through locLines when the caller rewrote the file', async () => {
    const prepared = "---\ntitle: T\n---\n<script>\nimport { name } from '/s.js'\n</script>\n\n\n# Head\n\nHi {name}.\n"
    const locLines = [1, 2, 3, 3, 3, 3, 3, 4, 5, 6, 7, 8]
    const ctx = await compileMd(prepared, { filename: '/r/x.md', locRoot: '/r', loc: true, locLines })
    expect(locs(ctx)).toEqual(['h1 x.md:5:1', 'p x.md:7:1'])
  })

  // The highlighter matched a bare <pre><code>, so the stamp left every fence
  // plain in dev while the build colored it (FJS-5004).
  it('highlights a fence the same with the stamp as without it', async () => {
    const fence = '```ts\nimport { a } from \'b\'\n```\n'
    const opts = { filename: '/r/x.md', locRoot: '/r' }
    const dev = (await compileMd(fence, { ...opts, loc: true })).markdownHTML
    const built = (await compileMd(fence, { ...opts, loc: false })).markdownHTML
    expect(built).toContain('<code language="ts"><strong>import</strong>')
    expect(dev).toContain('<pre data-fjs-loc="1:1">')
    expect(dev.replace(/ data-fjs-loc="[^"]*"/g, '')).toBe(built)
  })

  it('stamps nothing when loc is off', async () => {
    const ctx = await compileMd(SRC, { filename: '/r/x.md', locRoot: '/r', loc: false })
    expect(ctx.result).not.toContain('data-fjs-loc')
    expect(ctx.markdownHTML).not.toContain('data-fjs-loc')
  })
})

// FJS-2117: raw HTML in prose is text to remark, so it is stamped in the raw.
describe('data-fjs-loc on raw HTML in Markdown', () => {
  const RAW =
    '# Head\n\nSome <span class="a">raw</span> and <Counter start={1} /> here.\n\n<div class="box" title="a > b">\nblock\n  <em>x</em>\n</div>\n'

  it('names the file line and column of each raw tag', async () => {
    const ctx = await compileMd(RAW, { filename: '/r/x.md', locRoot: '/r', loc: true })
    expect(locs(ctx)).toEqual([
      'h1 x.md:1:1',
      'p x.md:3:1',
      'span x.md:3:6',
      'div x.md:5:1',
      'em x.md:7:3',
    ])
  })

  it('counts past frontmatter and the script block', async () => {
    const src = '---\ntitle: T\n---\n<script>\n  let n = 1\n</script>\n\nhi <b>there</b>\n'
    const ctx = await compileMd(src, { filename: '/r/x.md', locRoot: '/r', loc: true })
    expect(locs(ctx)).toEqual(['p x.md:8:1', 'b x.md:8:4'])
  })

  // The braces CommonMark cannot read cross it as a padded name (FJS-4261),
  // which must not move the tags after them.
  it('keeps the place of a tag after a brace attribute', async () => {
    const src = 'Go <Counter {...props} /> and <b>x</b>\n\n<Counter\n  on={(n) => {\n    go(n)\n  }}\n/>\n\n<i>y</i>\n'
    const ctx = await compileMd(src, { filename: '/r/x.md', locRoot: '/r', loc: true })
    expect(locs(ctx)).toEqual(['p x.md:1:1', 'b x.md:1:31', 'p x.md:3:1', 'p x.md:9:1', 'i x.md:9:1'])
  })

  // Mesa refuses any attribute on a slot, so a stamped one failed every
  // preview build of a layout written in Markdown.
  it('leaves a slot unstamped', async () => {
    const src = '# Head\n\n<slot />\n\n<div><slot name="aside" /></div>\n'
    const ctx = await compileMd(src, { filename: '/r/x.md', locRoot: '/r', loc: true })
    expect(ctx.markdownHTML).not.toMatch(/<slot[^>]*data-fjs-loc/)
    expect(locs(ctx)).toEqual(['h1 x.md:1:1', 'div x.md:5:1'])
  })
})

// Each of these is spelled in another width while Markdown reads it, so a tag
// after it on the line was stamped too far along (FJS-5074).
describe('data-fjs-loc after a piece Markdown never sees as written', () => {
  const boldAt = async (src) => {
    const ctx = await compileMd(src, { filename: '/r/x.md', locRoot: '/r', loc: true, autoImport: () => './C.mesa' })
    return locs(ctx).find((l) => l.startsWith('strong'))
  }

  it.each([
    ['an escaped brace', '\\{a\\} **b**\n'],
    ['an escaped brace on a later line', 'one\ntwo \\{x} **b**\n'],
    ['a shorthand attribute', '<Card {a} /> **b**\n'],
    ['a long attribute', '<Card title={a + b + c} /> **b**\n'],
    ['an attribute over several lines', '<Card on={() => {\n  go()\n}} /> **b**\n'],
    ['an inline mesa element', 'x <mesa:element this={"i"}>q</mesa:element> **b**\n'],
    ['a directive', '{#if a}**b**{/if}\n'],
  ])('keeps the column after %s', async (_, src) => {
    const lines = src.slice(0, src.indexOf('**b')).split('\n')
    expect(await boldAt(`<script>\n  let a = 1, b = 2, c = 3\n  const go = () => {}\n</script>\n\n${src}`))
      .toBe(`strong x.md:${lines.length + 5}:${lines.at(-1).length + 1}`)
  })
})

// A diagnostic named the generated template, several lines off (FJS-5074).
describe('an error in Markdown names the file', () => {
  const said = async (src, config = {}) => {
    try {
      const ctx = await compileMd(src, { filename: '/r/x.md', onwarn: () => {}, ...config })
      return [...ctx.analysis.errors, ...ctx.analysis.warnings].map(String).join('\n')
    } catch (e) {
      expect(e.pos).toBeUndefined()
      expect(e.loc).toBeUndefined()
      return e.message
    }
  }
  const HEAD = '---\ntitle: T\n---\n<script>\n  let n = 1\n  const d = n * 2\n</script>\n\n# Hi\n\n'

  it.each([
    ['a component nothing binds', HEAD + 'para\n\n<Nope />\n', '13:1'],
    ['one in a list', HEAD + '- a\n- b\n\n  <Nope />\n', '14:3'],
    ['one in a quote', HEAD + '> q\n> <Nope />\n', '12:3'],
    ['an attribute', HEAD + '<b title={}}>q</b>\n', '11:4'],
    ['an unclosed block', HEAD + '{#if n}\n\ntext\n', '11:1'],
    ['an unclosed element', HEAD + 'a **b <Nope>** c\n', '11:7'],
    ['the script', '---\ntitle: T\n---\n<script>\n  let a = 1\n  a = = 2\n</script>\n\n# Hi\n', '6:7'],
    ['an assignment in the script', '---\ntitle: T\n---\n<script>\n  let n = 1\n  const d = n * 2\n  function f() { d = 3 }\n</script>\n\n{d}\n', '7:18'],
  ])('for %s', async (_, src, place) => {
    expect(await said(src)).toContain(`/r/x.md:${place}`)
  })

  it('says one place for a script that does not parse', async () => {
    expect(await said('<script>\n  a = = 2\n</script>\n')).not.toMatch(/\(\d+:\d+\)/)
  })

  it('names the same place under a layout', async () => {
    const src = '---\nlayout: ./L.mesa\n---\n\n# Hi\n\n<style>b { color: red }</style>\n\n<Nope />\n'
    expect(await said(src)).toContain('/r/x.md:9:1')
  })

  it('maps the line back through locLines', async () => {
    const src = "<script>\nimport { x } from '/s.js'\n</script>\n\n<Nope />\n"
    expect(await said(src, { locLines: [1, 1, 1, 1, 1, 2] })).toContain('/r/x.md:1:1')
  })
})

describe('source marks in Markdown', () => {
  it('hold offsets of the file', async () => {
    const src = '---\ntitle: T\n---\n\n<script>\n  let count = 1\n</script>\n\n# Hi {count}\n\n<b>x</b> \\{y\\} {count}\n'
    const { result } = await compileMd(src, { filename: '/r/x.md', sourceMarks: true })
    expect([...result.matchAll(/\/\*@m(\d+)\*\//g)].map((m) => +m[1]))
      .toEqual([src.indexOf('# Hi'), src.indexOf(' \\{y')])
  })

  it('leave nothing of their own in the page', async () => {
    const ctx = await compileMd('# Hi\n\na `{x}` **b**\n\n<i>c</i>\n', { filename: '/r/x.md' })
    expect(ctx.result + ctx.markdownHTML).not.toMatch(/[\uE000-\uF8FF]/)
  })
})
