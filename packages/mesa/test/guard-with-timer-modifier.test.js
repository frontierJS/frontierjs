/**
 * A guard modifier in front of a timer: `onsubmit|preventDefault|debounce(200)`.
 * One debouncer (or throttler) belongs to one listener. A new one per event
 * has nothing to cancel, so every event of a burst runs the handler.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { compile } from '../src/compiler.js'
import * as runtime from '../src/runtime.js'

const { clock, virtualClock } = runtime
let app, container
afterEach(() => { app?.destroy(); container?.remove(); app = null; clock.use(null) })

async function mount(src) {
  const ctx = await compile(src, { debug: false, css: false, loc: false, warning: () => {} })
  expect(ctx.analysis.errors).toEqual([])
  const code = ctx.result
    .replace(/^import\s+.+?from\s+'[^']+';$/gm, '')
    .replace(/^export default\s+/m, 'const __component = ') + '\nreturn __component'
  container = document.createElement('div')
  document.body.appendChild(container)
  const anchor = container.appendChild(document.createComment(''))
  app = runtime.mount(anchor, new Function('$$runtime', code)(runtime))
  runtime.flushSync()
}

/** Three events in a row, then a quiet second. Returns how often `f` ran. */
async function burst(mods, type = 'submit') {
  const v = virtualClock(10_000)
  clock.use(v)
  await mount(`<script>let n = 0\nfunction f() { n++ }</script><form on${type}${mods}={f}></form><p>{n}</p>`)
  for (let i = 0; i < 3; i++) {
    container.querySelector('form').dispatchEvent(new Event(type, { bubbles: true, cancelable: true }))
  }
  await v.advance(1000)
  runtime.flushSync()
  return Number(container.querySelector('p').textContent)
}

describe('a guard modifier with a timer modifier', () => {
  it('control: the timer alone runs the handler once for a burst', async () => {
    expect(await burst('|debounce(200)')).toBe(1)
  })
  it('control: the guard alone runs the handler for every event', async () => {
    expect(await burst('|preventDefault')).toBe(3)
  })
  it.each([
    '|preventDefault|debounce(200)',
    '|stopPropagation|debounce(200)',
    '|self|debounce(200)',
    '|preventDefault|throttle(200)',
  ])('%s runs the handler once for a burst', async (mods) => {
    expect(await burst(mods)).toBe(1)
  })
})
