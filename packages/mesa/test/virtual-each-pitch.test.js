/**
 * virtual-each-pitch.test.js
 *
 * FJS-3740 -- {#virtual each} took ONE row's height as the pitch of every row.
 * A first row taller than the rest (a header-like row) made the spacers, and so
 * the scroll extent, a multiple of the wrong number.
 *
 * FJS-4210 -- a horizontal-only scroll requested a frame and re-rendered the
 * window. A frame asked for from a scroll event keeps the browser's frame clock
 * running, so a keystroke that scrolled a long line sideways painted a frame late.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { $$virtualEach, createSignal, flushSync } from '../src/runtime.js'
import { clock } from '../src/clock.js'

const realRect = Element.prototype.getBoundingClientRect

// A stand-in for layout: a row's height is its data-h, its top is the sum of
// the heights of the siblings before it (spacers carry theirs inline).
function fakeLayout() {
  const hOf = (el) => el.dataset?.h ? Number(el.dataset.h) : parseFloat(el.style?.height) || 0
  Element.prototype.getBoundingClientRect = function () {
    let top = 0
    for (let n = this.previousElementSibling; n; n = n.previousElementSibling) top += hOf(n)
    const height = hOf(this)
    return { top, bottom: top + height, left: 0, right: 0, width: 0, height }
  }
}

beforeEach(() => { document.body.innerHTML = ''; fakeLayout() })
afterEach(() => { Element.prototype.getBoundingClientRect = realRect })

function mountList(n, heightOf) {
  const scroller = document.createElement('div')
  scroller.style.overflowY = 'auto'
  Object.defineProperty(scroller, 'clientHeight', { value: 500 })
  document.body.appendChild(scroller)
  const rows = Array.from({ length: n }, (_, i) => ({ id: i }))
  const [get] = createSignal(rows)
  $$virtualEach(scroller, get, (r) => r.id, (getItem, getIndex) => {
    const el = document.createElement('div')
    el.dataset.h = String(heightOf(getIndex()))
    return el
  })
  flushSync()
  return scroller
}

describe('{#virtual each} pitch', () => {
  it('a taller first row does not set the pitch of the rest', () => {
    const scroller = mountList(500, (i) => (i === 0 ? 80 : 51))
    const [top, bot] = [scroller.firstElementChild, scroller.lastElementChild]
    const drawn = [...scroller.children].filter((c) => c.dataset.h).length
    const total = parseFloat(top.style.height) + parseFloat(bot.style.height)
    // spacers stand for the (500 - drawn) rows not drawn, each at the pitch
    expect(total / (500 - drawn)).toBeCloseTo(51, 0)
  })
})

describe('{#virtual each} scroll', () => {
  it('a horizontal-only scroll requests no frame; a vertical one requests one', () => {
    const frames = []
    const prev = clock.use({
      now: () => 0,
      after: () => () => {},
      every: () => () => {},
      frame: (fn, label) => { frames.push(label); return () => {} },
    })
    try {
      const scroller = mountList(500, () => 20)
      let top = 0
      Object.defineProperty(scroller, 'scrollTop', { get: () => top, set: (v) => { top = v } })
      frames.length = 0
      scroller.scrollLeft = 40
      scroller.dispatchEvent(new Event('scroll'))
      expect(frames).toEqual([])
      top = 2000
      scroller.dispatchEvent(new Event('scroll'))
      expect(frames).toEqual(['virtual list scroll'])
    } finally {
      clock.use(prev)
    }
  })
})

// FJS-4188 -- a source too big to copy (an editor's lines over a piece table)
// is handed over as an array-like; the window is the only part ever read.
describe('{#virtual each} lazy source', () => {
  function countingSource(target, n, reads) {
    return new Proxy(target, {
      get(t, k) {
        if (k === 'length') return n
        if (typeof k === 'string' && /^\d+$/.test(k)) { reads.n++; return { id: Number(k) } }
        return Reflect.get(t, k)
      },
    })
  }

  function mountSource(get) {
    const scroller = document.createElement('div')
    scroller.style.overflowY = 'auto'
    Object.defineProperty(scroller, 'clientHeight', { value: 500 })
    document.body.appendChild(scroller)
    $$virtualEach(scroller, get, null, () => {
      const el = document.createElement('div')
      el.dataset.h = '20'
      return el
    }, { height: 20 })
    flushSync()
    return scroller
  }

  for (const [name, target] of [['a Proxy over an array', () => []], ['an array-like with no iterator', () => ({})]]) {
    it(`reads only the window of ${name}, on first render and on change`, () => {
      const reads = { n: 0 }
      const [get, set] = createSignal(countingSource(target(), 1_000_000, reads))
      const scroller = mountSource(get)
      expect(reads.n).toBeGreaterThan(0)
      expect(reads.n).toBeLessThan(200)
      const bot = scroller.lastElementChild
      expect(parseFloat(bot.style.height)).toBeGreaterThan(19_000_000)
      reads.n = 0
      set(countingSource(target(), 1_000_001, reads))
      flushSync()
      expect(reads.n).toBeGreaterThan(0)
      expect(reads.n).toBeLessThan(200)
    })
  }
})

// FJS-4737 -- a list mounts in a detached fragment, where no ancestor scrolls
// and the window stands in. An array change before the connect frame found the
// real scroller but left the rows drawn for the window's scroll and height.
describe('{#virtual each} first render detached', () => {
  it('an array change before the connect frame draws the scroller\'s window, not the page\'s', () => {
    const frames = []
    const prev = clock.use({
      now: () => 0,
      after: () => () => {},
      every: () => () => {},
      frame: (fn) => { frames.push(fn); return () => {} },
    })
    const winScroll = Object.getOwnPropertyDescriptor(window, 'scrollY')
    Object.defineProperty(window, 'scrollY', { value: 3000, configurable: true })
    try {
      const scroller = document.createElement('div')
      // The longhand: happy-dom's computed style leaves overflowY empty for the
      // shorthand, which reads as an element that does not scroll.
      scroller.style.cssText = 'overflow-y: auto'
      Object.defineProperty(scroller, 'clientHeight', { value: 200 })
      const rows = Array.from({ length: 1000 }, (_, i) => ({ id: i }))
      const [get, set] = createSignal(rows)
      $$virtualEach(scroller, get, (r) => r.id, (getItem) => {
        const el = document.createElement('div')
        el.dataset.id = String(getItem().id)
        return el
      }, { height: 20, viewport: '200px' })
      flushSync()
      document.body.appendChild(scroller)
      set([...rows])
      flushSync()
      for (const fn of frames.splice(0)) fn()
      const drawn = [...scroller.querySelectorAll('[data-id]')].map((e) => Number(e.dataset.id))
      expect(drawn[0]).toBe(0)
      expect(drawn.length).toBe(15)
    } finally {
      clock.use(prev)
      if (winScroll) Object.defineProperty(window, 'scrollY', winScroll)
      else delete window.scrollY
    }
  })
})
