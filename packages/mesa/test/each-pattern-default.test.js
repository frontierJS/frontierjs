/**
 * A default (`{ a = d }`) or a computed key (`{ [k]: v }`) in an `{#each}`
 * destructuring pattern is an expression, so a component `let`, prop or
 * derived `const` in it has to be read through its signal like any other read.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { compileSource } from '../src/compiler.js'
import { createRoot, flushSync, mount } from '../src/runtime.js'

let n = 0
let instance = null
afterEach(() => { instance?.destroy(); instance = null; document.body.innerHTML = '' })

async function build(src, opts = {}) {
  const ctx = await compileSource(src, { filename: '/Rows.mesa', dev: false, ...opts })
  const file = path.join(process.cwd(), `_tmp_audit-23_${process.pid}_${n++}.mjs`)
  writeFileSync(file, ctx.result
    .replace(/'@frontierjs\/mesa\/runtime\/server'/g, `'./src/runtime-server.js'`)
    .replace(/'@frontierjs\/mesa\/runtime'/g, `'./src/runtime.js'`))
  try { return (await import('file://' + file)).default } finally { unlinkSync(file) }
}

async function show(src) {
  const Comp = await build(src)
  const anchor = document.createComment('')
  document.body.appendChild(anchor)
  instance = mount(anchor, Comp, { props: {} })
  flushSync()
}
const cells = () => [...document.querySelectorAll('b')].map((b) => b.textContent)
const press = () => { document.querySelector('button').click(); flushSync() }

describe('{#each} destructuring default', () => {
  it('control: a literal default fills the missing field', async () => {
    await show(`<script>let xs = [{ a: 1 }, {}]; let d = 7</script>{#each xs as { a = 7 }}<b>{a}</b>{/each}<i>{d}</i>`)
    expect(cells()).toEqual(['1', '7'])
  })

  it('reads a component let, and follows a write to it', async () => {
    await show(`<script>let xs = [{ a: 1 }, {}]; let d = 7</script><button onclick={() => d = 9}>x</button>{#each xs as { a = d }}<b>{a}</b>{/each}`)
    expect(cells()).toEqual(['1', '7'])
    press()
    expect(cells()).toEqual(['1', '9'])
  })

  it('reads a derived const by value, not as its signal', async () => {
    await show(`<script>let xs = [{ a: 1 }, {}]; let d = 7; const e = d * 2</script>{#each xs as { a = e }}<b>{a}</b>{/each}`)
    expect(cells()).toEqual(['1', '14'])
  })

  it('reads a component let in the key function too', async () => {
    await show(`<script>let xs = [{ a: 1 }, {}]; let d = 7</script>{#each xs as { a = d } (a)}<b>{a}</b>{/each}`)
    expect(cells()).toEqual(['1', '7'])
  })

  it('reads a component let as a computed key', async () => {
    await show(`<script>let xs = [{ a: 1 }, { a: 2 }]; let k = 'a'</script>{#each xs as { [k]: v }}<b>{v}</b>{/each}`)
    expect(cells()).toEqual(['1', '2'])
  })

  it('reads a component let in a server build', async () => {
    const Comp = await build(`<script>let xs = [{ a: 1 }, {}]; let d = 7</script>{#each xs as { a = d } (a)}<b>{a}</b>{/each}`, { target: 'server' })
    const out = []
    createRoot((dispose) => { Comp(out, {}); dispose() })
    expect(out.join('')).toContain('<b>1</b><b>7</b>')
  })
})
