// api/src/providers/bc3/cli.ts -- Basecamp read through its command-line program,
// the one other door into the 37signals product (`FJS-D2264`). Clerk's action-item
// check (`domain/clerk/actions.ts`) reads comments, messages, project chats and
// the owner's to-dos here, because the program holds the owner's own sign-in and
// pages the account-wide recordings the OAuth conduit has no verb for.
//
// Every call is an argv array run with `--json`, answering `{ ok, data }`, and
// the verbs are read verbs plus the one `todos create`. A page that fails fails
// the whole read: a check that skipped it would move its mark past posts nobody read.

import { execFile } from 'node:child_process'

export type Exec = (args: string[]) => Promise<any>

const SIGN_IN = 'Run `basecamp auth login`, then check again.'
const PAGES_MAX = 60
const PARALLEL = 8

/** The program's answer's `data`; a missing program, a signed-out one or a refusal throws a message that names what to run. */
export function execBasecamp (bin: string, environ: () => Record<string, string | undefined>): Exec {
  return args => new Promise((done, fail) => {
    // `--json` goes before a `--`, or it would be taken for a title.
    const end = args.indexOf('--')
    const argv = end < 0 ? [...args, '--json'] : [...args.slice(0, end), '--json', ...args.slice(end)]
    execFile(bin, argv, { env: environ() as NodeJS.ProcessEnv, maxBuffer: 64 * 1024 * 1024, timeout: 120_000 }, (error, out, err) => {
      if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return fail(new Error(`The basecamp program is not installed or not on PATH. Install the Basecamp CLI, then run \`basecamp auth login\`.`))
      let body: any = null
      try { body = JSON.parse(String(out)) } catch { /* not JSON: the program's own words are in stderr */ }
      if (!error && body?.ok !== false) return done(body && 'data' in body ? body.data : body)
      const said = String(body?.error ?? body?.message ?? err ?? error?.message ?? '').trim().split('\n')[0].slice(0, 200)
      const code = String(body?.code ?? '')
      const signedOut = code ? /^auth/i.test(code) : /\b(logged in|log in|login|sign in|signed out|unauthori[sz]ed|authenticat\w*)\b/i.test(said)
      fail(new Error(signedOut ? `Basecamp says you are signed out. ${SIGN_IN}` : `The basecamp program failed${said ? `: ${said}` : ''}.`))
    })
  })
}

/** Basecamp's rich text as plain words: tags gone, entities decoded, whitespace collapsed. */
export function plain (html: unknown): string {
  return String(html ?? '')
    .replace(/<br\s*\/?>|<\/(p|div|li|h\d)>/gi, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] === '#') { const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1)); return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m }
      return ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…', mdash: '—', ndash: '–', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“' } as Record<string, string>)[e.toLowerCase()] ?? m
    })
    .replace(/\s+/g, ' ').trim()
}

