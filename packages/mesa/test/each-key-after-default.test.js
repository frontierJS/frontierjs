/**
 * An {#each} key is the last parenthesized group after the item binding
 * (VISION 9.2). A call or parenthesis in a pattern default is part of the
 * binding, so it must not cost the block its key.
 */
import { describe, it, expect, afterAll } from 'vitest'
import { writeFileSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import { compileSource, parseEachHeader } from '../src/compiler.js'
import { flushSync, mount } from '../src/runtime.js'

let n = 0
const made = []
afterAll(() => { for (const f of made) try { unlinkSync(f) } catch {} })

/** Mount a two-row list, reverse it, and return the nodes before and after. */
async function reversed(binding) {
  const src = `<script>
  let xs = [{ id: 1, a: 'one' }, { id: 2 }]
  const f = (v) => v
  globalThis.__reverse = () => { xs = [...xs].reverse() }
</script>
{#each xs as ${binding}}<p>{a}</p>{/each}`
  const ctx = await compileSource(src, { filename: `/EachKey${n}.mesa`, dev: false })
  const file = path.join(process.cwd(), `_tmp_each_key_default_${n++}.mjs`)
  writeFileSync(file, ctx.result.replace(/'@frontierjs\/mesa\/runtime'/g, `'./src/runtime.js'`))
  made.push(file)
  const mod = await import('file://' + file)
  document.body.innerHTML = ''
  const anchor = document.createComment('')
  document.body.appendChild(anchor)
  mount(anchor, mod.default, { props: {} })
  flushSync()
  const before = [...document.querySelectorAll('p')]
  expect(before.map((p) => p.textContent)).toEqual(['one', 'none'])
  globalThis.__reverse()
  flushSync()
  const after = [...document.querySelectorAll('p')]
  expect(after.map((p) => p.textContent)).toEqual(['none', 'one'])
  return { before, after }
}

describe('{#each} key after a destructuring default', () => {
  it.each([
    ['a plain default (control)', `{ id, a = 'none' } (id)`],
    ['a default that calls a function', `{ id, a = f('none') } (id)`],
    ['a default that calls, with an index', `{ id, a = f('none') }, i (id)`],
  ])('a row keeps its node across a reorder: %s', async (_, binding) => {
    const { before, after } = await reversed(binding)
    expect(after[0] === before[1]).toBe(true)
    expect(after[1] === before[0]).toBe(true)
  })

  it('parseEachHeader reads the key, the index and the whole pattern', () => {
    expect(parseEachHeader('#each xs as { a = f(1) }, i (g(a))')).toMatchObject({
      destructurePattern: '{ a = f(1) }', indexName: 'i', keyName: 'g(a)',
    })
    expect(parseEachHeader('#each xs as [a = f(1)] (a)')).toMatchObject({
      destructurePattern: '[a = f(1)]', indexName: null, keyName: 'a',
    })
    expect(parseEachHeader('#each xs as { a = f(1) }').keyName).toBe(null)
  })
})
