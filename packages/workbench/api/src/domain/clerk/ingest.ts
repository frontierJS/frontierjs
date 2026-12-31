// api/src/domain/clerk/ingest.ts
// One proposal into Clerk's repo: an ingest (fetch a page into `sources/`, let a
// Claude run propose wiki, journal and index changes) or a keep (the chat's
// answer filed back by a run resuming that chat's session, with no source; or
// a draft, what the chat wrote itself because the owner asked it to).
// Then the owner reads the diff and Accepts (one commit) or Discards (a clean
// tree); both kinds go through the same review. The run never commits, and
// it cannot even write outside `journal/`, `wiki/` and `index.md`: the profile
// hands `edit` those three paths, so a poisoned page cannot rewrite `CLAUDE.md`,
// `sources/` or `.git/hooks`.
// `git status` before Accept is the second check, not the first.
//
// One proposal at a time, of either kind, held in memory and in a file under
// Workbench's data dir: without the file a restart forgot the review while its
// changes stayed in the tree, and the dirty-tree refusal then blocked every new
// ingest. A run that was still going when the process went reads back as failed.
// The one proposal that can be reopened is a chat's own: its next question may
// go on changing what waits for review.
//
// Git is always an argv array run in the repo root, never a shell string, and
// the repo must BE the root of its own work tree: from a subfolder of another
// repo, `git add` and the Discard would act on the parent.

import { execFile } from 'node:child_process'
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, rmdirSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { runAsk } from '@frontierjs/claude'
import { childEnv } from '@frontierjs/junction'
import { clerkDir, env as appEnv, workbenchDir } from '../../core/env.ts'
import { checkUrl, extract, fetchPage, slugOf, sourceText, type Fetcher } from './fetch.ts'
import { dateOf } from './clerk.ts'

export type Refused = { refused: string }

export const RUN_LIMIT_MS = 15 * 60 * 1000
export const MAX_DIFF_BYTES = 200 * 1024
const SHOWN_DIRTY = 8

/** The paths a run may change. The profile is built from this list; Accept and Discard read it again. */
export const EDITABLE = ['journal', 'wiki', 'index.md'] as const

// ─── git ─────────────────────────────────────────────────────────────────

type Git = { ok: boolean, out: string, err: string }

function git (root: string, args: string[]): Promise<Git> {
  return new Promise(done => {
    execFile('git', args, { cwd: root, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' } }, (error, out, err) => {
      done({ ok: !error, out: String(out), err: String(err) || (error && !out ? String(error.message) : '') })
    })
  })
}

export type Change = { path: string, code: string }

/** `git status` as `{ path, code }`: every untracked file by name, a rename as its new path. */
export async function changes (root: string): Promise<Change[] | Refused> {
  const r = await git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
  if (!r.ok) return { refused: `git status failed: ${r.err.trim()}` }
  const parts = r.out.split('\0').filter(Boolean)
  const out: Change[] = []
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i].slice(0, 2)
    out.push({ code, path: parts[i].slice(3) })
    if (code[0] === 'R' || code[0] === 'C') i++   // -z lists a rename's old path next
  }
  return out
}

async function checkRepo (root: string): Promise<Refused | null> {
  if (!existsSync(root)) return { refused: `There is no Clerk repo at ${root}` }
  const top = await git(root, ['rev-parse', '--show-toplevel'])
  if (!top.ok) return { refused: `${root} is not a git repository` }
  if (realpathSync(top.out.trim()) !== realpathSync(root)) return { refused: `${root} is inside another git repository; Clerk's repo must be its own` }
  const head = await git(root, ['rev-parse', '--verify', 'HEAD'])
  if (!head.ok) return { refused: `${root} has no commit yet; make the first one by hand` }
  return null
}

