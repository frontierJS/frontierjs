// test/pre-migrate.test.ts
// The copy an app's boot takes before it migrates (`FJS-3907`, `FJS-4627`),
// over a real file and the real `apply()`. The migrations are two of this file's own, so
// the cases do not move when the app's history does.

import { test, expect, beforeEach } from 'bun:test'
import { Database }  from 'bun:sqlite'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir }    from 'node:os'
import { join }      from 'node:path'
import { apply, copyBeforeMigrating, preMigrateDir, PRE_MIGRATE_KEEP } from '../src/core/migrations.js'

const log = { info() {} }
let root: string, dbPath: string, migrations: string

const migration = (name: string, sql: string) => writeFileSync(join(migrations, name), sql)
const tables    = (path: string) => {
  const db = new Database(path, { readonly: true })
  try { return (db.query(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[]).map(r => r.name).filter(n => !/^(_|sqlite_)/.test(n)).sort() }
  finally { db.close() }
}

beforeEach(() => {
  root       = mkdtempSync(join(tmpdir(), 'pre-migrate-'))
  dbPath     = join(root, 'app.db')
  migrations = join(root, 'migrations')
  mkdirSync(migrations)
  migration('20260101000000_first.sql', 'CREATE TABLE lead (id INTEGER PRIMARY KEY, name TEXT);')
})

test('a first boot has nothing to protect, so nothing is copied', () => {
  const db = new Database(dbPath)
  expect(copyBeforeMigrating(db, dbPath, migrations, log)).toBeNull()
  db.close()
})

test('a database with nothing pending is not copied', async () => {
  const db = new Database(dbPath)
  await apply(db, migrations)
  expect(copyBeforeMigrating(db, dbPath, migrations, log)).toBeNull()
  db.close()
})

test('a pending migration over applied ones is copied first, and the copy is the database before it', async () => {
  const db = new Database(dbPath)
  await apply(db, migrations)
  db.run(`INSERT INTO lead (name) VALUES ('kept')`)
  chmodSync(dbPath, 0o600)
  migration('20260102000000_second.sql', 'CREATE TABLE deal (id INTEGER PRIMARY KEY);')

  const copy = copyBeforeMigrating(db, dbPath, migrations, log)!
  await apply(db, migrations)
  db.close()

  expect(copy.startsWith(preMigrateDir(dbPath))).toBe(true)
  // The name `exactCopies` in the swap reads (`FJS-D2044`).
  expect(copy.split('/').pop()).toStartWith(`${dbPath.split('/').pop()}--`)
  expect(statSync(copy).mode & 0o777).toBe(statSync(dbPath).mode & 0o777)
  expect(tables(copy)).toEqual(['lead'])
  expect(tables(dbPath)).toEqual(['deal', 'lead'])
  const kept = new Database(copy, { readonly: true })
  expect(kept.query('SELECT name FROM lead').all()).toEqual([{ name: 'kept' }])
  kept.close()
})

test(`over successful releases only the newest ${PRE_MIGRATE_KEEP} copies are kept`, async () => {
  const db = new Database(dbPath)
  await apply(db, migrations)
  const made: string[] = []
  for (let i = 0; i < PRE_MIGRATE_KEEP + 2; i++) {
    migration(`2026020${i + 1}000000_m${i}.sql`, `CREATE TABLE t${i} (id INTEGER PRIMARY KEY);`)
    made.push(copyBeforeMigrating(db, dbPath, migrations, log)!)
    await apply(db, migrations)
    await Bun.sleep(2)
  }
  db.close()
  expect(readdirSync(preMigrateDir(dbPath)).filter(n => n.endsWith('.db')).sort()).toEqual(made.slice(-PRE_MIGRATE_KEEP).map(p => p.split('/').pop()!).sort())
})

test('a copy that cannot be written stops the boot before anything is migrated', async () => {
  const db = new Database(dbPath)
  await apply(db, migrations)
  migration('20260102000000_second.sql', 'CREATE TABLE deal (id INTEGER PRIMARY KEY);')
  // A file where the directory should be: mkdir refuses, and nothing is applied.
  writeFileSync(preMigrateDir(dbPath), '')
  expect(() => copyBeforeMigrating(db, dbPath, migrations, log)).toThrow()
  db.close()
  expect(tables(dbPath)).toEqual(['lead'])
})

test('a copy that fails PRAGMA integrity_check stops the boot and is not kept', async () => {
  const db = new Database(dbPath)
  migration('20260101000000_first.sql', 'CREATE TABLE lead (id INTEGER PRIMARY KEY, n INTEGER CHECK (n > 0));')
  await apply(db, migrations)
  // A row the CHECK refuses, written past it: the copy holds it and integrity_check names it.
  db.run('PRAGMA ignore_check_constraints = ON')
  db.run('INSERT INTO lead (n) VALUES (-1)')
  db.run('PRAGMA ignore_check_constraints = OFF')
  migration('20260102000000_second.sql', 'CREATE TABLE deal (id INTEGER PRIMARY KEY);')
  expect(() => copyBeforeMigrating(db, dbPath, migrations, log)).toThrow(/integrity/)
  db.close()
  expect(readdirSync(preMigrateDir(dbPath))).toEqual([])
  expect(tables(dbPath)).toEqual(['lead'])
})

test('a crash loop keeps the first copy of the failing run when the newest rotate', async () => {
  const db = new Database(dbPath)
  await apply(db, migrations)
  // The second commits and the third fails, so every boot after the first
  // copies a database the second already changed.
  migration('20260102000000_second.sql', 'CREATE TABLE deal (id INTEGER PRIMARY KEY);')
  migration('20260103000000_third.sql', 'THIS IS NOT SQL;')
  const made: string[] = []
  for (let i = 0; i < PRE_MIGRATE_KEEP + 2; i++) {
    made.push(copyBeforeMigrating(db, dbPath, migrations, log)!)
    await apply(db, migrations).catch(() => {})
    await Bun.sleep(2)
  }
  db.close()
  const left = readdirSync(preMigrateDir(dbPath)).filter(n => n.endsWith('.db')).sort()
  expect(left).toHaveLength(PRE_MIGRATE_KEEP)
  expect(left).toContain(made[0].split('/').pop()!)
  expect(tables(made[0])).toEqual(['lead'])
  expect(left.slice(1)).toEqual(made.slice(-(PRE_MIGRATE_KEEP - 1)).map(p => p.split('/').pop()!))
})


// A deploy that fails is put back from the oldest copy made after it stopped the
// old release, so that copy has to predate the release's first migration.
for (const earlier of [0, 1, 3]) {
  test(`a crash loop keeps a copy from before its first migration, after ${earlier} boots of an earlier attempt`, async () => {
    const db = new Database(dbPath)
    await apply(db, migrations)
    migration('20260102000000_second.sql', 'CREATE TABLE deal (id INTEGER PRIMARY KEY);')
    migration('20260103000000_third.sql', 'THIS IS NOT SQL;')
    const boot = async () => {
      await Bun.sleep(2)
      const copy = copyBeforeMigrating(db, dbPath, migrations, log)!.split('/').pop()!
      await apply(db, migrations).catch(() => {})
      return copy
    }
    for (let i = 0; i < earlier; i++) await boot()
    // The put-back.
    db.run('DROP TABLE IF EXISTS deal')
    db.run(`DELETE FROM _litestone_migrations WHERE name LIKE '%_second%'`)

    const made: string[] = []
    for (let i = 0; i < 3; i++) made.push(await boot())
    db.close()

    const left = readdirSync(preMigrateDir(dbPath)).filter(n => n.endsWith('.db')).sort()
    expect(left).toHaveLength(PRE_MIGRATE_KEEP)
    const oldest = left.find(n => made.includes(n))!
    expect(oldest).toBe(made[0])
    expect(tables(join(preMigrateDir(dbPath), oldest))).toEqual(['lead'])
  })
}
