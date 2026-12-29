// `<Mod-…>` is Cmd on Apple platforms (browser.d.ts, FJS-D1383). Chromium on a
// Mac reports `navigator.userAgentData.platform === 'macOS'`, in that spelling.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { keymap } from '@frontierjs/toolbelt/keys'
import { keys } from '../src/keys.js'
import { hotkey } from '../src/browser/hotkey.js'

const CHROME_MAC = { platform: 'MacIntel', userAgentData: { platform: 'macOS' } }
const SAFARI_MAC = { platform: 'MacIntel' }
const CHROME_WIN = { platform: 'Win32', userAgentData: { platform: 'Windows' } }

const CMD_K = { key: 'k', code: 'KeyK', metaKey: true }
const CTRL_K = { key: 'k', code: 'KeyK', ctrlKey: true }

afterEach(() => { vi.unstubAllGlobals(); document.body.innerHTML = '' })

function press(target, init) {
  const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  target.dispatchEvent(e)
  return e.defaultPrevented
}

/** What `<Mod-k>` through keys() answers to Cmd+K, then to Ctrl+K. */
function answers(navigator) {
  vi.stubGlobal('navigator', navigator)
  const el = document.body.appendChild(document.createElement('div'))
  const table = keymap({ '<Mod-k>': 'palette' })
  const fired = []
  const detach = keys(() => ({ active: [table], on: (action) => fired.push(action) }))(el)
  const read = (init) => {
    fired.length = 0
    const prevented = press(el, init)
    return { fired: [...fired], prevented }
  }
  const out = { cmd: read(CMD_K), ctrl: read(CTRL_K) }
  detach()
  return out
}

const TOOK = { fired: ['palette'], prevented: true }
const LEFT = { fired: [], prevented: false }

describe('<Mod-k> is Cmd on a Mac and Ctrl elsewhere', () => {
  it('control: Safari/Firefox on a Mac (no userAgentData)', () => {
    expect(answers(SAFARI_MAC)).toEqual({ cmd: TOOK, ctrl: LEFT })
  })

  it('control: Chrome on Windows', () => {
    expect(answers(CHROME_WIN)).toEqual({ cmd: LEFT, ctrl: TOOK })
  })

  it('Chrome/Edge on a Mac (userAgentData.platform is "macOS")', () => {
    expect(answers(CHROME_MAC)).toEqual({ cmd: TOOK, ctrl: LEFT })
  })

  it('hotkey() on Chrome on a Mac answers Cmd+K', () => {
    vi.stubGlobal('navigator', CHROME_MAC)
    const fn = vi.fn()
    const off = hotkey('<Mod-k>', fn)
    press(document, CMD_K)
    off()
    expect(fn).toHaveBeenCalledTimes(1)
  })
})
