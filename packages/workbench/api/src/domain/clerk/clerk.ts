// api/src/domain/clerk/clerk.ts
// Clerk's repo, read: a private git repo of markdown (`journal/`, `sources/`,
// `wiki/`, `index.md`) the owner keeps, here only ever read. Nothing is copied
// into the database; every call reads the files again, so an edit in another
// editor or a Claude Code session shows on the next press.
//
// A path comes from the browser, and a source under `sources/` is text a stranger
// may have written, so `resolveInRepo` is the one door to a file: it refuses what
// is not a repo-relative `.md` path, and a symlink that leads out of the repo.
//
// A wiki page's place among the others is its front matter: `up` and `same` name
// pages as `"[[file-name]]"`. `down` is never written -- the children of a page
// are the pages whose `up` names it, and `same` is written on one page only, so
// both are found by reading every page (`neighbors`).

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, sep } from 'node:path'
import { clerkDir } from '../../core/env.ts'

export type Refused = { refused: string }
export type Missing = { missing: string }

export const MAX_FILE_BYTES = 1024 * 1024
export const MAX_QUERY = 200
export const MAX_HITS  = 100

// ── Dates ────────────────────────────────────────────────────────────────

const DAY = /^\d{4}-\d{2}-\d{2}$/

/** The local calendar date, which is what a journal day is named for. */
export function dateOf (at: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${at.getFullYear()}-${p(at.getMonth() + 1)}-${p(at.getDate())}`
}

export function validDay (day: unknown): day is string {
  if (typeof day !== 'string' || !DAY.test(day)) return false
  const d = new Date(`${day}T00:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === day
}

// ── Paths ────────────────────────────────────────────────────────────────

/**
 * A repo-relative `.md` path to its absolute one, or the reason it is refused:
 * not a string, empty, absolute, a NUL, a `..` or any dot-folder (`.git/`), not
 * `.md`, or a symlink resolving outside the repo.
 */
export function resolveInRepo (path: unknown, root = clerkDir()): { abs: string, rel: string } | Refused {
  if (typeof path !== 'string' || !path.trim()) return { refused: 'page takes { path } as a repo-relative .md path' }
  if (path.includes('\0')) return { refused: 'A path may not hold a NUL' }
  if (isAbsolute(path) || path.startsWith('~')) return { refused: 'A path is relative to the repo, never absolute' }
  const parts = path.split(/[\\/]+/).filter(Boolean)
  if (parts.some(p => p === '..')) return { refused: 'A path may not climb out of the repo with ..' }
  if (parts.some(p => p.startsWith('.'))) return { refused: 'A path may not enter a dot folder or file (.git/)' }
  if (!parts.length || !parts[parts.length - 1].endsWith('.md')) return { refused: 'Only .md files are read' }
  const rel = parts.join('/')
  const abs = join(root, rel)
  if (!existsSync(abs)) return { abs, rel }
  try {
    const inside = realpathSync(root)
    const real   = realpathSync(abs)
    if (real !== inside && !real.startsWith(inside + sep)) return { refused: 'That path leads out of the repo' }
  } catch {
    return { refused: 'That path cannot be read' }
  }
  return { abs, rel }
}

// ── Front matter ─────────────────────────────────────────────────────────

export type Meta = Record<string, string | string[]>

const unquote = (v: string) => {
  const t = v.trim()
  return (t.length >= 2 && (t[0] === '"' || t[0] === "'") && t[t.length - 1] === t[0]) ? t.slice(1, -1) : t
}

/**
 * The leading `---` block as `{ key: 'scalar' | ['list', ...] }`, and the body
 * after it. Tolerant: a line it does not understand is skipped, and text with no
 * closing `---` has no front matter at all. Handles `key: v`, `key:` over
 * `- item` lines, and `key: [a, b]`; nothing else YAML has.
 */
export function parseFrontMatter (text: string): { meta: Meta, body: string } {
  const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)
  if (!m) return { meta: {}, body: text }
  const meta: Meta = {}
  let listKey: string | null = null
  for (const line of m[1].split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue
    const item = /^\s+-\s+(.*)$/.exec(line) ?? (listKey ? /^-\s+(.*)$/.exec(line) : null)
    if (item && listKey) { (meta[listKey] as string[]).push(unquote(item[1])); continue }
    const kv = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line)
    if (!kv) continue
    const [, key, raw] = kv
    const value = raw.trim()
    if (value === '') { meta[key] = []; listKey = key; continue }
    listKey = null
    meta[key] = value.startsWith('[') && value.endsWith(']')
      ? value.slice(1, -1).split(',').map(unquote).filter(Boolean)
      : unquote(value)
  }
  return { meta, body: text.slice(m[0].length) }
}

