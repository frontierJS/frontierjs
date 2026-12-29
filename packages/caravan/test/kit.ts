// Shared by the suites that need a second process, a second connection or a real app.
import { join, resolve } from 'node:path'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { Database } from 'bun:sqlite'
export const TREE = resolve(import.meta.dir, '../..')
export const C    = await import(join(TREE, 'caravan/src/index.ts'))     // caravan, defineJob, retentionJob
export const DB   = await import(join(TREE, 'caravan/src/db.ts'))
export const W    = await import(join(TREE, 'caravan/src/worker.ts'))
export const CRON = await import(join(TREE, 'caravan/src/cron.ts'))
export const LOAD = await import(join(TREE, 'caravan/src/autoload.ts'))
// Loaded on demand: most tests need no app.
export const junction  = () => import(join(TREE, 'junction/index.ts'))
export const litestone = () => import(join(TREE, 'litestone/src/index.js'))
export const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

const running: any[] = [], apps: any[] = [], procs: any[] = [], dirs: string[] = []
/** Put `afterEach(cleanup)` in every test file. */
export async function cleanup() {
  for (const p of procs.splice(0)) { try { p.kill('SIGKILL') } catch {} }
  for (const a of apps.splice(0)) await a.stop?.().catch(() => {})
  for (const q of running.splice(0)) await q.stop().catch(() => {})
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
}
export function tmp(): string { const d = mkdtempSync(join(tmpdir(), 'cvn-')); dirs.push(d); return d }
export const dbFile = () => join(tmp(), 'jobs.db')

/** A standalone queue: fast poll, short drain. Real file unless you pass db. Not started. */
export function mk(o: any = {}) {
  const q: any = C.caravan({ db: ':memory:', pollInterval: 10, drainTimeout: 300, ...o })
  running.push(q)
  return q
}
export async function until(ok: () => any, ms = 4000, what = 'condition'): Promise<any> {
  const end = Date.now() + ms
  for (;;) { const v = await ok(); if (v) return v; if (Date.now() > end) throw new Error('timed out waiting for: ' + what); await sleep(5) }
}
/** A second raw connection to a jobs database FILE, for reading rows or holding a lock. */
export const raw = (file: string) => { const d = new Database(file); d.exec('PRAGMA busy_timeout = 3000'); return d }

/** Another OS PROCESS. body is a script with `C`, `DB`, `sleep`, `file` in scope; print with console.log.
 *  Returns { proc, lines, exited }; lines fills as it prints. SIGKILL is a crash. */
export function spawn(file: string, body: string, env: Record<string, string> = {}) {
  const path = join(tmp(), 'child.ts')
  writeFileSync(path, `import { C, DB, sleep } from ${JSON.stringify(import.meta.path)}\nconst file = ${JSON.stringify(file)}\n${body}\n`)
  const proc = Bun.spawn([process.execPath, path], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, ...env } })
  procs.push(proc)
  const lines: string[] = [], errs: string[] = []
  const pump = async (s: ReadableStream, into: string[]) => {
    let buf = ''; const dec = new TextDecoder()
    for await (const c of s as any) { buf += dec.decode(c, { stream: true }); const p = buf.split('\n'); buf = p.pop()!; into.push(...p) }
    if (buf) into.push(buf)
  }
  const done = Promise.all([pump(proc.stdout, lines), pump(proc.stderr, errs)])
  return { proc, lines, errs, exited: proc.exited.then(async c => { await done; return c }) }
}

/** A real Junction app with caravan on it, listening on 127.0.0.1. o.caravan: caravan options; o.app: createApp options;
 *  bearer 'u5' is a plain user 5, 'admin' an administrator. */
export async function mkApp(o: any = {}) {
  const J: any = await junction()
  const users: Record<string, any> = { ...o.users }
  const session = (id: string) => id === 'admin'
    ? { id: '1', isAdmin: true, userType: 'user', authMethod: 'session', role: 'admin' }
    : { id: id.replace(/^u/, ''), userType: 'user', authMethod: 'session', role: 'member', ...users[id] }
  const app: any = J.createApp({
    logLevel: 'silent', config: { port: 0, host: '127.0.0.1', ...o.config },
    auth: {
      verifySession: async (t: string) => session(t),
      sessionFor: async (id: string) => users[id] === null ? null : session(id === '1' ? 'admin' : id),
    },
    ...o.app,
  })
  const jobs: any = C.caravan({ db: ':memory:', pollInterval: 10, drainTimeout: 300, admin: true, ...o.caravan })
  app.configure(jobs)
  o.setup?.(app, jobs)
  await app.start()
  apps.push(app)
  return { app, jobs, port: app.http.port as number }
}
export async function http(port: number, method: string, path: string, o: { token?: string; body?: any; headers?: any } = {}) {
  const r = await fetch(`http://127.0.0.1:${port}${path}`, { method,
    headers: { ...(o.token ? { authorization: `Bearer ${o.token}` } : {}), ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}), ...o.headers },
    body: o.body !== undefined ? JSON.stringify(o.body) : undefined })
  const text = await r.text(); let json: any; try { json = JSON.parse(text) } catch {}
  return { status: r.status, json, text }
}