const dirtyMessage = (paths: string[]) =>
  `The repo has changes that are not committed: ${paths.slice(0, SHOWN_DIRTY).join(', ')}${paths.length > SHOWN_DIRTY ? `, and ${paths.length - SHOWN_DIRTY} more` : ''}. Commit or discard them, then try again.`

// ─── what may change ─────────────────────────────────────────────────────

/** The file a chat may write at `path`, or null: a Markdown file `allowed` names, that no link leads out of the repo. */
export function writable (root: string, path: string): string | null {
  const abs = resolve(root, path)
  const rel = relative(resolve(root), abs)
  if (!rel.endsWith('.md') || !allowed(rel, '')) return null
  let there = abs
  while (!existsSync(there) && there !== resolve(root)) {
    // A dangling link does not exist to `existsSync`, and a write would follow it.
    if (lstatSync(there, { throwIfNoEntry: false })) return null
    there = dirname(there)
  }
  return realpathSync(there) === resolve(realpathSync(root), relative(resolve(root), there)) ? rel : null
}

/** A path a proposal may touch: its source (empty for a keep), `index.md`, and anything under `journal/` or `wiki/` that is not a dot name. */
export function allowed (path: string, source: string): boolean {
  if ((source && path === source) || path === 'index.md') return true
  const parts = path.split('/')
  if (parts.some(p => p === '..' || p.startsWith('.'))) return false
  return parts.length > 1 && (parts[0] === 'journal' || parts[0] === 'wiki')
}

function inside (root: string, rel: string): string | null {
  const abs = resolve(root, rel)
  return abs.startsWith(resolve(root) + sep) ? abs : null
}

// ─── the run ─────────────────────────────────────────────────────────────

export type State = 'fetching' | 'running' | 'done' | 'failed'

export type Kind = 'ingest' | 'ask'

type Proposal = {
  id: string, kind: Kind, url: string, state: State, title: string, source: string,
  startedAt: number, endedAt: number | null, reply: string, error: string | null,
  kill: (() => void) | null,
  /** The chat and the turn an `ask` came from: the page shows it under that turn. */
  chat?: string, turn?: string,
}

/** The proposal a chat turn writes into; `finish` hands it to the owner, or lets it go when nothing changed. */
export type Draft = { finish: (reply: string, error: string | null) => Promise<void> }
export type DraftInput = { chat: string, turn: string, question: string }

export type Options = {
  root?:    () => string
  bin?:     () => string
  fetcher?: Fetcher
  now?:     () => Date
  /** The environment a run is started with; `childEnv` takes this app's own keys out of it. */
  environ?: () => Record<string, string | undefined>
  /** Where the open proposal is kept; Workbench's `logs/clerk-proposal.json` unless a test says. */
  file?:    () => string
}

/** What `claude -p` is told. Workbench's, not the repo's: the repo's CLAUDE.md is what it follows. */
export const promptFor = (source: string) =>
  `Ingest the source \`${source}\` into this repo, following the Ingest section of CLAUDE.md. ` +
  'The source is already saved and is never edited. Change only wiki/, journal/ and index.md, and do not commit: the owner reads the diff first. ' +
  'End your reply with two parts headed "Review" and "Next steps", as CLAUDE.md describes them.'

/** What a keep run is told: the answer the chat just gave, filed the way CLAUDE.md's Ask section says. */
export const keepPrompt = (question: string, day: string) =>
  `File the answer you just gave to this question, following the Ask section of CLAUDE.md: \`${question}\`. ` +
  `Add one line under \`## Asked\` in journal/${day}.md, in the journal-day shape CLAUDE.md shows, creating the file if it is not there. ` +
  'Make a wiki page too, and name it in index.md, only if the answer holds something worth a page; otherwise leave wiki/ alone. ' +
  'Change only wiki/, journal/ and index.md, and do not commit: the owner reads the diff first. End with one line saying what you filed.'

export type KeepInput = { question: string, session: string, chat?: string, turn?: string }