/** `[[name]]`, `[[name|alias]]`, `[[name#heading]]` to `name`; anything else is no name. */
export function wikilinkName (item: unknown): string | null {
  if (typeof item !== 'string') return null
  const m = /^\s*\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]\s*$/.exec(item)
  return m ? m[1].trim().replace(/\.md$/, '') || null : null
}

const namesIn = (v: unknown): string[] => {
  const list = Array.isArray(v) ? v : typeof v === 'string' ? [v] : []
  return [...new Set(list.map(wikilinkName).filter((n): n is string => !!n))]
}

// ── Reading ──────────────────────────────────────────────────────────────

export type FileRead = { path: string, kind: string, text: string, body: string, meta: Meta, title: string }

const KINDS: Record<string, string> = { journal: 'journal', sources: 'source', wiki: 'wiki' }
const kindOf = (rel: string) => rel === 'index.md' ? 'index' : rel.includes('/') ? KINDS[rel.split('/')[0]] ?? 'other' : 'other'

const titleOf = (body: string, fallback: string) => /^#\s+(.+?)\s*#*\s*$/m.exec(body)?.[1] ?? fallback

/** One file by repo-relative path. */
export function readPage (path: unknown, root = clerkDir()): FileRead | Refused | Missing {
  const at = resolveInRepo(path, root)
  if ('refused' in at) return at
  if (!existsSync(at.abs) || !statSync(at.abs).isFile()) return { missing: `${at.rel} is not in the repo` }
  if (statSync(at.abs).size > MAX_FILE_BYTES) return { refused: `${at.rel} is over ${MAX_FILE_BYTES / 1024 / 1024} MB` }
  const text = readFileSync(at.abs, 'utf8')
  const { meta, body } = parseFrontMatter(text)
  const stem = at.rel.split('/').pop()!.replace(/\.md$/, '')
  return { path: at.rel, kind: kindOf(at.rel), text, body, meta, title: titleOf(body, stem) }
}

export type Day = { date: string, path: string, exists: boolean, text: string }

/** One journal day; `exists: false` and no text when that day has no file. */
export function readDay (date: unknown, root = clerkDir()): Day | Refused {
  if (!validDay(date)) return { refused: 'A day is YYYY-MM-DD' }
  const path = `journal/${date}.md`
  const abs  = join(root, path)
  const there = existsSync(abs) && statSync(abs).isFile()
  return { date, path, exists: there, text: there ? readFileSync(abs, 'utf8') : '' }
}

export const readToday = (root = clerkDir(), now = new Date()) => readDay(dateOf(now), root) as Day

/** The days that have a journal file, newest first. */
export function recentDays (root = clerkDir(), limit = 60): string[] {
  const dir = join(root, 'journal')
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .map(f => /^(\d{4}-\d{2}-\d{2})\.md$/.exec(f)?.[1])
    .filter((d): d is string => !!d && validDay(d))
    .sort().reverse().slice(0, limit)
}

/** What the left side of the page draws: whether the repo is there, today, the recent days, the index. */
export function overview (root = clerkDir(), now = new Date()) {
  const exists = existsSync(root) && statSync(root).isDirectory()
  const index  = exists && existsSync(join(root, 'index.md')) ? readFileSync(join(root, 'index.md'), 'utf8') : ''
  return { dir: root, exists, today: dateOf(now), days: exists ? recentDays(root) : [], index }
}

// ── Neighbors ────────────────────────────────────────────────────────────

export type Neighbor = { name: string, path: string | null, title: string, type: string | null, missing: boolean }

type Entry = { name: string, path: string, title: string, type: string | null, up: string[], same: string[] }

