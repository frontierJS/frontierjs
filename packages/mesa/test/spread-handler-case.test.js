/**
 * A spread's keys come from data, and an `on*` key holding a string is refused
 * with a warning. HTML attribute names are case-insensitive, so `ONCLICK` and
 * `OnClick` are the same handler as `onclick` and take the same refusal.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { attrs } from '../src/runtime-server.js'
import { createRoot, spreadAttributes, flushSync } from '../src/runtime.js'

const capture = () => vi.spyOn(console, 'warn').mockImplementation(() => {})
afterEach(() => vi.restoreAllMocks())

// What the page a browser parses out of the server's text holds.
const parsed = (text) => {
  const host = document.createElement('div')
  host.innerHTML = `<div${text}></div>`
  return host.firstElementChild
}

describe('a spread refuses a string handler whatever its case', () => {
  for (const key of ['onclick', 'ONCLICK', 'OnClick']) {
    it(`server text: ${key}`, () => {
      const warn = capture()
      const out = attrs('div', [['...', { [key]: 'void 0', title: 'ok' }]])
      expect(parsed(out).getAttribute('onclick')).toBeNull()
      expect(out).toBe(' title="ok"')
      expect(warn.mock.calls.join(' ')).toContain(`${key} refused on <div>`)
    })

    it(`client DOM: ${key}`, () => {
      const warn = capture()
      const el = document.createElement('div')
      createRoot(() => spreadAttributes(el, () => ({ [key]: 'void 0', title: 'ok' })))
      flushSync()
      expect(el.getAttribute('onclick')).toBeNull()
      expect(el.getAttribute('title')).toBe('ok')
      expect(warn.mock.calls.join(' ')).toContain(`${key} refused on <div>`)
    })
  }

  it('control: an uppercase key that is no handler is still written', () => {
    const warn = capture()
    expect(attrs('div', [['...', { 'DATA-ON': 'x' }]])).toBe(' DATA-ON="x"')
    expect(warn).not.toHaveBeenCalled()
  })
})
