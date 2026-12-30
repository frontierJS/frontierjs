// @vitest-environment happy-dom
import { describe, it, expect, afterEach, vi } from 'vitest'
import { clock, virtualClock } from '../src/clock.js'
import { now } from '../src/browser/clock.js'
import { hotkey } from '../src/browser/hotkey.js'
import { tab } from '../src/browser/tab.js'
import { createRoot, createEffect, watchPath } from '../src/runtime.js'

afterEach(() => { clock.use(null); vi.useRealTimers() })

const DAY = 86400000

describe('a delay longer than a timer holds', () => {
  it('after() waits it out, and Infinity never fires', () => {
    vi.useFakeTimers()
    const seen = []
    clock.after(30 * DAY, () => seen.push('long'))
    clock.after(Infinity, () => seen.push('never'))
    clock.after(10, () => seen.push('short'))
    vi.advanceTimersByTime(30 * DAY - 1)
    expect(seen).toEqual(['short'])
    vi.advanceTimersByTime(1)
    expect(seen).toEqual(['short', 'long'])
  })

  it('every() keeps its period and can be cancelled', () => {
    vi.useFakeTimers()
    let n = 0
    const cancel = clock.every(30 * DAY, () => n++)
    vi.advanceTimersByTime(60 * DAY)
    expect(n).toBe(2)
    cancel()
    vi.advanceTimersByTime(60 * DAY)
    expect(n).toBe(2)
  })
})

describe('virtualClock()', () => {
  it('advance() ends when a zero delay is re-armed after an await', async () => {
    const v = virtualClock(0)
    let n = 0
    const loop = async () => { await null; if (++n < 500) v.after(0, loop) }
    v.after(0, loop)
    await v.advance(5)
    expect(n).toBeLessThan(10)
  })

  it('a delay 0 armed with no run under way lands at now', async () => {
    const v = virtualClock(0)
    await v.advance(5)
    let at
    v.after(0, () => { at = v.now() })
    await v.advance(0)
    expect(at).toBe(5)
  })
})

describe('now({ every })', () => {
  it('returns to the boundary after the wall clock jumps', async () => {
    const v = virtualClock(0)
    let skew = 0
    clock.use({ now: () => v.now() + skew, after: v.after, every: v.every, frame: v.frame })
    const at = []
    const time = now({ every: 60000 })
    const dispose = createRoot((d) => { createEffect(() => at.push(time.value)); return d })
    await v.advance(120000)
    skew = 25000
    await v.advance(180000)
    dispose()
    await Promise.resolve()
    expect(at.at(-1) % 60000).toBe(0)
    expect(at.at(-2) % 60000).toBe(0)
  })
})

describe('hotkey() with a scope under no root', () => {
  it('answers inside the scope and nowhere else on the page', () => {
    const scope = document.createElement('div')
    const fn = vi.fn()
    const off = hotkey('x', fn, { scope })
    const press = (el) => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'x', bubbles: true }))
    press(document.body)
    expect(fn).not.toHaveBeenCalled()
    document.body.append(scope)
    press(scope)
    expect(fn).toHaveBeenCalledTimes(1)
    off()
    scope.remove()
  })
})

describe('watchPath(tab, fact)', () => {
  it('fires with no read of the fact before it', async () => {
    const up = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
    let runs = 0
    const dispose = createRoot((d) => {
      const [moved] = watchPath(tab, 'online')
      createEffect(() => { moved(); runs++ })
      return d
    })
    await Promise.resolve()
    const before = runs
    up.mockReturnValue(false)
    window.dispatchEvent(new Event('offline'))
    await Promise.resolve()
    expect(runs).toBe(before + 1)
    dispose()
    up.mockRestore()
  })
})
