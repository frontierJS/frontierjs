/**
 * `bind:` to a field of a writable derived (`$: f = {...s}`) must notify the
 * other readers of `f`, as it does for a plain `let` (VISION § 10.1, "Binding a
 * field of an object or a row").
 */
import { describe, it, expect } from 'vitest'
import { compileSource } from '../src/compiler.js'
import * as $rt from '../src/runtime.js'

async function typeNine(script) {
  const { result, analysis } = await compileSource(
    `<script>${script}</script><input bind:value={f.a}><b>{f.a}</b>`,
    { filename: 'T.mesa', css: false, debug: false })
  expect(analysis.errors).toEqual([])
  const js = result
    .replace(/^import \* as \$\$runtime from [^\n]*$/m, '')
    .replace('export default function', 'return function')
  const T = new Function('$$runtime', js)($rt)

  const host = document.createElement('div')
  document.body.appendChild(host)
  try {
    $rt.mount(host.appendChild(document.createElement('span')), T, { props: {} })
    $rt.flushSync()
    const input = host.querySelector('input')
    const b = host.querySelector('b')
    expect([input.value, b.textContent]).toEqual(['1', '1'])
    input.value = '9'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    $rt.flushSync()
    return b.textContent
  } finally {
    host.remove()
  }
}

describe('bind:value on a field notifies the other readers of the object', () => {
  it('control: a plain let', async () => {
    expect(await typeNine(`let f = { a: '1' }`)).toBe('9')
  })

  it('a writable derived ($: f = {...s})', async () => {
    expect(await typeNine(`let s = { a: '1' }\n$: f = { ...s }`)).toBe('9')
  })
})
