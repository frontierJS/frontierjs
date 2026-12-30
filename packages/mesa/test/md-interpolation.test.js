/**
 * FJS-D213 — in a `.md` file, `{…}` interpolates a bare path and nothing else.
 *
 * Markdown prose is Mesa template source, so a brace an author never meant as
 * an expression was compiled as one. `A set {1, 2, 3} of numbers.` rendered
 * "A set 3 of numbers." — a comma operator, valid JS, no error, wrong prose —
 * and FJS-D208's `?? ''` made a free identifier render empty rather than throw.
 *
 * `.mesa` is unchanged: full expressions stay there. The assertions are on
 * RENDERED output, because what the reader sees is the whole claim.
 */

import { describe, it, expect } from 'vitest'
import { compileMd } from '../src/compiler-md.js'
import { renderComponent } from '../src/render-component.js'
import { compile } from '../src/compiler.js'

const md = async body => {
  const ctx = await compileMd(body, { filename: 'Page.md' })
  expect((ctx.analysis?.errors ?? []).join('\n')).toBe('')
  return ctx
}

// Renders the .md through the real server renderer, so the answer is the text
// a reader gets rather than the shape of an emitted template literal.
const renderMd = async body => {
  const { html } = await renderComponent(body, { filename: 'Page.md', target: 'html' })
  return html
}

// ─── prose stays prose ───────────────────────────────────────────────────────

describe('a brace that is not a path is text (FJS-D213)', () => {
  it('a set literal keeps its numbers', async () => {
    expect(await renderMd('A set {1, 2, 3} of numbers.\n'))
      .toContain('A set {1, 2, 3} of numbers.')
  })

  it('a braced word with spaces around it is prose', async () => {
    expect(await renderMd('if x { y } then z\n')).toContain('if x { y } then z')
  })

  it('a call is prose', async () => {
    expect(await renderMd('Run {build()} to start.\n')).toContain('Run {build()} to start.')
  })

  it('an index is prose — a path is an identifier or a member chain', async () => {
    expect(await renderMd('Take {items[0]} first.\n')).toContain('Take {items[0]} first.')
  })

  // An UNCLOSED brace is still a compile error, in .md as in .mesa. It is
  // caught by the tokenizer before parseText sees it, and it is loud — which is
  // not the failure FJS-D213 is about.
  it('an unclosed brace is still refused, loudly', async () => {
    await expect(renderMd('Open { and never close.\n')).rejects.toThrow(/Unterminated/)
  })
})

// ─── a path still interpolates ───────────────────────────────────────────────

describe('a bare path still interpolates (FJS-D213)', () => {
  it('an identifier does', async () => {
    expect(await renderMd('---\ntitle: Catalog\n---\n\nWelcome to {title}.\n'))
      .toContain('Welcome to Catalog.')
  })

  it('a member chain does', async () => {
    expect(await renderMd(
      '<script>\n  const post = { author: { name: "Ada" } }\n</script>\n\nBy {post.author.name}.\n'
    )).toContain('By Ada.')
  })

  it('an optional chain does', async () => {
    expect(await renderMd(
      '<script>\n  const post = { author: null }\n</script>\n\nBy {post.author?.name}!\n'
    )).toContain('By !')
  })
})

// ─── the escape ──────────────────────────────────────────────────────────────

describe('\\{ escapes a brace that would otherwise open one (FJS-D213)', () => {
  // CommonMark strips the backslash itself, so `\{title}` reached Mesa as a
  // live `{title}` and interpolated. Carried across the Markdown step instead.
  it('renders the braces and does not interpolate', async () => {
    const html = await renderMd('---\ntitle: Catalog\n---\n\nEscaped: \\{title} stays.\n')
    expect(html).toContain('{title}')
    expect(html).not.toContain('Catalog stays')
  })
})

// ─── an attribute is markup, not prose ───────────────────────────────────────

