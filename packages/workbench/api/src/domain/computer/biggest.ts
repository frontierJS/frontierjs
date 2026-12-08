// api/src/domain/computer/biggest.ts
// The twenty largest things directly in the home folder, dot-folders included:
// the answer to "where did it go" for whatever no other Disk group names.
// Read only. There is no remove verb for it, and nothing here deletes.
//
// Sized by `du` on one filesystem (`-x`), so a drive mounted under home is not
// counted and a symlink is a link's own size, never what it points at.

import { lstatSync, readdirSync } from 'node:fs'
import { homedir }                from 'node:os'
import { join }                   from 'node:path'
import { sizesOf }                from './reclaim.ts'

export type Biggest = { path: string, name: string, kind: 'folder' | 'file', bytes: number }
export type Folders = { home: string, top: Biggest[], bytes: number, walkMs: number }
export type Deps    = { home?: string, limit?: number }

export async function biggest(deps: Deps = {}): Promise<Folders> {
  const t0    = performance.now()
  const home  = deps.home ?? homedir()
  const limit = deps.limit ?? 20

  let names: string[] = []
  try { names = readdirSync(home) } catch {}
  const kinds = new Map<string, 'folder' | 'file'>()
  for (const n of names) {
    try { kinds.set(n, lstatSync(join(home, n)).isDirectory() ? 'folder' : 'file') } catch {}
  }

  const sizes = await sizesOf([...kinds.keys()].map(n => join(home, n)))
  const rows  = [...kinds].map(([name, kind]) => ({ path: join(home, name), name, kind, bytes: sizes.get(join(home, name)) ?? 0 }))
    .sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name))
  return { home, top: rows.slice(0, limit), bytes: rows.reduce((t, r) => t + r.bytes, 0), walkMs: Math.round(performance.now() - t0) }
}
