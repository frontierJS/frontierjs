// api/src/domain/computer/scratch.ts
// Claude Code's scratch space: `/tmp/claude-<uid>/<project>/<session>`, one
// folder per session, holding its task output and scratchpad. Nothing reads
// them once the session ends, and a long-lived machine collects gigabytes.
//
// A session that is still running keeps a file open under its folder (the
// `tasks` directory) and its tools run with a working directory in it, so a
// folder is idle only when no process on the machine holds anything inside it.
// Where that cannot be read, nothing is idle: Clear refuses.
//
// The client names a folder by `id` (`<project>/<session>`); Clear re-derives
// the path and the holders from disk.

import { lstatSync }          from 'node:fs'
import { readdir, rm }        from 'node:fs/promises'
import { tmpdir }             from 'node:os'
import { join }               from 'node:path'
import { isInside, listProcs, sizeOf, sizesOf, under, type Proc } from './reclaim.ts'

export type Session = { id: string, project: string, bytes: number, mtime: string | null, held: number | null }
export type Scratch = {
  root: string, exists: boolean, sessions: Session[], bytes: number,
  /** False where `/proc` is not kept, or a claude's descriptors cannot be read: no session can then be called idle. */
  canTell: boolean, walkMs: number,
}
export type Deps = { root?: string, listProcs?: () => Proc[] | null }

export const scratchRoot = () => join(tmpdir(), `claude-${process.getuid?.() ?? 0}`)

// A project folder is the working directory with its slashes made dashes; the other folders here are Claude's own tooling, not sessions.
const isProject = (name: string) => name.startsWith('-')

/** The pid of a process with its working directory or an open file inside `dir`; null when none. */
function heldBy(dir: string, list: Proc[]): number | null {
  for (const p of list) if (isInside(dir, p.cwd) || p.open?.some(f => isInside(dir, f))) return p.pid
  return null
}

const canTell = (list: Proc[] | null) => list !== null && !list.some(p => p.comm === 'claude' && p.open === null)

/** Every `<project>/<session>` folder under the scratch root, largest first. */
export async function scratch(deps: Deps = {}): Promise<Scratch> {
  const t0   = performance.now()
  const root = deps.root ?? scratchRoot()
  const list = (deps.listProcs ?? listProcs)()

  const found: Array<{ id: string, project: string, path: string }> = []
  let exists = false
  try { exists = lstatSync(root).isDirectory() } catch {}
  if (exists) {
    for (const project of await readdir(root, { withFileTypes: true }).catch(() => [])) {
      if (!project.isDirectory() || project.isSymbolicLink() || !isProject(project.name)) continue
      for (const s of await readdir(join(root, project.name), { withFileTypes: true }).catch(() => [])) {
        if (s.isDirectory() && !s.isSymbolicLink()) found.push({ id: `${project.name}/${s.name}`, project: project.name, path: join(root, project.name, s.name) })
      }
    }
  }

  const sizes = await sizesOf(found.map(f => f.path))
  const rows: Session[] = found.map(f => {
    let mtime: string | null = null
    try { mtime = lstatSync(f.path).mtime.toISOString() } catch {}
    return { id: f.id, project: f.project, bytes: sizes.get(f.path) ?? 0, mtime, held: list ? heldBy(f.path, list) : null }
  }).sort((a, b) => b.bytes - a.bytes)

  return { root, exists, sessions: rows, bytes: rows.reduce((t, r) => t + r.bytes, 0), canTell: canTell(list), walkMs: Math.round(performance.now() - t0) }
}

/** Remove one session folder by its `id` unless a process holds anything in it; answers `{ freed }` or `{ refused }`. */
export async function clearScratch(id: unknown, deps: Deps = {}): Promise<{ freed: number } | { refused: string }> {
  const root = deps.root ?? scratchRoot()
  const got  = under(root, id, 'session folder')
  if ('refused' in got) return got
  const path = got.path

  const parts = (id as string).split(/[\\/]/).filter(Boolean)
  if (parts.length !== 2 || !isProject(parts[0])) return { refused: `'${id}' is not a session folder` }
  // `under` checked the leaf; the project folder in between must be a plain folder too.
  try { if (!lstatSync(join(root, parts[0])).isDirectory()) throw 0 } catch { return { refused: `'${parts[0]}' is not a project folder` } }

  const list = (deps.listProcs ?? listProcs)()
  if (!canTell(list)) return { refused: 'cannot tell which Claude sessions are running, so none is called idle' }
  const pid = heldBy(path, list!)
  if (pid !== null) return { refused: `a running process (pid ${pid}) holds ${id}; end that session first` }

  const freed = await sizeOf(path)
  await rm(path, { recursive: true, force: true })
  return { freed }
}