/** The daily check's own post and the "Up next" digests after it restate to-dos, so reading them would list every to-do twice. The post opens with the names it mentions, so the heading is looked for near the start, with its weekday. */
export const isDigest = (text: string) => /\bDaily check(\s+[—–-]\s+(Mon|Tue|Wed|Thu|Fri|Sat|Sun)\b| didn't run\b)/.test(text.slice(0, 160)) || /^Up next for\b/.test(text)

export type Post = {
  ref: string, at: Date, place: string, thread: string, author: string, text: string, url: string,
  projectId: number | null, context?: boolean,
  /** The mirror's local id, the cut order of a Messages check. */
  seq?: number,
}

/**
 * A team member (`employee`) is their first name, so `Jordan Knight` here and `jordan` in Messages are one person.
 * A client is "Full Name (client)". `client: false` does not mean team, so anyone else keeps the full name.
 */
export const nameOf = (person: any): string => {
  const full = String(person?.name ?? '').trim()
  if (!full) return 'someone'
  if (person?.employee) return full.split(/\s+/)[0]
  return person?.client ? `${full} (client)` : full
}

/** The team's first names, from the account's people. */
export async function readPeople (exec: Exec): Promise<string[]> {
  return asList(await exec(['people', 'list'])).filter(p => p.employee).map(nameOf)
}

const stamp = (v: unknown) => { const t = Date.parse(String(v ?? '')); return Number.isFinite(t) ? new Date(t) : null }
const asList = (v: unknown): any[] => Array.isArray(v) ? v : []

/** Pages of one listing, newest first, until a page ends before `since`. */
async function newer (exec: Exec, path: (page: number) => string, since: Date): Promise<any[]> {
  const out: any[] = []
  for (let page = 1; page <= PAGES_MAX; page++) {
    const batch = asList(await exec(['api', 'get', path(page)]))
    for (const r of batch) { const at = stamp(r.created_at); if (at && at > since) out.push(r) }
    const last = stamp(batch[batch.length - 1]?.created_at)
    if (!batch.length || (last && last < since)) return out
  }
  throw new Error(`Basecamp has more than ${PAGES_MAX} pages of posts in this window. Check again after a shorter wait.`)
}

const recordings = (exec: Exec, type: string, since: Date) =>
  newer(exec, page => `/projects/recordings.json?type=${type}&sort=created_at&direction=desc&page=${page}`, since)

export type BasecampRead = { posts: Post[], tracked: string[] }

/** Comments, messages and project chats since `since`, oldest first, with the titles of to-dos made in the window. */
export async function readBasecamp (exec: Exec, since: Date): Promise<BasecampRead> {
  const [comments, messages, todos, projects] = await Promise.all([
    recordings(exec, 'Comment', since), recordings(exec, 'Message', since),
    recordings(exec, 'Todo', since), exec(['projects', 'list', '--all']),
  ])
  const posts: Post[] = []
  const add = (ref: string, r: any, place: string, thread: string, html: unknown, url: unknown, projectId: unknown) => {
    const text = plain(html), at = stamp(r.created_at)
    if (!text || !at || isDigest(text)) return
    posts.push({ ref, at, place, thread, author: nameOf(r.creator), text, url: String(url ?? ''), projectId: Number(projectId) || null })
  }
  for (const r of comments) add(`comment-${r.id}`, r, plain(r.bucket?.name), plain(r.parent?.title), r.content, r.app_url, r.bucket?.id)
  for (const r of messages) add(`message-${r.id}`, r, plain(r.bucket?.name), plain(r.subject ?? r.title), `${r.subject ?? r.title ?? ''}. ${plain(r.content)}`, r.app_url, r.bucket?.id)

  const chats = asList(projects).flatMap(p => {
    const dock = asList(p.dock).find(d => d.name === 'chat' && d.enabled)
    return dock ? [{ project: p, dock }] : []
  })
  for (let i = 0; i < chats.length; i += PARALLEL) {
    await Promise.all(chats.slice(i, i + PARALLEL).map(async ({ project, dock }) => {
      const lines = await newer(exec, page => `/buckets/${project.id}/chats/${dock.id}/lines.json?page=${page}`, since)
      for (const l of lines) add(`line-${l.id}`, l, plain(project.name), 'Chat', l.content, String(l.app_url ?? '').split('@')[0], project.id)
    }))
  }
  posts.sort((a, b) => a.at.getTime() - b.at.getTime() || a.ref.localeCompare(b.ref))
  return { posts, tracked: todos.map(t => plain(t.title ?? t.content)).filter(Boolean) }
}

export type OwnTodo = { id: number, title: string, dueOn: string | null, url: string, place: string, projectId: number | null, at: Date }

/** The owner's overdue and soon-due to-dos; never sent to the model. */
export async function readOwnTodos (exec: Exec, now: Date): Promise<OwnTodo[]> {
  const seen = new Map<number, OwnTodo>()
  for (const when of ['overdue', 'due_today', 'due_tomorrow', 'due_later_this_week']) {
    for (const t of asList(await exec(['assignments', 'due', when]))) {
      if (t.type && t.type !== 'todo') continue
      const id = Number(t.id)
      if (!Number.isSafeInteger(id) || seen.has(id)) continue
      seen.set(id, { id, title: plain(t.content ?? t.title), dueOn: /^\d{4}-\d{2}-\d{2}$/.test(t.due_on ?? '') ? t.due_on : null, url: String(t.app_url ?? ''), place: plain(t.bucket?.name), projectId: Number(t.bucket?.id) || null, at: stamp(t.created_at) ?? now })
    }
  }
  return [...seen.values()]
}

/**
 * The one write. `--` ends the flags, so a title that starts with a dash is text
 * and not an option; a lone `-` would be read as stdin, which is refused here.
 * The description is the link alone (`FJS-D2262`).
 */
export async function createTodoVia (exec: Exec, todo: { projectId: number, listId: number, title: string, link: string }): Promise<{ url: string }> {
  if (todo.title.trim() === '-') throw new Error('A to-do needs a real title')
  const made = await exec(['todos', 'create', '--in', String(todo.projectId), '--list', String(todo.listId), '--description', todo.link, '--', todo.title])
  const url = String(made?.app_url ?? made?.url ?? '')
  return { url: url || todo.link }
}

type Place = { id: number, name: string }

/** Projects a to-do can go in. */
export async function readPlaces (exec: Exec): Promise<Place[]> {
  return asList(await exec(['projects', 'list'])).map(p => ({ id: Number(p.id), name: plain(p.name) })).filter(p => p.id)
}

/** A project's to-do lists, through its to-do set. */
export async function readLists (exec: Exec, projectId: number): Promise<Place[]> {
  const project = await exec(['api', 'get', `/projects/${projectId}.json`])
  const set = asList(project?.dock).find(d => d.name === 'todoset' && d.enabled)
  if (!set) return []
  return asList(await exec(['api', 'get', `/buckets/${projectId}/todosets/${set.id}/todolists.json`])).map(l => ({ id: Number(l.id), name: plain(l.name ?? l.title) })).filter(l => l.id)
}

