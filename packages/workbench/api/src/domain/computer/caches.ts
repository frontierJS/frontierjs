// api/src/domain/computer/caches.ts
// Tool caches under the home folder that their tool fills again: browser
// downloads, package-manager caches. The list is fixed here. The client names
// an entry by `id` from this list and a path never comes from the page, so a
// forged id can only miss.
//
// fli's own cache (`~/.cache/fli`) is not here: Disk's fli files already count
// and clear it. A cache a program is using is refused while that program runs,
// by process name; bun's is not, because Workbench itself runs under bun.

import { lstatSync }   from 'node:fs'
import { rm }          from 'node:fs/promises'
import { homedir }     from 'node:os'
import { join }        from 'node:path'
import { listProcs, sizeOf, sizesOf, under, type Proc } from './reclaim.ts'

export type Cache = { id: string, path: string, what: string, bytes: number, mtime: string | null, held: number | null }
export type Caches = { home: string, caches: Cache[], bytes: number, walkMs: number }
export type Deps = { home?: string, listProcs?: () => Proc[] | null }

type Known = { id: string, path: string, what: string, busy: string[] }

const KNOWN: Known[] = [
  { id: 'playwright',     path: '.cache/ms-playwright',  what: 'Playwright browsers; playwright install fetches them again', busy: [] },
  { id: 'puppeteer',      path: '.cache/puppeteer',      what: 'Puppeteer browsers, fetched again on the next install',        busy: [] },
  { id: 'cypress',        path: '.cache/Cypress',        what: 'Cypress binaries; cypress install fetches them again',       busy: ['Cypress'] },
  { id: 'electron',       path: '.cache/electron',       what: 'Electron downloads, fetched again by the next install',        busy: [] },
  { id: 'chrome',         path: '.cache/google-chrome',  what: 'Chrome\'s page and code caches; profiles and passwords live in ~/.config', busy: ['chrome'] },
  { id: 'bun',            path: '.bun/install/cache',    what: 'Bun\'s package cache, filled again by the next bun install', busy: [] },
  { id: 'npm',            path: '.npm/_cacache',         what: 'npm\'s package cache, filled again by the next install',       busy: ['npm'] },
  { id: 'pip',            path: '.cache/pip',            what: 'pip\'s download cache',                                        busy: ['pip', 'pip3'] },
  { id: 'node-gyp',       path: '.cache/node-gyp',       what: 'Node headers node-gyp fetches for a native build',             busy: ['node-gyp'] },
  { id: 'cargo-registry', path: '.cargo/registry',       what: 'Cargo\'s downloaded crates and index, fetched again by the next build (needs network)', busy: ['cargo', 'rustc'] },
]

const busyProc = (k: Known, list: Proc[]) => list.find(p => k.busy.includes(p.comm))

/** Each listed cache that exists, largest first. */
export async function caches(deps: Deps = {}): Promise<Caches> {
  const t0   = performance.now()
  const home = deps.home ?? homedir()
  const list = (deps.listProcs ?? listProcs)() ?? []

  const present = KNOWN.flatMap(k => {
    const path = join(home, k.path)
    try { return lstatSync(path).isDirectory() ? [{ k, path }] : [] } catch { return [] }
  })
  const sizes = await sizesOf(present.map(p => p.path))
  const rows: Cache[] = present.map(({ k, path }) => {
    let mtime: string | null = null
    try { mtime = lstatSync(path).mtime.toISOString() } catch {}
    return { id: k.id, path: `~/${k.path}`, what: k.what, bytes: sizes.get(path) ?? 0, mtime, held: busyProc(k, list)?.pid ?? null }
  }).sort((a, b) => b.bytes - a.bytes)

  return { home, caches: rows, bytes: rows.reduce((t, r) => t + r.bytes, 0), walkMs: Math.round(performance.now() - t0) }
}

/** Remove one listed cache by its `id`; answers `{ freed }` or `{ refused }`. */
export async function clearCache(id: unknown, deps: Deps = {}): Promise<{ freed: number } | { refused: string }> {
  const known = typeof id === 'string' ? KNOWN.find(k => k.id === id) : undefined
  if (!known) return { refused: `'${String(id)}' is not a cache this audit lists` }

  const home = deps.home ?? homedir()
  const got  = under(home, known.path, 'cache')
  if ('refused' in got) return got

  const list = (deps.listProcs ?? listProcs)()
  if (list === null) return { refused: 'cannot tell what is running on this machine' }
  const busy = busyProc(known, list)
  if (busy) return { refused: `${busy.comm} is running (pid ${busy.pid}); close it first` }

  const freed = await sizeOf(got.path)
  await rm(got.path, { recursive: true, force: true })
  return { freed }
}
