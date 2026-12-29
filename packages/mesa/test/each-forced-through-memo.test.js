/**
 * RULE 43: `rows = rows` says "I mutated this in place, notify anyway". An
 * {#each} over `rows`, or over an inline `rows.filter(...)`, re-reads its rows.
 * One over a derived const or a helper call built from `rows` must do the same.
 */
import { describe, it, expect, afterAll } from 'vitest'
import { writeFileSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import { compileSource } from '../src/compiler.js'
import { flushSync, mount } from '../src/runtime.js'

let n = 0
const made = []
afterAll(() => { for (const f of made) try { unlinkSync(f) } catch {} })

async function show(list) {
  const src = `<script>
  let rows = [{ id: 1, t: 'a', done: false }, { id: 2, t: 'b', done: false }]
  const open = rows.filter(r => !r.done)
  function openRows(list) { return list.filter(r => !r.done) }
  function edit() { rows[0].t = 'X'; rows = rows }
</script>
<button onclick={edit}>edit</button>
<p>{open.map(r => r.t).join('')}</p>
{#each ${list} as r (r.id)}<b>{r.t}</b>{/each}`
  const ctx = await compileSource(src, { filename: `/Hunt29${n}.mesa`, dev: false })
  const file = path.join(process.cwd(), `_tmp_audit-29_${n++}.mjs`)
  writeFileSync(file, ctx.result.replace(/'@frontierjs\/mesa\/runtime'/g, `'./src/runtime.js'`))
  made.push(file)
  const mod = await import('file://' + file)
  document.body.innerHTML = ''
  const anchor = document.createComment('')
  document.body.appendChild(anchor)
  mount(anchor, mod.default, { props: {} })
  flushSync()
}

const shown = () => [...document.querySelectorAll('b')].map((b) => b.textContent)

describe('a row mutated in place, then `rows = rows`', () => {
  it.each([
    ['the list itself', 'rows'],
    ['an inline filter', 'rows.filter(r => !r.done)'],
    ['a derived const', 'open'],
    ['a helper call', 'openRows(rows)'],
  ])('{#each} over %s shows the new field', async (_, list) => {
    await show(list)
    expect(shown()).toEqual(['a', 'b'])
    document.querySelector('button').click()
    flushSync()
    // the derivation itself did re-run
    expect(document.querySelector('p').textContent).toBe('Xb')
    expect(shown()).toEqual(['X', 'b'])
  })
})
