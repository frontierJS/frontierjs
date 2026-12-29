import { afterEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { cleanup, dbFile, mk, raw, spawn, tmp, until } from './kit.ts'

afterEach(cleanup)

describe('processes upgrading one file', () => {
// Several processes of one app opening, at the same moment, a jobs.db written by an older caravan.

const PROCS = 4

// The jobs table as it was before each column was added. `unique` carries the
// table-wide UNIQUE that openDb rebuilds away (before 2026-08-06).
const table = (extra: string, unique = '') => `CREATE TABLE jobs (
  id TEXT PRIMARY KEY, queue TEXT NOT NULL DEFAULT 'default', name TEXT NOT NULL,
  data TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', priority INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 3, retry_delay TEXT,
  unique_key TEXT ${unique}, run_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER,
  error TEXT, created_at INTEGER NOT NULL${extra});
  INSERT INTO jobs (id, name, data, run_at, created_at) VALUES ('old-1', 'report', '{}', 0, 0);`

/** `rounds` old files; every process opens each one at the same agreed instant. Returns every failed start. */
async function startTogether(rounds: number, schema: string, use = '') {
  const dir = tmp()
  for (let i = 0; i < rounds; i++) {
    const d = new Database(join(dir, `${i}.db`), { create: true })
    d.exec('PRAGMA journal_mode = WAL'); d.exec(schema); d.close()
  }
  const go = join(dir, 'go')
  const kids = Array.from({ length: PROCS }, () => spawn(dir, `
    import { existsSync, readFileSync } from 'node:fs'
    console.log('ready')
    while (!existsSync(${JSON.stringify(go)}) || !readFileSync(${JSON.stringify(go)}, 'utf8')) await sleep(5)
    const at = Number(readFileSync(${JSON.stringify(go)}, 'utf8'))
    for (let i = 0; i < ${rounds}; i++) {
      while (Date.now() < at + i * 60) {}
      try {
        const q = C.caravan({ db: file + '/' + i + '.db' })
        if (q.find('old-1')?.name !== 'report') console.log('FAILED to read the old job in file ' + i)
        ${use}
        await q.stop()
      } catch (e) { console.log('FAILED start on file ' + i + ': ' + e.message) }
    }
    console.log('finished')`))
  await until(() => kids.every(k => k.lines.includes('ready')), 15000, 'children ready')
  writeFileSync(go, String(Date.now() + 200))
  await Promise.all(kids.map(k => k.exited))
  expect(kids.map(k => k.lines.at(-1))).toEqual(Array(PROCS).fill('finished'))
  return { dir, failed: kids.flatMap(k => k.lines.filter(l => l.startsWith('FAILED'))) }
}

test('four processes start at once on a jobs.db with no delegate_id column, and all of them start', async () => {
  const { failed } = await startTogether(40, table(`, actor_id TEXT, correlation_id TEXT, tenant_id TEXT, owner_id TEXT, progress REAL`))
  expect(failed).toEqual([])
}, 30000)

test('the same start on a jobs.db from before 2026-08-06, which also needs its table rebuilt', async () => {
  const { failed } = await startTogether(40, table('', 'UNIQUE'))
  expect(failed).toEqual([])
}, 30000)

test('a job queued by a process that just upgraded the file keeps the actor it was dispatched with', async () => {
  const { dir } = await startTogether(40, table('', 'UNIQUE'), `await q.dispatch('mail', {}, { actor: 'ann' })`)
  const actors: Record<string, number> = {}
  for (let i = 0; i < 40; i++) {
    const d = new Database(join(dir, `${i}.db`))
    for (const r of d.query(`SELECT actor_id FROM jobs WHERE name = 'mail'`).all() as any[])
      actors[String(r.actor_id)] = (actors[String(r.actor_id)] ?? 0) + 1
    d.close()
  }
  expect(Object.keys(actors)).toEqual(['ann'])   // not ['ann', 'null']: a null actor runs as the app itself
}, 30000)
})

describe('opening a file somebody is writing', () => {
const vacuumMode = (file: string) => {
  const d = raw(file)
  try { return (d.query('PRAGMA auto_vacuum').get() as any).auto_vacuum } finally { d.close() }
}

test('opening an existing jobs.db to READ it works while another connection holds the write lock', async () => {
  const file = dbFile()
  const first = mk({ db: file })
  first.handle('work', async () => {})
  await first.dispatch('work', { n: 1 })
  await first.stop()

  // Held for the whole read, so nothing here depends on how long anything takes.
  const writer = raw(file)
  writer.exec('BEGIN IMMEDIATE')
  try {
    // Control: a handle that was already open reads under this lock.
    const reader = raw(file)
    expect((reader.query('SELECT COUNT(*) c FROM jobs').get() as any).c).toBe(1)
    reader.close()

    const second = mk({ db: file, busyTimeout: 100 })
    expect(second.stats().total.pending).toBe(1)
    expect(second.list({}).length).toBe(1)
  } finally { writer.exec('ROLLBACK'); writer.close() }
}, 10_000)

test('a jobs.db whose operator chose auto_vacuum FULL keeps it, and still shrinks when its rows go', async () => {
  const file = dbFile()
  const made = new Database(file, { create: true })
  made.exec('PRAGMA auto_vacuum = FULL')
  made.exec('CREATE TABLE mine (x)')
  made.close()
  expect(vacuumMode(file)).toBe(1)

  const q = mk({ db: file })
  await q.dispatchMany('big', Array.from({ length: 200 }, () => ({ pad: 'x'.repeat(20_000) })))
  expect(q.queue('default').purge().purged).toBe(200)
  await q.stop()

  const d = raw(file); d.exec('PRAGMA wal_checkpoint(TRUNCATE)'); d.close()
  expect({ mode: vacuumMode(file), shrank: statSync(file).size < 1_000_000 }).toEqual({ mode: 1, shrank: true })
}, 10_000)
})