describe('an attribute in a .md still takes any expression (FJS-D213)', () => {
  // The same split FJS-D208's coerceNullish makes: a brace in an attribute an
  // author hand-wrote can only have been meant as an expression, where a brace
  // in prose usually was not.
  it('a component prop is compiled', async () => {
    const ctx = await md(`<script>\n  import Counter from './Counter.mesa'\n</script>\n\n<Counter initialCount={2 + 3} />\n`)
    expect(ctx.markdownHTML).toBe('<Counter initialCount={2 + 3} />')
    expect(ctx.result).toContain('2 + 3')
  })

  it('an element attribute is compiled', async () => {
    const ctx = await md('<span data-n="n={1 + 1}">x</span>\n')
    expect(ctx.result).toContain('1 + 1')
  })
})

// CommonMark knows no `{count}` attribute and no unquoted value holding a
// space or a `>`, so a tag with either was escaped to prose and the component
// rendered as its own source text (FJS-4261).
describe('a tag whose attribute CommonMark cannot read is still a tag', () => {
  const html = async body => (await md(
    `<script>\n  import Counter from './Counter.mesa'\n  let count = 1\n  let props = {}\n</script>\n\n${body}\n`
  )).markdownHTML

  it.each([
    '<Counter {count}/>',
    '<Counter {count} />',
    '<Counter {...props} label="a" />',
    '<Counter on={(n) => { count = n > 1 ? n : 1 }} />',
  ])('%s', async (tag) => {
    expect(await html(tag)).toBe(tag)
  })

  it.each([
    'Now <Counter {count}/> clicks.',
    '<button onclick={() => count++}>add</button>',
    '<Counter\nstart={count}\nonchange={(n) => {\ncount = n\n}}\n/>',
  ])('inline: %s', async (text) => {
    expect(await html(text)).toBe(`<p>${text}</p>`)
  })

  it('in a code span it stays code', async () => {
    expect(await html('`<Counter {count}/>`')).toBe('<p><code>&#x3C;Counter &#123;count&#125;/></code></p>')
  })
})

// ─── .mesa is unchanged ──────────────────────────────────────────────────────

describe('a .mesa file still takes any expression (FJS-D213)', () => {
  const out = src => compile(src, { debug: false, css: false }).then(c => c.result)

  it('an arithmetic expression is still compiled', async () => {
    const src = '<script>\n  let a = 1\n  let b = 2\n</script>\n<p>{a + b}</p>'
    expect(await out(src)).toContain('$$runtime.get($$sig_a) + $$runtime.get($$sig_b)')
  })

  it('a call is still compiled', async () => {
    const src = '<script>\n  let n = 1\n</script>\n<p>{String(n)}</p>'
    expect(await out(src)).toContain('$$runtime.call(String, ')
  })
})

// ─── a heading's id ──────────────────────────────────────────────────────────

// FJS-1500. The id is slugged from the Markdown text, before Mesa fills `{…}`
// in, so an interpolated heading was served with its variable name as the id.
describe('a heading id is never slugged from a brace (FJS-1500)', () => {
  const idOf = async body => (await md(body)).markdownHTML.match(/<h\d id="([^"]*)"/)?.[1]

  it('an interpolated heading carries no id', async () => {
    const ctx = await md('## See How {company_name} Can Help You\n')
    expect(ctx.markdownHTML).not.toContain('id=')
  })

  it('an interpolated heading takes no slug from the headings after it', async () => {
    const ctx = await md('## About {name}\n\n## About\n\n## About\n')
    expect(ctx.markdownHTML.match(/id="[^"]*"/g)).toEqual(['id="about"', 'id="about-1"'])
  })

  it('a brace escaped with a backslash is text and slugs without its sentinel', async () => {
    expect(await idOf('## Set \\{x} here\n')).toBe('set-x-here')
  })

  it('a brace in inline code is text', async () => {
    expect(await idOf('## The `{x}` tag\n')).toBe('the-x-tag')
  })

  it('a brace that is not a path is text', async () => {
    expect(await idOf('## A set {1, 2, 3}\n')).toBe('a-set-1-2-3')
  })
})

// ─── a list inside {#each} ───────────────────────────────────────────────────

