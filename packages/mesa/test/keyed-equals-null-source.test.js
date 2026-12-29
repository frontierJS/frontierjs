/**
 * `{#if sel}<b class:on={sel.id === r.id}>` inside an `{#each}`: the compiler
 * lifts `sel.id` into a createKeyedEquals declared beside the block, where the
 * `{#if sel}` no longer guards it.
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import { writeFileSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import { compileSource } from '../src/compiler.js'
import { flushSync, mount } from '../src/runtime.js'

let n = 0

async function render(src) {
  const ctx = await compileSource(src, { filename: `/Hunt09_${n}.mesa`, dev: false })
  const file = path.join(process.cwd(), `_tmp_audit-09_${process.pid}_${n++}.mjs`)
  writeFileSync(file, ctx.result.replace(/'@frontierjs\/mesa\/runtime'/g, "'./src/runtime.js'"))
  let Comp
  try { Comp = (await import('file://' + file)).default }
  finally { try { unlinkSync(file) } catch {} }
  const host = document.createElement('div')
  document.body.appendChild(host)
  const anchor = document.createComment('')
  host.appendChild(anchor)
  mount(anchor, Comp, { props: {} })
  flushSync()
  return {
    html: () => host.innerHTML.replace(/<!--.*?-->|<button.*?<\/button>/g, ''),
    click: (id) => { host.querySelector('#' + id).click(); flushSync() },
  }
}

const guarded = (sel, op) => `<script>
  let sel = ${sel}
  let rows = [{ id: 1 }, { id: 2 }]
</script>
<button id="none" onclick={() => sel = null}>none</button>
<button id="two" onclick={() => sel = { id: 2 }}>two</button>
{#each rows as r (r.id)}<p>{#if sel}<b class:on={sel.id ${op} r.id}>{r.id}</b>{/if}</p>{/each}`

const empty = (op) => `<script>
  let sel = null
  let rows = []
</script>
{#each rows as r (r.id)}<b class:on={sel.id ${op} r.id}>{r.id}</b>{/each}<i>after</i>`

afterEach(() => { document.body.innerHTML = ''; vi.restoreAllMocks() })

describe('a row comparison reading a member of a null `let`', () => {
  it('control: the same rows render when `sel` is set', async () => {
    const page = await render(guarded('{ id: 1 }', '==='))
    expect(page.html()).toBe('<p><b class="on">1</b></p><p><b>2</b></p>')
  })

  it('control: with == both sources render', async () => {
    expect((await render(guarded('null', '=='))).html()).toBe('<p></p><p></p>')
    expect((await render(empty('=='))).html()).toBe('<i>after</i>')
  })

  it('an {#if sel} around the comparison guards it', async () => {
    const page = await render(guarded('null', '==='))
    expect(page.html()).toBe('<p></p><p></p>')
    page.click('two')
    expect(page.html()).toBe('<p><b>1</b></p><p><b class="on">2</b></p>')
  })

  it('an empty list evaluates no row expression', async () => {
    expect((await render(empty('==='))).html()).toBe('<i>after</i>')
  })

  it('clearing `sel` behind the {#if} reports no error', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const page = await render(guarded('{ id: 1 }', '==='))
    page.click('none')
    expect(page.html()).toBe('<p></p><p></p>')
    expect(logged).not.toHaveBeenCalled()
  })
})
