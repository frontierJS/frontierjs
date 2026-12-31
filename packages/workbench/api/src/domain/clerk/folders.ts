// api/src/domain/clerk/folders.ts
// The folders on this machine Clerk's chat may read beside its own repo, and
// the listing the page's picker walks to choose one. A chosen folder reaches a
// run as `--add-dir`, read again on every question; no run can write to one.
//
// The run can also write to Basecamp, so whatever a folder holds is one hostile
// file away from being posted. Keys live in dot folders (`~/.ssh`, `~/.config`),
// which is why none can be chosen, nor the home folder or anything above it.

import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir }                                                                                            from 'node:os'
import { basename, dirname, isAbsolute, join, sep }                                                           from 'node:path'
import { workbenchDir }                                                                                       from '../../core/env.ts'
import type { Refused }                                                                                       from './ingest.ts'

export type Options = {
  /** Where the choice is kept; Workbench's `clerk-folders.json` unless a test says. */
  file?: () => string
  home?: () => string
}

const isDir  = (path: string) => { try { return statSync(path).isDirectory() } catch { return false } }
/** The system's own folders: one yes to `/usr/lib` or `/etc` would outlast the question that wanted a line of it. */
const SYSTEM = /^\/(bin|boot|dev|etc|lib|lib64|opt|proc|root|run|sbin|sys|usr|var)(\/|$)/

const within = (path: string, dir: string) => path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep)

export function createFolders (options: Options = {}) {
  const fileOf = options.file ?? (() => join(workbenchDir(), 'clerk-folders.json'))
  const homeOf = () => realpathSync((options.home ?? homedir)())

  function saved (): string[] {
    const file = fileOf()
    if (!existsSync(file)) return []
    try {
      const all = JSON.parse(readFileSync(file, 'utf8'))
      return Array.isArray(all) ? all.filter(p => typeof p === 'string') : []
    } catch { return [] }
  }

  function save (paths: string[]) {
    const file = fileOf()
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(`${file}.tmp`, JSON.stringify(paths, null, 2), { mode: 0o600 })
    renameSync(`${file}.tmp`, file)
  }

  /** The real folder a typed or picked path names; links are followed first, so one cannot lead past a refusal. */
  function locate (input: unknown): { path: string } | Refused {
    const text = typeof input === 'string' ? input.trim() : ''
    const path = text === '' || text === '~' ? homeOf() : text.startsWith('~/') ? join(homeOf(), text.slice(2)) : text
    if (!isAbsolute(path) || path.includes('\0')) return { refused: 'Give the folder\'s full path, like ~/code or /home/me/code' }
    if (!isDir(path)) return { refused: `There is no folder at ${path}` }
    return { path: realpathSync(path) }
  }

  /** Why a folder cannot be shared, or null. */
  function refusal (path: string): string | null {
    if (within(homeOf(), path)) return 'Pick a folder inside your home folder, not all of it: keys and passwords live there too'
    if (path.split(sep).some(part => part.startsWith('.'))) return 'Hidden folders hold keys and settings, so Clerk cannot be given one'
    return null
  }

  const list = () => ({ folders: saved().map(path => ({ path, missing: !isDir(path) })) })

  /** What a run is given: a folder deleted, or since swapped for a link to somewhere refused, is left out. */
  const readable = () => saved().filter(path => {
    const at = locate(path)
    return 'path' in at && at.path === path && !refusal(path)
  })

  /** One folder's subfolders, for the picker; hidden ones are left out. */
  function browse (input: unknown) {
    const at = locate(input)
    if ('refused' in at) return at
    let names: string[]
    try {
      names = readdirSync(at.path, { withFileTypes: true })
        .filter(e => !e.name.startsWith('.') && (e.isDirectory() || (e.isSymbolicLink() && isDir(join(at.path, e.name)))))
        .map(e => e.name).sort((a, b) => a.localeCompare(b))
    } catch { return { refused: `${at.path} cannot be opened` } }
    const up = dirname(at.path)
    return { path: at.path, parent: up === at.path ? null : up, dirs: names.map(name => ({ name, path: join(at.path, name) })), refusal: refusal(at.path) }
  }

  /** A folder already inside a chosen one adds nothing; choosing a parent replaces the ones inside it. */
  function add (input: unknown) {
    const at = locate(input)
    if ('refused' in at) return at
    const no = refusal(at.path)
    if (no) return { refused: no }
    const all = saved()
    const cover = all.find(p => within(at.path, p))
    if (cover) return { refused: `Clerk can already read ${cover}` }
    save([...all.filter(p => !within(p, at.path)), at.path])
    return list()
  }

  /** The folder to ask the owner for when a run wants `path`: the checkout it is in, else the folder holding it. */
  function offer (path: string): { path: string } | Refused {
    let real: string
    try { real = realpathSync(path) } catch { return { refused: `There is nothing at ${path}` } }
    if (SYSTEM.test(real)) return { refused: 'That is one of the system\'s own folders, which Clerk does not ask for. A command such as `lscpu`, `df -h` or `uname -a` may answer instead' }
    const near = isDir(real) ? real : dirname(real)
    if (!isDir(real) && basename(real).startsWith('.')) return { refused: 'Hidden files hold keys and settings, so Clerk cannot read one' }
    const no = refusal(near)
    if (no) return { refused: no }
    for (let dir = near; !refusal(dir); dir = dirname(dir)) if (existsSync(join(dir, '.git'))) return { path: dir }
    return { path: near }
  }

  function remove (input: unknown) {
    save(saved().filter(p => p !== input))
    return list()
  }

  return { list, readable, browse, add, offer, remove }
}