export function createIngest (options: Options = {}) {
  const rootOf   = options.root ?? clerkDir
  const binOf    = options.bin ?? (() => appEnv.CLAUDE_BIN)
  const now      = options.now ?? (() => new Date())
  const environ  = options.environ ?? (() => childEnv(appEnv))
  const recordOf = options.file ?? (() => join(workbenchDir(), 'logs', 'clerk-proposal.json'))
  let current: Proposal | null = restore()

  function restore (): Proposal | null {
    let p: Proposal
    try { p = JSON.parse(readFileSync(recordOf(), 'utf8')) } catch { return null }
    if (!p?.id || !p.state) return null
    if (p.state === 'done' || p.state === 'failed') return { ...p, kill: null }
    return { ...p, kill: null, state: 'failed', error: 'Workbench restarted while this was running', endedAt: Date.now() }
  }

  const save = (p: Proposal) => {
    mkdirSync(dirname(recordOf()), { recursive: true })
    writeFileSync(recordOf(), JSON.stringify({ ...p, kill: null }), { mode: 0o600 })
  }
  const close = () => { current = null; rmSync(recordOf(), { force: true }) }

  const logFile = () => {
    const dir = join(workbenchDir(), 'logs')
    mkdirSync(dir, { recursive: true })
    return join(dir, 'clerk-ingest.ndjson')
  }

  const view = (i: Proposal) => ({
    id: i.id, kind: i.kind, url: i.url, state: i.state, title: i.title, source: i.source,
    elapsedMs: (i.endedAt ?? Date.now()) - i.startedAt, error: i.error, turn: i.turn ?? null,
    reply: i.state === 'done' || i.state === 'failed' ? i.reply : '',
  })

  /** The one open proposal is held before the first await: a second press must find it. Null is claimed; a refusal names why. */
  async function claim (p: Proposal, root: string): Promise<Refused | null> {
    if (current) return { refused: current.state === 'running' || current.state === 'fetching'
      ? 'A run is already open' : 'The last run is waiting for Accept or Discard' }
    current = p
    const refuse = (message: string): Refused => { current = null; return { refused: message } }
    const bad = await checkRepo(root)
    if (bad) return refuse(bad.refused)
    const dirty = await changes(root)
    if ('refused' in dirty) return refuse(dirty.refused)
    if (dirty.length) return refuse(dirtyMessage(dirty.map(c => c.path)))
    return null
  }

  const blank = (kind: Kind, over: Partial<Proposal>): Proposal =>
    ({ id: crypto.randomUUID(), kind, url: '', state: 'fetching', title: '', source: '', startedAt: Date.now(), endedAt: null, reply: '', error: null, kill: null, ...over })

  /** Start one ingest and answer at once; `status` is what the page polls. */
  async function start (input: unknown): Promise<ReturnType<typeof view> | Refused> {
    const url = checkUrl(input)
    if ('refused' in url) return url
    const root = rootOf()
    const placeholder = blank('ingest', { url: url.href })
    const refused = await claim(placeholder, root)
    if (refused) return refused
    save(placeholder)
    void work(placeholder, url, root)
    return view(placeholder)
  }

  /** File a chat answer: a run resuming the chat's session with the edit profile. Reviewed and Accepted as an ingest is, with no source. */
  async function keep (input: KeepInput): Promise<ReturnType<typeof view> | Refused> {
    const question = String(input?.question ?? '').replace(/\s+/g, ' ').trim()
    if (!question || !input.session) return { refused: 'There is no answer to keep' }
    const root = rootOf()
    const p = blank('ask', { state: 'running', title: question.slice(0, 120), chat: input.chat, turn: input.turn })
    const refused = await claim(p, root)
    if (refused) return refused
    launch(p, root, keepPrompt(question, dateOf(now())), input.session)
    return view(p)
  }

  /** The proposal a chat turn is about to write into: a new one, or the one this chat already has waiting. */
  async function draft ({ chat, turn, question }: DraftInput): Promise<Draft | Refused> {
    const root = rootOf()
    let p: Proposal
    if (current?.chat === chat && (current.state === 'done' || current.state === 'failed')) {
      p = current
      Object.assign(p, { state: 'running', turn, error: null, reply: '', startedAt: Date.now(), endedAt: null })
    } else {
      p = blank('ask', { state: 'running', title: question.replace(/\s+/g, ' ').trim().slice(0, 120), chat, turn })
      const refused = await claim(p, root)
      if (refused) return refused
    }
    save(p)
    const finish = async (reply: string, error: string | null) => {
      if (current !== p) return
      const list = await changes(root)
      if (Array.isArray(list) && !list.length) return close()
      Object.assign(p, { state: error ? 'failed' : 'done', error, reply, endedAt: Date.now() })
      save(p)
    }
    return { finish }
  }

  const failWith = (p: Proposal, error: string) => { p.state = 'failed'; p.error = error; p.endedAt = Date.now(); save(p) }

  async function work (ingest: Proposal, url: URL, root: string) {
    try {
      const page = await fetchPage(url, options.fetcher)
      if ('refused' in page) return failWith(ingest, page.refused)
      const text = extract(page.html, page.url)
      if ('refused' in text) return failWith(ingest, text.refused)
      const day = dateOf(now())
      const base = `${day}-${slugOf(text.title, url.hostname.replace(/\./g, '-'))}`
      mkdirSync(join(root, 'sources'), { recursive: true })
      let source = `sources/${base}.md`
      for (let n = 2; existsSync(join(root, source)); n++) source = `sources/${base}-${n}.md`
      // Named in the record before it is on disk: after a restart, Discard removes only a source the record names.
      ingest.title = text.title
      ingest.source = source
      save(ingest)
      writeFileSync(join(root, source), sourceText({ url: page.url, title: text.title, day, markdown: text.markdown, words: text.words }), { flag: 'wx' })
      ingest.state = 'running'
      launch(ingest, root, promptFor(source), null)
    } catch (e: any) {
      failWith(ingest, e?.message ?? String(e))
    }
  }

  /** The edit-profile run both kinds share; its end settles the proposal into done or failed. */
  function launch (p: Proposal, root: string, prompt: string, session: string | null) {
    save(p)
    const log = logFile()
    writeFileSync(log, '')
    let final = ''
    let lastText = ''
    let ended = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const run = runAsk({
      root, prompt, session, edit: EDITABLE.map(x => join(root, x)),
      bin: binOf(), env: environ(), effort: null,
      onFrame: frame => {
        appendFileSync(log, `${JSON.stringify(frame)}\n`)
        if (frame?.type === 'result' && typeof frame.result === 'string') final = frame.result
      },
      onEvent: e => {
        if (e.type === 'text') lastText = e.text
        if (e.type === 'error') appendFileSync(log, `${e.text}\n`)
        if (e.type === 'result' && !e.ok) p.error = `The run ended: ${e.stop ?? 'not ok'}`
      },
      onExit: (code, signal) => {
        if (ended) return
        ended = true
        clearTimeout(timer)
        p.reply = (final || lastText).trim()
        if (code === 0 && !p.error) p.state = 'done'
        else { p.state = 'failed'; p.error ??= signal ? `The run was stopped (${signal})` : `claude exited with code ${code}` }
        p.endedAt = Date.now()
        save(p)
      },
    })
    if ('error' in run) return failWith(p, run.error)
    timer = setTimeout(() => {
      p.error = `The run was stopped after ${RUN_LIMIT_MS / 60000} minutes`
      p.kill?.()
    }, RUN_LIMIT_MS)
    p.kill = () => { try { process.kill(-run.child.pid!, 'SIGTERM') } catch { run.child.kill() } }
  }

  const status = () => current ? view(current) : { state: 'idle' as const }

  // ─── the review ────────────────────────────────────────────────────────

  type File = { path: string, status: 'new' | 'changed' | 'deleted', diff: string, content: string, truncated: boolean, stray: boolean }

  async function fileOf (root: string, c: Change, source: string): Promise<File> {
    const stray = !allowed(c.path, source)
    const status = c.code === '??' ? 'new' : c.code.includes('D') ? 'deleted' : 'changed'
    const out: File = { path: c.path, status, diff: '', content: '', truncated: false, stray }
    if (status === 'new') {
      const abs = inside(root, c.path)
      if (!abs) return out
      const st = lstatSync(abs)
      if (st.isSymbolicLink()) { out.content = `(a symbolic link to ${readlinkSync(abs)})`; return out }
      if (!st.isFile()) return out
      const buf = readFileSync(abs)
      out.truncated = buf.length > MAX_DIFF_BYTES
      out.content = buf.subarray(0, MAX_DIFF_BYTES).toString('utf8')
      return out
    }
    const d = await git(root, ['diff', 'HEAD', '--no-color', '--no-ext-diff', '--no-textconv', '--', c.path])
    out.truncated = d.out.length > MAX_DIFF_BYTES
    out.diff = d.out.slice(0, MAX_DIFF_BYTES)
    return out
  }

  /** The changed files as diffs, beside the run's reply; `stray` names what Accept would refuse. */
  async function review () {
    if (!current) return { refused: 'No run is waiting for review' } as Refused
    if (current.state === 'fetching' || current.state === 'running') return { refused: 'The run is still going' } as Refused
    const root = rootOf()
    const list = await changes(root)
    if ('refused' in list) return list
    const files = await Promise.all(list.map(c => fileOf(root, c, current!.source)))
    return { ...view(current), files, stray: files.filter(f => f.stray).map(f => f.path) }
  }

  // ─── Accept and Discard ────────────────────────────────────────────────

  /** One commit of exactly the changed paths and the source. A refused commit leaves the files as they were, unstaged. */
  async function accept () {
    if (!current || current.state !== 'done') return { refused: 'No finished run is waiting for Accept' } as Refused
    const root = rootOf()
    const list = await changes(root)
    if ('refused' in list) return list
    const stray = list.filter(c => !allowed(c.path, current!.source)).map(c => c.path)
    if (stray.length) return { refused: `Not committing: the run left changes outside journal/, wiki/ and index.md: ${stray.join(', ')}. Discard, or remove them by hand.` } as Refused
    if (!list.length) return { refused: 'The run changed nothing; Discard to clear it' } as Refused
    const add = await git(root, ['add', '--all', '--', ...list.map(c => c.path)])
    if (!add.ok) return { refused: `git add failed: ${add.err.trim()}` } as Refused
    const title = (current.title || current.source).replace(/\s+/g, ' ').trim().slice(0, 120)
    const commit = await git(root, ['commit', '-m', `${current.kind}: ${title}`])
    if (!commit.ok) {
      await git(root, ['reset', '-q', '--'])
      return { refused: `git commit refused:\n${(commit.out + commit.err).trim()}` } as Refused
    }
    const sha = (await git(root, ['rev-parse', '--short', 'HEAD'])).out.trim()
    const files = list.map(c => c.path)
    close()
    return { commit: sha, files }
  }

  /** Restore tracked changes and remove untracked files under the allowed paths. A stray path stays and is named. */
  async function discard () {
    if (!current || current.state === 'fetching' || current.state === 'running') return { refused: 'Nothing is waiting to be discarded' } as Refused
    const root = rootOf()
    const list = await changes(root)
    if ('refused' in list) return list
    const mine = list.filter(c => allowed(c.path, current!.source))
    const tracked = mine.filter(c => c.code !== '??').map(c => c.path)
    if (tracked.length) {
      const r = await git(root, ['restore', '--source=HEAD', '--staged', '--worktree', '--', ...tracked])
      if (!r.ok) return { refused: `git restore failed: ${r.err.trim()}` } as Refused
    }
    for (const c of mine.filter(c => c.code === '??')) {
      const abs = inside(root, c.path)
      if (!abs) continue
      rmSync(abs, { force: true })
      for (let dir = dirname(abs); dir !== resolve(root) && dir.startsWith(resolve(root) + sep); dir = dirname(dir)) {
        try { if (readdirSync(dir).length) break; rmdirSync(dir) } catch { break }
      }
    }
    const left = await changes(root)
    close()
    return { clean: !('refused' in left) && left.length === 0, left: 'refused' in left ? [] : left.map(c => c.path) }
  }

  // ─── an open line ──────────────────────────────────────────────────────

  /**
   * One `- [ ]` line under `## Open` in today's journal, as its own commit. It takes the same
   * claim a proposal does, so it is refused while one is open or the tree is dirty, and a
   * refused commit puts the file back as it was.
   */
  async function journalLine (line: JournalLine): Promise<{ commit: string, path: string } | Refused> {
    const root = rootOf()
    const p = blank('ask', { state: 'running', title: line.title.slice(0, 120) })
    const refused = await claim(p, root)
    if (refused) return refused
    try {
      const day = dateOf(now()), rel = `journal/${day}.md`, abs = join(root, rel)
      const before = existsSync(abs) ? readFileSync(abs, 'utf8') : null
      mkdirSync(dirname(abs), { recursive: true })
      writeFileSync(abs, withOpenLine(before, day, openEntry(line)))
      const add = await git(root, ['add', '--', rel])
      const title = line.title.replace(/\s+/g, ' ').trim().slice(0, 120)
      const commit = add.ok ? await git(root, ['commit', '-m', `open: ${title}`]) : add
      if (!commit.ok) {
        await git(root, ['reset', '-q', '--', rel])
        if (before === null) rmSync(abs, { force: true }); else writeFileSync(abs, before)
        return { refused: `git commit refused:\n${(commit.out + commit.err).trim()}` }
      }
      return { commit: (await git(root, ['rev-parse', '--short', 'HEAD'])).out.trim(), path: rel }
    } finally {
      if (current === p) current = null
    }
  }

  return { start, keep, draft, status, review, accept, discard, journalLine }
}

