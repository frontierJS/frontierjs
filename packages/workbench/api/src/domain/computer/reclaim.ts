// api/src/domain/computer/reclaim.ts
// What the Disk audit's finders share: sizing by `du`, who holds a folder, and
// the checks every Clear runs before it removes a thing.
//
// Sizes come from `du` because a whole-drive audit walks millions of files, and
// a synchronous walk would stop the API (and the chat's socket) for the length
// of it. `du` also counts a hardlinked file once, which matters where bun links
// its cache into node_modules.
//
// A Clear never trusts the page: it names an id, the finder re-derives the path
// from disk, and `under` refuses what is absolute, climbs, is a symlink, or
// resolves outside its root by realpath.

import { spawn }                                                         from 'node:child_process'
import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve } from 'node:path'

// ─── Sizes ──────────────────────────────────────────────────────────────────

const CHUNK = 200

function du(paths: string[]): Promise<Map<string, number>> {
  return new Promise(done => {
    const out = new Map<string, number>()
    let text = ''
    let child
    try { child = spawn('du', ['-skx', '--', ...paths], { stdio: ['ignore', 'pipe', 'ignore'] }) }
    catch { return done(out) }
    child.stdout.on('data', d => { text += d })
    child.on('error', () => done(out))
    // A permission error exits non-zero and still prints every size it could read.
    child.on('close', () => {
      for (const line of text.split('\n')) {
        const tab = line.indexOf('\t')
        if (tab > 0) out.set(line.slice(tab + 1), Number(line.slice(0, tab)) * 1024)
      }
      done(out)
    })
  })
}

/** Disk usage in bytes of each path (a missing or unreadable one is 0), without blocking the event loop. */
export async function sizesOf(paths: string[]): Promise<Map<string, number>> {
  const all = new Map<string, number>()
  for (let i = 0; i < paths.length; i += CHUNK) {
    const got = await du(paths.slice(i, i + CHUNK))
    for (const [p, n] of got) all.set(p, n)
  }
  for (const p of paths) if (!all.has(p)) all.set(p, 0)
  return all
}

export async function sizeOf(path: string): Promise<number> {
  return (await sizesOf([path])).get(path) ?? 0
}

// ─── Who holds a folder ─────────────────────────────────────────────────────

/** `open` is null where the process's file descriptors cannot be read. */
export type Proc = { pid: number, comm: string, cwd: string | null, open: string[] | null }

/** Every process this user can see, or null where `/proc` is not kept (a Mac): nothing can then be said to be idle. */
export function listProcs(): Proc[] | null {
  let names: string[]
  try { names = readdirSync('/proc') } catch { return null }
  const out: Proc[] = []
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue
    let comm: string
    try { comm = readFileSync(`/proc/${name}/comm`, 'utf8').trim() } catch { continue }
    let cwd: string | null = null
    try { cwd = readlinkSync(`/proc/${name}/cwd`) } catch {}
    let open: string[] | null = null
    try { open = readdirSync(`/proc/${name}/fd`).flatMap(fd => { try { return [readlinkSync(`/proc/${name}/fd/${fd}`)] } catch { return [] } }) } catch {}
    out.push({ pid: Number(name), comm, cwd, open })
  }
  return out
}

export const isInside = (dir: string, path: string | null): boolean => {
  if (path === null) return false
  const rel = relative(dir, path)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

// ─── Checks before a Clear ──────────────────────────────────────────────────

/**
 * The absolute path of the plain folder `id` names under `root`, or the reason
 * it is refused. `id` is relative, climbs nowhere, and neither it nor any
 * parent on the way is a symlink out of the root.
 */
export function under(root: string, id: unknown, label: string): { path: string } | { refused: string } {
  if (typeof id !== 'string' || !id)                      return { refused: `name a ${label}` }
  if (id.includes('\0') || isAbsolute(id) || id.split(/[\\/]/).includes('..')) return { refused: `'${id}' is not a path under ${root}` }

  const base = resolve(root)
  const path = resolve(base, id)
  const rel  = relative(base, path)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return { refused: `'${id}' resolves outside ${root}` }

  let st
  try { st = lstatSync(path) } catch { return { refused: `no ${label} '${id}'` } }
  if (st.isSymbolicLink() || !st.isDirectory()) return { refused: `'${id}' is not a plain folder` }

  try {
    const real = relative(realpathSync(base), realpathSync(dirname(path)))
    if (real.startsWith('..') || isAbsolute(real)) return { refused: `'${id}' resolves outside ${root}` }
  } catch { return { refused: `no ${label} '${id}'` } }
  return { path }
}
