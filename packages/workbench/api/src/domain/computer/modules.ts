// api/src/domain/computer/modules.ts
// node_modules folders under the code root: every one that sits beside a
// package.json, with its size and when it was last touched. Disk's node_modules
// group lists them and its Clear verb removes one; `bun install` puts it back.
//
// The walk never enters a node_modules (a dependency's own node_modules is not
// a project's), a `.git`, a Rust `target` or a dot-folder, and never follows a
// symlink. The client names a folder by `id`, its path under the root, and
// Clear re-derives every fact from disk: a forged id can only miss.

import { lstatSync }          from 'node:fs'
import { readdir, rm }        from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { codeDir }            from '../../core/env.ts'
import { isInside, listProcs, sizeOf, sizesOf, under, type Proc } from './reclaim.ts'

export type Module = { id: string, project: string, bytes: number, mtime: string | null, held: number | null }
export type Modules = { root: string, exists: boolean, modules: Module[], bytes: number, walkMs: number }
export type Deps = { root?: string, listProcs?: () => Proc[] | null }

const NAME = 'node_modules'
// A walk that entered these would take minutes and find no project's dependencies.
const SKIP = new Set([NAME, '.git', 'target'])
// Removing dependencies from under a running server breaks it; an editor or a shell sitting in the folder does not.
const RUNTIMES = new Set(['node', 'bun', 'deno', 'vite', 'esbuild'])

/** The pid of a JavaScript runtime working in `project` or below it; null when none. */
function heldBy(project: string, list: Proc[]): number | null {
  for (const p of list) if (RUNTIMES.has(p.comm) && isInside(project, p.cwd)) return p.pid
  return null
}

/** Every node_modules beside a package.json under `dir`, as paths. */
async function find(dir: string, found: string[]) {
  let entries
  try { entries = await readdir(dir, { withFileTypes: true }) } catch { return }
  const hasPackage = entries.some(e => e.name === 'package.json')
  for (const e of entries) {
    if (!e.isDirectory() || e.isSymbolicLink()) continue
    if (e.name === NAME && hasPackage) { found.push(join(dir, e.name)); continue }
    if (SKIP.has(e.name) || e.name.startsWith('.')) continue
    await find(join(dir, e.name), found)
  }
}

/** Every node_modules under the code root, largest first. */
export async function nodeModules(deps: Deps = {}): Promise<Modules> {
  const t0   = performance.now()
  const root = deps.root ?? codeDir()
  const list = (deps.listProcs ?? listProcs)() ?? []

  const found: string[] = []
  let exists = false
  try { exists = lstatSync(root).isDirectory() } catch {}
  if (exists) await find(root, found)

  const sizes = await sizesOf(found)
  const rows: Module[] = found.map(path => {
    const project = dirname(path)
    let mtime: string | null = null
    try { mtime = lstatSync(path).mtime.toISOString() } catch {}
    return { id: relative(root, path), project: relative(root, project) || '.', bytes: sizes.get(path) ?? 0, mtime, held: heldBy(project, list) }
  }).sort((a, b) => b.bytes - a.bytes)

  return { root, exists, modules: rows, bytes: rows.reduce((t, m) => t + m.bytes, 0), walkMs: Math.round(performance.now() - t0) }
}

/** Remove one node_modules by its `id`; answers `{ freed }` or `{ refused }`. */
export async function clearNodeModules(id: unknown, deps: Deps = {}): Promise<{ freed: number } | { refused: string }> {
  const root = deps.root ?? codeDir()
  const got  = under(root, id, 'node_modules folder')
  if ('refused' in got) return got
  const path = got.path

  const parts = relative(root, path).split(/[\\/]/)
  if (parts[parts.length - 1] !== NAME) return { refused: `'${id}' is not a node_modules folder` }
  // The walk lists none of these, so the page never offers one.
  if (parts.slice(0, -1).some(p => SKIP.has(p) || p.startsWith('.'))) return { refused: `'${id}' is inside a folder the audit does not list` }

  const project = dirname(path)
  try { if (!lstatSync(join(project, 'package.json')).isFile()) throw 0 } catch { return { refused: `'${id}' has no package.json beside it, so it is not a project's dependencies` } }

  const list = (deps.listProcs ?? listProcs)()
  if (list === null) return { refused: 'cannot tell what is running on this machine' }
  const pid = heldBy(project, list)
  if (pid !== null) return { refused: `a JavaScript process is running in ${relative(root, project) || '.'} (pid ${pid}); stop it first` }

  const freed = await sizeOf(path)
  await rm(path, { recursive: true, force: true })
  return { freed }
}
