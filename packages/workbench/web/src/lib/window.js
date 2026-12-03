// web/src/lib/window.js — the desktop window, moved, sized and hidden from the page.
// The shell draws no title bar, so the topbar is the bar (desktop/shell/src/frame.rs):
// it drags the window and a double-click on it maximizes. In a browser there is
// no shell, `inShell` is false and every call does nothing.

const invoke = globalThis.__TAURI_INTERNALS__?.invoke

export const inShell = Boolean(invoke)

const call = (cmd) => invoke?.(cmd).catch((e) => console.warn(`${cmd}:`, e))

export const minimize = () => call('window_minimize')
export const maximize = () => call('window_maximize')
// To the tray, not a quit: the tray's Quit is the way out.
export const hide = () => call('window_hide')

// A press on the bar's empty space drags; one on anything that takes a click
// is that control's, or the nav's menus would move the window instead of opening.
const CONTROL = 'a, button, input, select, textarea, label, [role="button"], [role="menuitem"], [contenteditable]'
const onBar = (e) => e.button === 0 && !e.target.closest?.(CONTROL)

export function dragFromBar(e) {
  if (!inShell || !onBar(e) || e.detail > 1) return
  e.preventDefault()
  call('window_drag')
}

export function maximizeFromBar(e) {
  if (inShell && onBar(e)) maximize()
}
