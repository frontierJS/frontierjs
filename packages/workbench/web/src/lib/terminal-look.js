// web/src/lib/terminal-look.js -- how every Terminal pane looks: its colors and
// its font size, picked at /settings/.
//
// The colors are a set of `--terminal-*` tokens in terminal.css, chosen by
// `data-terminal-colors` on <html>, which ui's Terminal reads as it opens. Both
// defaults are Lathe's, so a shell looks the same in either window.

import { persisted } from '@frontierjs/mesa/browser'

export const TERMINAL_COLORS = [
  { value: 'cobalt2', label: 'Cobalt2',     description: "Lathe's terminal: bright colors on navy, in Fira Code" },
  { value: 'theme',   label: 'Match theme', description: "The page theme's own background, text and font" },
]
export const TERMINAL_SIZE = { min: 8, max: 32, step: 1, fallback: 16 }

export const terminalColors = persisted('terminal-colors', 'cobalt2', {
  parse: (raw) => (TERMINAL_COLORS.some((c) => c.value === raw) ? raw : 'cobalt2'),
  format: String,
})

/** The size in px; the page's own font size does not scale it. */
export const terminalSize = persisted('terminal-size', TERMINAL_SIZE.fallback, {
  parse: (raw) => {
    const n = Number(raw)
    return n >= TERMINAL_SIZE.min && n <= TERMINAL_SIZE.max ? n : TERMINAL_SIZE.fallback
  },
  format: String,
})

/** Put the stored colors on <html>. Boot calls it once; `setTerminalColors` calls it after. */
export function applyTerminalColors() {
  document.documentElement.dataset.terminalColors = terminalColors.value
}

export function setTerminalColors(name) {
  terminalColors.value = name
  applyTerminalColors()
}

export function setTerminalSize(px) {
  terminalSize.value = px
}
