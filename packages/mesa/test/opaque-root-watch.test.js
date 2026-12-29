// VISION RULE 49: a value with internal slots (Date, Map, Set…) passes through
// the watch proxy untouched. That held for a value NESTED in watched state and
// not for the watched value itself: `let s = new Map(); $: s` wrapped the Map in
// a Proxy, and the first method call threw "incompatible receiver" at mount.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { compileSource } from '../src/compiler.js'
import * as runtime from '../src/runtime.js'

async function mount(src) {
  const ctx = await compileSource(src, { filename: `/C${Math.random()}.mesa`, dev: false, css: false })
  const code = ctx.result
    .replace(/^import\s+.+?from\s+'[^']+';$/gm, '')
    .replace(/^export default\s+/m, 'const __c = ') + '\nreturn __c'
  const Comp = new Function('$$runtime', code)(runtime)
  const anchor = document.createElement('span')
  document.body.appendChild(anchor)
  runtime.mount(anchor, Comp, {})
  runtime.flushSync()
}

const text = () => document.querySelector('p').textContent

let warn
beforeEach(() => {
  document.body.innerHTML = ''
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => { warn.mockRestore() })

describe('an internal-slot value under a whole-value watch', () => {
  it('control: the same Map one level down renders', async () => {
    await mount(`<script>let s = { m: new Map([['a', 2]]) }; $: s</script><p>{s.m.get('a')}</p>`)
    expect(text()).toBe('2')
  })

  it('a watched local Map renders, and a replacement re-renders', async () => {
    await mount(`<script>
  let s = new Map([['a', 2]])
  $: s
  function next() { s = new Map(s).set('a', 3) }
</script>
<p>{s.get('a')}</p><button onclick={next}>next</button>`)
    expect(text()).toBe('2')
    document.querySelector('button').click()
    runtime.flushSync()
    expect(text()).toBe('3')
  })

  it('a watched local Date renders', async () => {
    await mount(`<script>let d = new Date(0); $: d</script><p>{d.getTime()}</p>`)
    expect(text()).toBe('0')
  })

  it('watchProxy hands a root Map back untouched and says it is inert', () => {
    const raw = new Map([['a', 2]])
    const p = runtime.watchProxy(raw)
    expect(p.get('a')).toBe(2)
    expect(p).toBe(raw)
    expect(warn.mock.calls.some(([m]) => String(m).includes('holds a Map'))).toBe(true)
  })
})
