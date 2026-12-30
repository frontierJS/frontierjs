/**
 * Mesa markup inside a `.md` page: which lines are markup, which are prose, and
 * where a tag ends (FJS-5111). Each row was refused, escaped into text, or put
 * the list outside its loop, on a page that reads as ordinary markdown.
 */
import { describe, it, expect } from 'vitest'
import { writeFileSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import * as acorn from 'acorn'
import { compileMd } from '../src/compiler-md.js'

const page = async (source, options) => {
  const ctx = await compileMd(source, { filename: '/r/x.md', ...options })
  expect(ctx.analysis?.errors ?? []).toEqual([])
  acorn.parse(ctx.result, { ecmaVersion: 'latest', sourceType: 'module' })
  return ctx
}
const js = async (source) => (await page(source)).result
const count = (text, re) => (text.match(re) ?? []).length

describe('a block tag with braces of its own', () => {
  it.each([
    ['{#each} with a pattern', '{#each items as { id, name } (id)}\n{name}\n{/each}'],
    ['{#each} over an object', '{#each {length: 3} as _, i}\n{i}\n{/each}'],
    ['{#if} with an object argument', '{#if a === fn({x:1})}\nhi\n{/if}'],
    ['{#snippet} with a pattern', '{#snippet row({ id })}\n{id}\n{/snippet}'],
  ])('%s', async (_, body) => {
    const out = await js(`<script>\nlet items=[]; let a=1; const fn=(x)=>x\n</script>\n\n${body}\n`)
    expect(out).not.toMatch(/&#123;|&lbrace;|<p>\{/)
  })

  it('a header over two lines keeps one list around the loop', async () => {
    const out = await js('<script>\nlet items=[1,2]\n</script>\n\n{#each items\n  as i}\n- {i}\n{/each}\n')
    const [outer, row] = out.match(/template\(`[^`]*`/g)
    expect(outer).toContain('<ul>')
    expect(row).toContain('<li>')
    expect(row).not.toContain('<ul>')
  })
})

describe('a tag markdown does not know', () => {
  it('a dotted component is a component, not text', async () => {
    const out = await js('<script>\nimport Tabs from "./T.mesa"\n</script>\n\n<Tabs.Panel>\n\nhi\n\n</Tabs.Panel>\n\n<Tabs.Panel></Tabs.Panel>\n')
    expect(out).not.toMatch(/&lt;Tabs|<Tabs\.Panel/)
    expect(count(out, /Tabs\.Panel\(/g)).toBe(2)
  })

  it('a modifier on an attribute does not turn the tag into text', async () => {
    const out = await js('<script>\nconst f=()=>{}\n</script>\n\nType here: <input onchange|once={f}>\n')
    expect(out).toContain('Type here: <input')
    expect(out).toMatch(/'change', f, \{ once: true \}/)
  })

  it('a custom element whose name starts with `code` is not a code block', async () => {
    const out = await js('<script>\nlet name="N"\n</script>\n\n<code-tabs>\n\n{name}\n\n</code-tabs>\n\nafter {name}\n\n`x`\n')
    expect(out).not.toMatch(/&#123;|&lbrace;/)
    expect(count(out, /get\(\$\$sig_name\)/g)).toBe(2)
  })
})

it('a brace in a regex keeps its backslash', async () => {
  const out = await js('<script>\nlet a="{x}"; import Card from "./C.mesa"\n</script>\n\n{@html a.replace(/\\{/g, "")}\n\n<Card title={a.replace(/\\{/g, "")} />\n')
  expect(count(out, /\/\\\{\/g/g)).toBe(2)
})

it('a tag shown in a fence does not end the list it sits in', async () => {
  const out = await js('- a\n\n  ```html\n  <b title={[\n   "x"\n  ]} >\n  ```\n- b\n')
  expect(count(out, /<ul/g)).toBe(1)
})

it('an attribute over several lines does not end the list it sits in', async () => {
  const out = await js('- one\n\n  <div title={[\n    "x"\n  ].join("")}>q</div>\n- two\n')
  expect(count(out, /<ul/g)).toBe(1)
})

it('a page and its layout both keep their styles', async () => {
  const layout = path.join(process.cwd(), `_mdlayout_${process.pid}.mesa`)
  writeFileSync(layout, '<main><slot/></main>')
  try {
    const ctx = await page('---\nlayout: L\n---\n\n<style>\n p { color: red }\n</style>\n\npara\n',
      { filename: path.join(process.cwd(), 'x.md'), layouts: { L: layout }, css: false })
    expect(ctx.css?.result).toContain('red')
  } finally { unlinkSync(layout) }
})

it('an export with no value is an export', async () => {
  await js('<script>\nexport const title\n</script>\n# {title}\n')
})
