/**
 * docs/VISION.md, "$.after and $.every - declared timers": "A `key` or `when`
 * that is a function is called to get its value."
 */
import { describe, it, expect, afterEach } from 'vitest'
import { compile } from '../src/compiler.js'
import * as runtime from '../src/runtime.js'

const { clock, virtualClock } = runtime
let app = null
afterEach(() => { app?.destroy(); app = null; clock.use(null); document.body.innerHTML = '' })

async function mount(src) {
  const ctx = await compile(src, { debug: false, css: false, loc: false, warning: () => {} })
  expect(ctx.analysis.errors).toEqual([])
  const code = ctx.result
    .replace(/^import\s+.+?from\s+'[^']+';$/gm, '')
    .replace(/^export default\s+/m, 'const __component = ')
  const Component = new Function('$$runtime', code + '\nreturn __component')(runtime)
  const host = document.createElement('div')
  document.body.appendChild(host)
  const anchor = document.createComment('')
  host.appendChild(anchor)
  app = runtime.mount(anchor, Component)
  runtime.flushSync()
  return {
    click: () => { host.querySelector('button').click(); runtime.flushSync() },
    n: () => host.querySelector('p').textContent,
  }
}
const step = async (v, ms) => { await v.advance(ms); runtime.flushSync() }

const gated = (opts) => `<script>
  let on = false
  let n = 0
  const isOn = () => on
  const gate = { when: isOn }
  $.every(10, () => n++, ${opts})
</script>
<button onclick={() => on = !on}>toggle</button>
<p>{n}</p>`

const keyed = (key) => `<script>
  let u = 0
  let n = 0
  const getKey = () => u
  $.after(20, () => n++, { key: ${key} })
</script>
<button onclick={() => u++}>key</button>
<p>{n}</p>`

async function checkGate(opts) {
  const v = virtualClock(0)
  clock.use(v)
  const m = await mount(gated(opts))
  await step(v, 50)
  expect(m.n(), 'ticks while isOn() is false').toBe('0')
  m.click()
  await step(v, 50)
  expect(m.n(), 'ticks once isOn() is true').toBe('5')
  m.click()
  await step(v, 50)
  expect(m.n(), 'ticks after isOn() went false again').toBe('5')
}

async function checkKey(key) {
  const v = virtualClock(0)
  clock.use(v)
  const m = await mount(keyed(key))
  await step(v, 20)
  expect(m.n(), 'first arm').toBe('1')
  m.click()
  await step(v, 20)
  expect(m.n(), 're-armed by the key change').toBe('2')
}

describe('a declared timer calls a key or when that is a function', () => {
  it('control: { when: isOn() } gates the timer', () => checkGate('{ when: isOn() }'))
  it('control: the same function in an options variable gates it', () => checkGate('gate'))
  it('control: { key: getKey() } re-arms the timer', () => checkKey('getKey()'))

  it('{ when: isOn } gates the timer', () => checkGate('{ when: isOn }'))
  it('{ key: getKey } re-arms the timer', () => checkKey('getKey'))
})
