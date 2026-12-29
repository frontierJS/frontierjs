import { afterEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { spawnSync } from 'node:child_process'
import { chmodSync, closeSync, constants, openSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { TREE, cleanup, dbFile, mk, spawn, tmp, until } from './kit.ts'

afterEach(cleanup)

describe('a file the bin cannot read', () => {
// The bin is spawned for real. Every call states --db or --pid of this test's own processes;
// the one form whose bug is DROPPING --db uses the read verb `state`.

const fds: number[] = []
afterEach(async () => { for (const fd of fds.splice(0)) closeSync(fd); await cleanup() })

const BIN    = join(TREE, 'caravan/bin/caravan.ts')
const NOBODY = ['setpriv', '--reuid=65534', '--regid=65534', '--clear-groups']

function run(args: string[], prefix: string[] = []) {
  const [cmd, ...rest] = [...prefix, process.execPath, BIN, ...args]
  const r = spawnSync(cmd, rest, { encoding: 'utf8', timeout: 8000, killSignal: 'SIGKILL' })
  let out: any = null
  try { out = JSON.parse(r.stdout) } catch {}
  return { code: r.status, signal: r.signal, out, err: r.stderr }
}
/** A real jobs database, written by an instance in another process that has since exited, so no
 *  handle of this process is left on the file. */
async function jobsDb() {
  const file  = dbFile()
  const maker = spawn(file, `const q = C.caravan({ db: file }); q.stats(); await q.stop()`)
  expect(await maker.exited).toBe(0)
  return file
}
const pauses = (file: string) => {
  const d = new Database(file, { readonly: true })
  try { return d.query('SELECT queue, holder, reason FROM queue_pauses').all() } finally { d.close() }
}
/** Another process holding the file under an exclusive lock. */
async function lockedBy(file: string) {
  const child = spawn(file, `
    const { Database } = await import('bun:sqlite')
    const d = new Database(file)
    d.exec('PRAGMA busy_timeout = 3000'); d.exec('PRAGMA locking_mode = EXCLUSIVE'); d.exec('BEGIN EXCLUSIVE')
    console.log('held'); await sleep(60000)`)
  await until(() => child.lines.includes('held'), 8000, 'the lock')
  return child.proc.pid
}

test('a locked jobs database is reported as locked, not as "not a Caravan jobs database"', async () => {
  const file = await jobsDb()
  await lockedBy(file)
  const r = run(['queue', 'pause', '--actor', 'ops', '--db', file])
  expect(r.code).toBe(1)
  expect(r.out.error).toMatch(/lock/i)
  expect(r.out.error).not.toMatch(/not a Caravan/)
  expect(r.out.caravan).not.toBe(false)
}, 20_000)

test('the search does not deny a locked jobs database that the process has open', async () => {
  const file = await jobsDb()
  const pid  = await lockedBy(file)
  const r = run(['queue', 'state', '--pid', String(pid)])
  expect(r.code).toBe(1)
  expect(r.out.error).toContain(file)
  expect(r.out.exists).not.toBe(false)
}, 20_000)

// Needs root (to become another user) and a tree that user can read.
const canDrop = process.getuid?.() === 0 && run(['nonsense'], NOBODY).code === 2
test.skipIf(!canDrop)('a jobs database this user may not read is not reported as "not a Caravan jobs database"', async () => {
  const file = await jobsDb()
  chmodSync(file, 0o600); chmodSync(dirname(file), 0o755)
  const r = run(['queue', 'pause', '--actor', 'ops', '--db', file], NOBODY)
  expect(r.code).toBe(1)
  expect(r.out.error).toMatch(/cannot|unable|permission/i)
  expect(r.out.error).not.toMatch(/not a Caravan/)
  expect(r.out.caravan).not.toBe(false)
}, 20_000)

test('finds the jobs database of a process that also reads a named pipe, instead of hanging', async () => {
  const file = dbFile()
  mk({ db: file }).stats()                       // this process has it open
  const pipe = join(tmp(), 'control')
  expect(spawnSync('mkfifo', [pipe]).status).toBe(0)
  fds.push(openSync(pipe, constants.O_RDONLY | constants.O_NONBLOCK))
  const r = run(['queue', 'state', '--pid', String(process.pid)])
  expect(r.signal).toBeNull()                    // SIGKILL: still hanging after 8 s
  expect(r.code).toBe(0)
  expect(r.out).toMatchObject({ source: 'open', db: file })
}, 20_000)

test('--holder with no value is a usage error, not a pause held by "--reason=x"', async () => {
  const file = await jobsDb()
  const r = run(['queue', 'pause', 'default', '--holder', '--reason=x', '--actor=ops', '--db', file])
  expect(pauses(file)).toEqual([])
  expect(r.code).toBe(2)
  expect(r.err).toMatch(/--holder needs a value/)
}, 20_000)

test('--reason with no value does not swallow --db and go looking for another database', async () => {
  const file = await jobsDb()
  const r = run(['queue', 'state', '--reason', '--db', file])
  expect(r.code).toBe(2)
  expect(r.err).toMatch(/--reason needs a value/)
}, 20_000)
})
