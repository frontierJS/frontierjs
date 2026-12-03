// web/src/lib/desktop-notices.js -- the operating system's notifications, for a
// window that is not in front: the reader's level (Slack's three), whether this
// window may show one, and the call that shows it.
//
// The level is kept in this browser, beside the theme, so the desktop shell and
// a browser tab each keep their own. A tab asks the browser's permission and
// shows the page's own Notification; the shell needs no permission and shows
// one through its `notice_show` command (desktop/shell/src/notice.rs), since
// WebKitGTK refuses the page's. components/DesktopNotices.mesa decides what
// rings; this file only says how.

import { watchProxy } from '@frontierjs/mesa/runtime'
import { goto } from '@frontierjs/sierra/router'

const KEY = 'workbench.desktopNotices'

export const LEVELS = [
  { value: 'all',      label: 'All new messages',                  description: 'Every post in a room you have not muted, as well as everything below.' },
  { value: 'mentions', label: 'Direct messages and mentions',       description: 'What rings the bell: a DM, your @name, @channel in a room you have not muted, a follow-up nobody answered, and Autopilot asking or reporting.' },
  { value: 'off',      label: 'Nothing',                           description: 'The bell still keeps a row for each one.' },
]
const DEFAULT = 'mentions'

const invoke = globalThis.__TAURI_INTERNALS__?.invoke
const supported = () => typeof Notification !== 'undefined'
const read = () => { try { return localStorage.getItem(KEY) } catch { return null } }
const permissionNow = () => invoke ? 'granted' : supported() ? Notification.permission : 'unsupported'

export const desktopNotices = watchProxy({
  level:      LEVELS.some(l => l.value === read()) ? read() : DEFAULT,
  permission: permissionNow(),
})

export function setLevel(level) {
  if (!LEVELS.some(l => l.value === level)) return
  desktopNotices.level = level
  try { localStorage.setItem(KEY, level) } catch {}
  if (level !== 'off') askPermission()
}

/** Asks only from a click: a browser ignores, and may block for good, a prompt nobody's gesture led to. */
export async function askPermission() {
  if (invoke || !supported() || Notification.permission !== 'default') return desktopNotices.permission = permissionNow()
  try { desktopNotices.permission = await Notification.requestPermission() } catch { desktopNotices.permission = permissionNow() }
  return desktopNotices.permission
}

/**
 * Show one, unless the reader is looking at this window (`force` is the test
 * button, pressed while they are). A `tag` already showing is replaced rather
 * than stacked, so a post that rings for two reasons rings once. A click
 * brings the window forward and opens `link`; in the shell, notice.rs does that.
 */
export function showNotice({ title, body = '', tag, link = null }, { force = false } = {}) {
  if (!force && document.hasFocus()) return false
  if (invoke) {
    invoke('notice_show', { title, body, tag, link }).catch((e) => console.warn('notice_show:', e))
    return true
  }
  if (!supported() || Notification.permission !== 'granted') return false
  try {
    const n = new Notification(title, { body, tag })
    n.onclick = () => {
      try { window.focus() } catch {}
      if (link) goto(link)
      n.close()
    }
    return true
  } catch { return false }
}
