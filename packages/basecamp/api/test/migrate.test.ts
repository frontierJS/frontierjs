// api/test/migrate.test.ts
// Boot brings the audit database to db/migrations/audit/ (FJS-4926). Three files
// a box can hold: none, one an older release's client made, and one this
// release's client made with no journal, as a seed leaves it.

import { test, expect, beforeEach, afterEach } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { migrateBesideMain } from '../src/core/migrate.ts'

const SCHEMA = new URL('../../db/schema.lite', import.meta.url).pathname
const ROOT   = new URL('../../db/migrations', import.meta.url).pathname
const FILES  = readdirSync(join(ROOT, 'audit')).filter(n => n.endsWith('.sql')).sort()
const sql    = (file: string) => readFileSync(join(ROOT, 'audit', file), 'utf8')

let dir: string, path: string
const saved = process.env.AUDIT_PATH
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'basecamp-migrate-')); path = process.env.AUDIT_PATH = join(dir, 'audit.db') })
afterEach(() => {
  saved === undefined ? delete process.env.AUDIT_PATH : process.env.AUDIT_PATH = saved
  rmSync(dir, { recursive: true, force: true })
})

const boot = () => migrateBesideMain(SCHEMA, ROOT, { info() {} })
const on = <T>(fn: (db: Database) => T): T => { const db = new Database(path); try { return fn(db) } finally { db.close() } }
const journal = () => on(db => (db.query('SELECT name FROM _litestone_migrations ORDER BY name').all() as { name: string }[]).map(r => r.name))
// Litestream keeps two tables of its own in every database it replicates.
const litestream = 'CREATE TABLE _litestream_seq (id INTEGER PRIMARY KEY, seq INTEGER); CREATE TABLE _litestream_lock (id INTEGER)'

test('no file: the history builds it, and a second boot changes nothing', async () => {
  await boot()
  expect(journal()).toEqual(FILES)
  await boot()
  expect(journal()).toEqual(FILES)
})

test('an older release\'s file, with no journal: moved to the new shape and every id kept', async () => {
  on(db => { db.exec(sql(FILES[0])); db.exec(litestream)
    db.run(`INSERT INTO audit_trail (operation, model, records) VALUES ('update', 'Server', '["a","b"]')`) })
  await boot()
  expect(journal()).toEqual(FILES)
  expect(on(db => db.query('SELECT recordId FROM audit_trail ORDER BY id').all())).toEqual([{ recordId: 'a' }, { recordId: 'b' }])
})

test('this release\'s file, with no journal: recorded, and not rebuilt', async () => {
  on(db => { for (const f of FILES) db.exec(sql(f)); db.exec(litestream)
    db.run(`INSERT INTO audit_trail (operation, model, recordId) VALUES ('update', 'Server', 'kept')`) })
  await boot()
  expect(journal()).toEqual(FILES)
  expect(on(db => db.query('SELECT recordId FROM audit_trail').all())).toEqual([{ recordId: 'kept' }])
})
