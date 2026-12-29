/**
 * Two text runs separated only by a node that draws nothing where it is written
 * ({@const}, <mesa:window>, …) must both reach the page. The template builder
 * coalesced them into one Text node, and the second binding wrote over the first.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { writeFileSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import { compileSource } from '../src/compiler.js'
import { flushSync, mount } from '../src/runtime.js'

let n = 0

async function textOf(src, act) {
  const { result } = await compileSource(src, { filename: `/audit-18_${n}.mesa`, dev: false })
  const file = path.join(process.cwd(), `_tmp_audit-18_${process.pid}_${n++}.mjs`)
  writeFileSync(file, result.replace(/'@frontierjs\/mesa\/runtime'/g, `'./src/runtime.js'`))
  let Comp
  try { Comp = (await import('file://' + file)).default } finally { unlinkSync(file) }
  const wrap = document.createElement('div')
  document.body.appendChild(wrap)
  const label = wrap.appendChild(document.createElement('span'))
  mount(label, Comp, { props: {} })
  flushSync()
  if (act) { act(wrap); flushSync() }
  return wrap.querySelector('p').textContent
}

const A = `<script>export let a = 1</script>`

describe('text on both sides of a node that draws nothing', () => {
  afterEach(() => { document.body.innerHTML = '' })

  it('control: the same text with nothing in between', async () => {
    expect(await textOf(`${A}<p>Total: {a + 1}</p>`)).toBe('Total: 2')
  })

  it('control: {@const} written ahead of all the text', async () => {
    expect(await textOf(`${A}<p>{@const t = a + 1}Total: {t}</p>`)).toBe('Total: 2')
  })

  it('static text before {@const} stays', async () => {
    expect(await textOf(`${A}<p>Total: {@const t = a + 1}{t}</p>`)).toBe('Total: 2')
  })

  it('static text after {@const} stays', async () => {
    expect(await textOf(`${A}<p>{a}{@const t = a + 1} items</p>`)).toBe('1 items')
  })

  it('two live runs around {@const} both show, and both update', async () => {
    const src = `<script>let a = 1</script><p onclick={() => a = 5}>{a} of {@const t = a + 1}{t}</p>`
    expect(await textOf(src)).toBe('1 of 2')
    expect(await textOf(src, (w) => w.querySelector('p').click())).toBe('5 of 6')
  })

  it('two live runs around <mesa:window> both show', async () => {
    expect(await textOf(`${A}<p>A{a}<mesa:window onresize={() => {}} />B{a}</p>`)).toBe('A1B1')
  })
})
