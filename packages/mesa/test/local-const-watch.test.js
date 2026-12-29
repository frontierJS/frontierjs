/**
 * `$: u.a` (or `$: u`) on a local `const u = { … }`. AGENTS.md: `$: user.name`
 * watches "an imported or local object path (and everything beneath it)". The
 * emitter made the proxy and the watch signal for a `const` root, but the
 * trigger rule only knew an import's watched paths, so `{u.a}` was classed
 * static and written once.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { compileSource } from '../src/compiler.js'
import * as $rt from '../src/runtime.js'

const mounted = []

const mount = async (script, markup) => {
  const src = `<script>\n${script}\n</script>\n<button onclick={() => { u.a++ }}>x</button>${markup}`
  const ctx = await compileSource(src, { filename: 'T.mesa', css: false, debug: false })
  expect(ctx.analysis.errors).toEqual([])
  const code = ctx.result.replace(/^import\s+.+?from\s+'[^']+';$/gm, '')
    .replace(/^export default\s+/m, 'const __c = ')
  const host = document.createElement('div')
  document.body.appendChild(host)
  const anchor = document.createElement('span')
  host.appendChild(anchor)
  const inst = $rt.mount(anchor, new Function('$$runtime', code + '\nreturn __c')($rt), { props: {} })
  mounted.push(() => { inst.destroy(); host.remove() })
  $rt.flushSync()
  const p = () => host.querySelector('p')
  const click = () => { host.querySelector('button').click(); $rt.flushSync() }
  return { p, click }
}

afterEach(() => { mounted.splice(0).forEach((f) => f()) })

describe('a `$:` path watch on a local object', () => {
  // Controls: a `let` root, and an `{#if}` over the same `const`, both follow.
  it('control: a `let` root updates the text', async () => {
    const { p, click } = await mount('let u = { a: 1 }\n$: u.a', '<p>{u.a}</p>')
    expect(p().textContent).toBe('1')
    click()
    expect(p().textContent).toBe('2')
  })

  it('control: a `const` root updates an {#if}', async () => {
    const { p, click } = await mount('const u = { a: 1 }\n$: u.a', '<p>{#if u.a > 1}yes{/if}</p>')
    expect(p().textContent).toBe('')
    click()
    expect(p().textContent).toBe('yes')
  })

  for (const watch of ['$: u.a', '$: u']) {
    it(`a \`const\` root under \`${watch}\` updates the text`, async () => {
      const { p, click } = await mount(`const u = { a: 1 }\n${watch}`, '<p>{u.a}</p>')
      expect(p().textContent).toBe('1')
      click()
      expect(p().textContent).toBe('2')
    })
  }
})
