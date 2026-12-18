// api/src/domain/scratchpad/scratchpad.ts
// The scratchpad: one Markdown file, `scratchpad.md` in Workbench's own folder,
// that the page autosaves. A file rather than a row so an editor or Claude can
// open it, and so `db:reset` does not take the notes with it.
//
// The page saves on a timer, so a save that lands after the file changed
// elsewhere (another tab, an editor) would silently drop that change. A save
// names the `updatedAt` it was typed against and is refused when the file has
// moved on since; the page then reloads rather than overwriting.

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join }                                                          from 'node:path'
import { workbenchDir }                                                           from '../../core/env.ts'

export type Pad = { path: string, text: string, updatedAt: number | null }

// A cap that no notes file reaches, so a runaway paste is refused rather than written.
export const MAX_BYTES = 2 * 1024 * 1024

export const padPath = () => join(workbenchDir(), 'scratchpad.md')

// Whole milliseconds: a JSON round trip of a fractional mtime is not exact, and a save compares them.
const mtimeOf = (path: string) => existsSync(path) ? Math.floor(statSync(path).mtimeMs) : null

export function readPad (path = padPath()): Pad {
  const updatedAt = mtimeOf(path)
  return { path, text: updatedAt === null ? '' : readFileSync(path, 'utf8'), updatedAt }
}

export function savePad (input: { text: unknown, base: unknown }, path = padPath()): Pad | { refused: string } | { stale: Pad } {
  if (typeof input.text !== 'string') return { refused: 'save takes { text } as a string' }
  if (Buffer.byteLength(input.text) > MAX_BYTES) return { refused: `The scratchpad is over ${MAX_BYTES / 1024 / 1024} MB` }
  const current = readPad(path)
  if (input.base !== undefined && input.base !== current.updatedAt) return { stale: current }
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp`
  writeFileSync(tmp, input.text, { mode: 0o600 })
  renameSync(tmp, path)
  return readPad(path)
}
