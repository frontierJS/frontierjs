/**
 * A plain JavaScript label at the top level of an instance `<script>`
 * (`outer: for (…) { … break outer }`) is ordinary code, not a `$:` form:
 * the statement runs, in source order, as it does without the label.
 */
import { describe, it, expect } from 'vitest'
import { writeFileSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import { compileSource } from '../src/compiler.js'
import { mount, flushSync } from '../src/runtime.js'

const DIR = process.cwd()
let n = 0

async function render(script, template) {
  const file = path.join(DIR, `_plain_label_${process.pid}_${n++}.mjs`)
  const ctx = await compileSource(`<script>\n${script}\n</script>${template}`,
    { filename: 'T.mesa', css: false, dev: false })
  expect(ctx.analysis.errors).toEqual([])
  writeFileSync(file, ctx.result.replace(/'@frontierjs\/mesa\/runtime'/g,
    `'${path.join(DIR, 'src/runtime.js')}'`))
  try {
    const C = (await import('file://' + file)).default
    const host = document.createElement('div')
    document.body.appendChild(host)
    const anchor = document.createElement('span')
    host.appendChild(anchor)
    mount(anchor, C, { props: {} })
    flushSync()
    return host.textContent.trim()
  } finally { try { unlinkSync(file) } catch {} }
}

describe('a plain label at the top level of the instance script', () => {
  it('control: the same loop without a label runs', async () => {
    expect(await render(
      `let n = 0\nconst xs = [1, 2, 3]\nfor (const x of xs) { if (x > 2) break; n = n + x }`,
      `<p>{n}</p>`)).toBe('3')
  })

  it('a labeled loop runs', async () => {
    expect(await render(
      `let n = 0\nconst xs = [1, 2, 3]\nouter: for (const x of xs) { if (x > 2) break outer; n = n + x }`,
      `<p>{n}</p>`)).toBe('3')
  })

  it('a labeled block runs', async () => {
    expect(await render(`let n = 0\nsetup: { n = 5 }`, `<p>{n}</p>`)).toBe('5')
  })
})