function wikiEntries (root: string): Entry[] {
  const dir = join(root, 'wiki')
  if (!existsSync(dir)) return []
  const out: Entry[] = []
  for (const f of readdirSync(dir).sort()) {
    if (!f.endsWith('.md') || f.startsWith('.')) continue
    const abs = join(dir, f)
    try {
      if (!statSync(abs).isFile() || statSync(abs).size > MAX_FILE_BYTES) continue
      const { meta, body } = parseFrontMatter(readFileSync(abs, 'utf8'))
      const name = f.replace(/\.md$/, '')
      out.push({ name, path: `wiki/${f}`, title: titleOf(body, name), type: typeof meta.type === 'string' ? meta.type : null, up: namesIn(meta.up), same: namesIn(meta.same) })
    } catch { /* an unreadable page is a page that is not there */ }
  }
  return out
}

/**
 * A wiki page's one-hop neighborhood. `up` and `same` are what the page writes;
 * `down` is the pages whose `up` names it, and `same` also takes the pages whose
 * `same` names it. A name that is no file comes back `missing: true`, titled by
 * its name, never an error. A path outside `wiki/` has no neighbors.
 */
export function neighbors (path: unknown, root = clerkDir()) {
  const at = resolveInRepo(path, root)
  if ('refused' in at) return at
  const m = /^wiki\/([^/]+)\.md$/.exec(at.rel)
  const entries = wikiEntries(root)
  const byName  = new Map(entries.map(e => [e.name, e]))
  const self    = m ? byName.get(m[1]) : undefined
  if (!m || !self) return { path: at.rel, name: m?.[1] ?? null, title: null, type: null, up: [], down: [], same: [] } as NeighborsOut
  const view = (name: string): Neighbor => {
    const e = byName.get(name)
    return e ? { name, path: e.path, title: e.title, type: e.type, missing: false }
             : { name, path: null, title: name, type: null, missing: true }
  }
  const down = entries.filter(e => e.up.includes(self.name)).map(e => e.name)
  const same = [...new Set([...self.same, ...entries.filter(e => e.same.includes(self.name)).map(e => e.name)])]
  const not  = (n: string) => n !== self.name
  return {
    path: self.path, name: self.name, title: self.title, type: self.type,
    up: self.up.filter(not).map(view), down: down.filter(not).map(view), same: same.filter(not).map(view),
  } as NeighborsOut
}

export type NeighborsOut = { path: string, name: string | null, title: string | null, type: string | null, up: Neighbor[], down: Neighbor[], same: Neighbor[] }

// ── Search ───────────────────────────────────────────────────────────────

export type Hit = { path: string, line: number, snippet: string }

const SNIPPET = 220

/**
 * Ripgrep over the repo's .md files. The query is one argv element after `-e`
 * with `--fixed-strings`, so no shell and no pattern language sees it, and a
 * leading `-` is a word, not a flag. rg skips dot folders (`.git/`) on its own.
 * No index, no copy: it reads the files as they are.
 */
export async function search (query: unknown, root = clerkDir()): Promise<{ query: string, hits: Hit[], truncated: boolean } | Refused> {
  if (typeof query !== 'string' || !query.trim()) return { refused: 'search takes { query } as text' }
  const q = query.trim()
  if (q.length > MAX_QUERY || q.includes('\0')) return { refused: `A search is at most ${MAX_QUERY} characters` }
  if (!existsSync(root)) return { query: q, hits: [], truncated: false }
  const proc = Bun.spawn(['rg', '--no-config', '--json', '--fixed-strings', '--ignore-case', '--glob', '*.md', '--max-filesize', '2M', '--max-count', '5', '-e', q, '--', '.'], {
    cwd: root, stdout: 'pipe', stderr: 'pipe',
  })
  const [out, , code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  if (code > 1) return { refused: 'ripgrep (rg) could not search the repo' }
  const hits: Hit[] = []
  for (const line of out.split('\n')) {
    if (!line) continue
    let ev: any
    try { ev = JSON.parse(line) } catch { continue }
    if (ev.type !== 'match') continue
    const path = String(ev.data.path?.text ?? '').replace(/^\.\//, '')
    if (!path || path.split('/').some((p: string) => p.startsWith('.'))) continue
    const text = String(ev.data.lines?.text ?? '').replace(/\r?\n$/, '').trim()
    hits.push({ path, line: ev.data.line_number, snippet: text.length > SNIPPET ? `${text.slice(0, SNIPPET)}…` : text })
  }
  hits.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line)
  return { query: q, hits: hits.slice(0, MAX_HITS), truncated: hits.length > MAX_HITS }
}
