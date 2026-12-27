/**
 * md-script.test.js
 *
 * A `.md` body is content, and `extractScript` decides which part of it is code.
 * It used to take the FIRST <script> found anywhere at any depth, splice it into
 * the component factory and delete the element, so a static build imported and
 * RAN a script sitting in a paragraph — with full filesystem, network and
 * `process` access — and served a page that looked clean (FJS-834).
 *
 * Run: npx vitest run md-script.test.js
 */

import { describe, it, expect } from 'vitest'
import { compileMd } from '../src/compiler-md.js'
import { renderComponent } from '../src/render-component.js'

const errorsOf = ctx => (ctx.analysis?.errors ?? []).join('\n')

describe('a <script> in a Markdown body', () => {
  it('promotes a leading block to the component script', async () => {
    const ctx = await compileMd(
      '---\ntitle: T\n---\n<script>\n  let greeting = 1\n</script>\n\n# Hi {greeting}\n',
      { filename: 'Lead.md' }
    )
    expect(errorsOf(ctx)).toBe('')
    expect(ctx.result).toContain('greeting')
  })

  it('promotes a leading block when there is no frontmatter', async () => {
    const ctx = await compileMd('<script>\n  let y = 2\n</script>\n\nHello {y}\n', { filename: 'Bare.md' })
    expect(errorsOf(ctx)).toBe('')
  })

  it('refuses a block that follows content, and does not emit it', async () => {
    const ctx = await compileMd(
      'Hello\n\n<script>globalThis.__mdScriptRan = 1</script>\n\nbye\n',
      { filename: 'Later.md' }
    )
    expect(errorsOf(ctx)).toMatch(/only the block before any content/)
    expect(ctx.result).not.toContain('__mdScriptRan')
  })

  // The compiler parses whatever <script> it finds as JavaScript, so a non-JS
  // type is not a safe passenger either: promoted it executes JSON, passed
  // through it dies as a parse error further down naming nothing.
  it('refuses a leading block that declares a non-JavaScript type', async () => {
    const ctx = await compileMd(
      '<script type="application/ld+json">{"@type":"Article"}</script>\n\nhi\n',
      { filename: 'Ld.md' }
    )
    expect(errorsOf(ctx)).toMatch(/may not declare another type/)
    expect(errorsOf(ctx)).toContain('application/ld+json')
  })

  it('names every refused block rather than the first', async () => {
    const ctx = await compileMd('a\n\n<script>one()</script>\n\nb\n\n<script>two()</script>\n', { filename: 'Two.md' })
    expect(ctx.analysis.errors).toHaveLength(2)
  })

  // A page that documents a component shows its <script>, and the sample was
  // refused as though it were one (FJS-5001).
  describe('shown as code', () => {
    const SHOWN = {
      'a fence':            '```html\n<script>\n  let a = 1\n</script>\n```\n',
      'a fence, no lang':   '```\n<script>let a = 1</script>\n```\n',
      'a tilde fence':      '~~~html\n<script>let a = 1</script>\n~~~\n',
      'a fence in a list':  '- one\n\n  ```html\n  <script>let a = 1</script>\n  ```\n',
      'an indented block':  'text\n\n    <script>let a = 1</script>\n',
      'inline code':        'Put it in `<script>let a = 1</script>` first.\n',
      'two inline halves':  'Between `<script>` and `</script>`.\n',
    }
    for (const [name, sample] of Object.entries(SHOWN)) {
      it(`keeps ${name} as text`, async () => {
        const ctx = await compileMd(`# Hi\n\n${sample}`, { filename: 'Shown.md' })
        expect(errorsOf(ctx)).toBe('')
        expect(ctx.markdownHTML).not.toMatch(/<script/i)
        const { html } = await renderComponent(`# Hi\n\n${sample}`, { filename: 'Shown.md', target: 'fragment' })
        expect(html).toMatch(/&lt;(<[^>]+>)*script/)
      })
    }

    it('leaves the leading block the component script', async () => {
      const ctx = await compileMd(
        `<script>\n  let n = 41\n</script>\n\n{n}\n\n${SHOWN['a fence']}`, { filename: 'Both.md' })
      expect(errorsOf(ctx)).toBe('')
      expect(ctx.result).toContain('41')
    })

    // Each puts a live block where a reader of fences by eye, or of
    // `<script>…</script>` pairs, would take it for part of a sample.
    const LIVE = '<script>globalThis.__mdScriptRan = 1</script>'
    const HIDDEN = {
      'after an unpaired sample':      `Use \`<script>\` here. ${LIVE}\n`,
      'after a paired sample':         `${SHOWN['a fence']}\n${LIVE}\n`,
      'after a fence that closed':     `\`\`\`\nx\n\`\`\`\n\n${LIVE}\n\n\`\`\`\ny\n\`\`\`\n`,
      'between unmatched backticks':   `a \`\` b ${LIVE} c \` d\n`,
      'under a fence indented by four': `x\n\n    \`\`\`\n\n${LIVE}\n\n    \`\`\`\n`,
      'in a hand-written <code>':      `<pre><code>${LIVE}</code></pre>\n`,
    }
    for (const [name, body] of Object.entries(HIDDEN)) {
      it(`still refuses a live block ${name}`, async () => {
        const ctx = await compileMd(`# Hi\n\n${body}`, { filename: 'Hidden.md' })
        expect(errorsOf(ctx)).toMatch(/only the block before any content/)
        expect(ctx.result).not.toContain('__mdScriptRan')
      })
    }

    // Taking the block out leaves markup that does not compile, which is as good.
    it('compiles nothing where a live block sits in raw HTML that holds a fence', async () => {
      await expect(compileMd(`<div>\n\`\`\`\n${LIVE}\n\`\`\`\n</div>\n`, { filename: 'Raw.md' })).rejects.toThrow()
    })

    // The parse that finds code is not the parse that writes the page, so the
    // finished HTML is read again.
    it('refuses a live block that only the finished HTML holds', async () => {
      const addsScript = () => (tree) => { tree.children.push({ type: 'raw', value: LIVE }) }
      const ctx = await compileMd('# Hi\n', { filename: 'Late.md', rehypePlugins: [addsScript] })
      expect(errorsOf(ctx)).toMatch(/only the block before any content/)
      expect(ctx.result).not.toContain('__mdScriptRan')
    })
  })

  // The measurement that matters: renderComponent imports the compiled module
  // under Bun/Node, so a promoted script is remote code execution at build time.
  // Two mechanisms, asserted apart. The strip is what stops the execution, and
  // it would hold on its own; the refusal is what stops a page being rendered
  // with content silently deleted from it. Asserting only the first passed
  // while `renderComponent` still rendered such a page and said nothing
  // (FJS-845).
  it('does not execute a mid-body script during a server render, and refuses the render', async () => {
    delete globalThis.__mdScriptRan
    await expect(renderComponent(
      'Hello <img src="x" alt="a"> and <script>globalThis.__mdScriptRan = 1</script> end.',
      { filename: 'Pwn.md', target: 'fragment' }
    )).rejects.toThrow(/Pwn\.md[\s\S]*only the block before any content/)
    expect(globalThis.__mdScriptRan).toBeUndefined()
  })
})
