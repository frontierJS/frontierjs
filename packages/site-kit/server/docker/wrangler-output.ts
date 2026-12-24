// server/docker/wrangler-output.ts — what an upload's output says: the
// preview's link and how many files Cloudflare asked for. Wrangler's upload
// session sends a hash manifest and uploads only what the account lacks, so
// the count is the files that changed since any earlier upload.

import { stripVTControlCharacters } from 'node:util'

export const stripAnsi = (text: string): string => stripVTControlCharacters(text)

/**
 * The link a preview is reached at: wrangler's alias URL, else the version's
 * own URL, else (a deploy) the first workers.dev address it printed. Null when
 * it printed none, as a deploy to a custom domain alone does.
 */
export function previewUrlOf(output: string): string | null {
  const said = stripAnsi(output)
  const alias = /Version Preview Alias URL:\s*(https:\/\/\S+)/.exec(said)
  if (alias) return alias[1]
  const version = /Version Preview URL:\s*(https:\/\/\S+)/.exec(said)
  if (version) return version[1]
  return /https:\/\/[^\s'"]+\.workers\.dev\b/.exec(said)?.[0] ?? null
}

/**
 * The count of asset files the upload sent: `✨ Success! Uploaded 3 files (5
 * already uploaded)`, or 0 for `No updated asset files to upload`. Null when
 * wrangler said neither, which is not the same as none.
 */
export function filesUploadedOf(output: string): number | null {
  const said = stripAnsi(output)
  if (/No updated asset files to upload/.test(said)) return 0
  const sent = /Success! Uploaded (\d+) files?\b/.exec(said)
  return sent ? Number(sent[1]) : null
}

/** Wrangler's `[ERROR]` lines, each with the line after that says why. */
export function uploadErrors(output: string): string {
  const lines = stripAnsi(output).split('\n').map((l) => l.trim())
  const out: string[] = []
  lines.forEach((l, i) => {
    const m = /\[ERROR\]\s*(.*)/.exec(l)
    if (m) out.push([m[1], lines.slice(i + 1).find(Boolean)].filter(Boolean).join(' '))
  })
  return out.join(' · ') || lines.filter(Boolean).slice(-3).join(' ')
}
