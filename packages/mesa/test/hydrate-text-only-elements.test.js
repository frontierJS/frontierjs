/**
 * A `hydratable: true` server render keeps its markers out of `<title>` and
 * `<textarea>`. HTML reads both as text to the close tag, so a comment written
 * inside one is text a person sees: in the tab, or in the box they type in.
 *
 * Trap: happy-dom reads a comment inside both as a comment, which no browser
 * does, so `adopt()` puts the element's content back as the text HTML says it
 * is before the client sees the page.
 *
 * Trap: each module is written to the package root so its runtime imports
 * resolve, and removed after the import.
 */
// @vitest-environment happy-dom
import { describe, it, expect, vi } from 'vitest'
import { writeFileSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import { compile } from '../src/compiler.js'
import { renderToParts } from '../src/render.js'
import { hydrate, flushSync } from '../src/runtime.js'

let n = 0
async function build(src) {
  const id = n++, out = {}
  for (const target of ['server', undefined]) {
    const { result } = await compile(src, { target, filename: `Rc${id}.mesa`, dev: true, css: false, warning: () => {}, hydratable: true })
    const file = path.join(process.cwd(), `_tmp_audit-45_${id}_${target ?? 'dom'}.mjs`)
    writeFileSync(file, result
      .replace(/'@frontierjs\/mesa\/runtime\/server'/g, `'./src/runtime-server.js'`)
      .replace(/'@frontierjs\/mesa\/runtime'/g, `'./src/runtime.js'`))
    try { out[target ?? 'dom'] = (await import('file://' + file)).default } finally { unlinkSync(file) }
  }
  return out
}
const render = (c, props = {}) => renderToParts(c.server, props, { target: 'server', hydratable: true })
// What stands between the tags, which an HTML parser takes as text.
const inside = (html, tag) => html.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`))[1]

const SCRIPT = `<script>\n  export let v = 'hi'\n</script>\n`
const BUTTON = `<button onclick={() => v = 'yo'}>go</button>`

async function adopt(src, tag) {
  const c = await build(src)
  const root = document.createElement('div')
  const { html } = await render(c)
  root.innerHTML = html
  document.body.append(root)
  const el = root.querySelector(tag)
  if (tag === 'textarea') el.textContent = inside(html, tag)
  const before = el.textContent
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  hydrate(root, c.dom)
  const warned = warn.mock.calls.map((a) => String(a[0]))
  warn.mockRestore()
  root.querySelector('button').click()
  flushSync()
  const now = root.querySelector(tag)
  root.remove()
  return { before, warned, kept: now === el, after: now.textContent }
}

describe('a hydratable render and the elements whose content is text', () => {
  it('control: a live text in a <p> is marked, adopted and kept live', async () => {
    const c = await build(`${SCRIPT}<p>a {v}</p>${BUTTON}`)
    expect(inside((await render(c)).html, 'p')).toMatch(/^a hi<!--m 0 \w+-->$/)
    expect(await adopt(`${SCRIPT}<p>a {v}</p>${BUTTON}`, 'p'))
      .toEqual({ before: 'a hi', warned: [], kept: true, after: 'a yo' })
  })

  it('writes no marker inside a <title>', async () => {
    const c = await build(`${SCRIPT}<mesa:head><title>a {v}</title></mesa:head>${BUTTON}`)
    expect(inside((await render(c)).head, 'title')).toBe('a hi')
    expect(inside((await render(c, { v: '' })).head, 'title')).toBe('a ')
  })

  it('writes no marker inside a <title> whose one binding is empty', async () => {
    const c = await build(`${SCRIPT}<mesa:head><title>{v}</title></mesa:head>${BUTTON}`)
    expect(inside((await render(c, { v: '' })).head, 'title')).toBe('')
  })

  it('writes no marker inside a <textarea>', async () => {
    const c = await build(`${SCRIPT}<textarea>a {v}</textarea>${BUTTON}`)
    expect(inside((await render(c)).html, 'textarea')).toBe('a hi')
  })

  it('adopts the <textarea> the server wrote, and keeps its text live', async () => {
    expect(await adopt(`${SCRIPT}<textarea>a {v}</textarea>${BUTTON}`, 'textarea'))
      .toEqual({ before: 'a hi', warned: [], kept: true, after: 'a yo' })
  })
})