// Markdown is converted before the loop exists, so remark saw one item and
// wrote one list around it, and every iteration repeated the list (FJS-4299).
describe('a markdown list inside {#each} is one list', () => {
  const tags = `<script>const tags = ['a', 'b']</script>\n\n`

  it('a bullet per iteration renders one <ul>', async () => {
    const html = await renderMd(tags + '{#each tags as tag (tag)}\n- {tag}\n{/each}\n')
    expect(html.match(/<ul>/g)).toHaveLength(1)
    expect(html).toMatch(/<ul>\s*<li>a<\/li>\s*<li>b<\/li>\s*<\/ul>/)
  })

  it('a numbered item per iteration renders one <ol>, nested lists kept', async () => {
    const html = await renderMd(tags + '{#each tags as tag (tag)}\n1. {tag}\n   - x\n{/each}\n')
    expect(html.match(/<ol>/g)).toHaveLength(1)
    expect(html.match(/<ul>/g)).toHaveLength(2)
  })

  it('an {:else} keeps its prose out of the list', async () => {
    const html = await renderMd(`<script>const tags = []</script>\n\n{#each tags as tag (tag)}\n- {tag}\n{:else}\nnone\n{/each}\n`)
    expect(html).toContain('<p>none</p>')
    expect(html).not.toContain('<ul>')
  })

  it('a body holding more than the list is left alone', async () => {
    const html = await renderMd(tags + '{#each tags as tag (tag)}\n- {tag}\n\nafter\n{/each}\n')
    expect(html.match(/<ul>/g)).toHaveLength(2)
  })
})

// FJS-4302 — the README said a bare inline element alone on a line was refused.
// Markdown wraps it in a <p> it also closes, so it compiles; what is refused is
// an element whose closing tag sits past a blank line, where the <p> markdown
// opened around the opening tag closes inside the element.
describe('an inline element alone on a line in markdown', () => {
  it('is wrapped in a closed <p> and renders', async () => {
    await md('# T\n\n<button>Like</button>\n')
    expect(await renderMd('# T\n\n<span>Like</span>\n\nafter\n')).toContain('<p><span>Like</span></p>')
  })

  it('is refused when its closing tag is past a blank line', async () => {
    const ctx = await compileMd('# T\n\n<span>Like\n\n</span>\n', { filename: 'Page.md' }).catch(e => ({ thrown: e.message }))
    const msg = ctx.thrown ?? (ctx.analysis?.errors ?? []).join('\n')
    expect(msg).toContain('</p> closes nothing here')
  })
})

// ─── a link's and an image's URL ─────────────────────────────────────────────

describe('a {path} in a Markdown URL', () => {
  const page = (body) => renderMd(`<script>\n  const id = 7, name = 'Ann', photo = { url: '/a b.png' }, bad = 'javascript:alert(1)'\n</script>\n\n${body}\n`)

  it('interpolates in a link, an image and a reference definition', async () => {
    expect(await page('[x](/u/{id}?a=1&b={name})')).toContain('href="/u/7?a=1&amp;b=Ann"')
    expect(await page('![{name}]({photo.url})')).toMatch(/<img(?=[^>]*src="\/a b\.png")(?=[^>]*alt="Ann")/)
    expect(await page('[x][ref]\n\n[ref]: /r/{id}')).toContain('href="/r/7"')
  })

  it('leaves the rest of the URL encoded, and a brace that is no path a character', async () => {
    expect(await page('[x](</é f/{id}>)')).toContain('href="/%C3%A9%20f/7"')
    expect(await page('[x](/u/{list[0]})')).toContain('href="/u/%7Blist%5B0%5D%7D"')
    expect(await page('[x](/u/\\{id})')).toContain('href="/u/%7Bid%7D"')
  })

  it('refuses a script URL, as any bound href does', async () => {
    expect(await page('[x]({bad})')).not.toContain('javascript:')
  })

  it('reaches a user plugin as written', async () => {
    const seen = []
    const spy = () => (tree) => { const walk = (n) => { if (n.properties?.href) seen.push(n.properties.href); n.children?.forEach(walk) }; walk(tree) }
    await compileMd('<script>const id = 7</script>\n\n[x](/u/{id})', { filename: 'Page.md', rehypePlugins: [spy] })
    expect(seen).toEqual(['/u/{id}'])
  })
})