export type JournalLine = { title: string, person: string, place: string, url: string }

/** Text from another person's post goes into a Markdown file the model later reads: brackets, backslashes, backticks and angle brackets are escaped, and whitespace is one space. */
const flat = (t: string) => t.replace(/\s+/g, ' ').trim().replace(/([\\\[\]`<>])/g, '\\$1')

/** The place links only to http(s); an in-app path is text, since a relative link would point inside the repo. */
export function openEntry (line: JournalLine): string {
  const place = flat(line.place) || 'Basecamp'
  const url = line.url.trim()
  const from = /^https?:\/\/[^\s]+$/i.test(url) ? `[${place}](${url.replace(/[()<>]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())})` : url ? `${place} (${flat(url)})` : place
  return `- [ ] ${flat(line.title)} (${flat(line.person) || 'Unclear'}) → journal · from ${from}`
}

/** `text` with `entry` as the last line of `## Open`, made if the heading or the file is not there. */
export function withOpenLine (text: string | null, day: string, entry: string): string {
  const lines = (text?.trim() ? text : `# ${day}\n`).replace(/\n+$/, '').split('\n')
  const at = lines.findIndex(l => /^## Open\s*$/.test(l))
  if (at < 0) return [...lines, '', '## Open', entry, ''].join('\n')
  let end = at + 1
  while (end < lines.length && !/^## /.test(lines[end])) end++
  while (end > at + 1 && !lines[end - 1].trim()) end--
  lines.splice(end, 0, entry)
  return `${lines.join('\n')}\n`
}
