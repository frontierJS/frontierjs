// @ts-check
// pre-migrate.js — the copy an app's boot takes before it applies pending
// migrations, reached by `@frontierjs/litestone/migrations` (`FJS-3907`, `FJS-4627`).
//
// A migration has no `down`, by ruling — the way back is a copy of the
// database from before it ran, which `litestone migrate apply --backup` takes
// and a boot's `apply()` does not. Each migration is its own transaction, so a
// failing one rolls back by itself; the copy is for one that COMMITS and is
// wrong, where the alternative is the last scheduled backup.
//
// Each copy is read with `PRAGMA integrity_check` before it counts. A crash
// loop copies on every boot, and only the copy from before the first migration
// that committed can undo it, so the prune drops repeats of the same applied
// migrations before it drops anything else.
//
// A database with nothing applied yet is a first boot and has no rows to
// lose, so it is not copied. A copy that fails throws: migrating without it is
// the thing this file exists to prevent.

import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from '#host'
import { basename, dirname, join } from 'path'
import { openDatabase } from './engine.js'
import { appliedMigrations, migrationStatus } from './migrations.js'
import { parseFile } from './parser.js'
import { resolveDbPath } from './databases.js'
import { resolveAnchor } from './db-path.js'

/**
 * Each SQLite database the schema declares, at the path `createClient` with the
 * same `resolveFrom` would open. A boot migrates these BEFORE it builds the
 * client: a client opened on a fresh file creates every table, and the first
 * migration then fails on a table that already exists.
 * @param {string} schemaPath
 * @param {{ resolveFrom?: any }} [opts]
 * @returns {{ name: string, path: string }[]}
 */
export function declaredDatabasePaths(schemaPath, { resolveFrom } = {}) {
  const { schema } = parseFile(schemaPath)
  const anchor = resolveAnchor(resolveFrom, schemaPath)
  return schema.databases
    .filter((/** @type {any} */ db) => db.driver !== 'jsonl' && db.driver !== 'trail')
    .map((/** @type {any} */ db) => ({ name: db.name, path: resolveDbPath(db.path, undefined, anchor) }))
    .filter((/** @type {{ name: string, path: string }} */ db) => db.path && db.path !== ':memory:')
}

/** How many copies are kept. Each is the whole database, on the disk it lives on. */
export const PRE_MIGRATE_KEEP = 3

/** Beside the database. Outpost's swap lists this directory by name (`FJS-D2044`). */
export const preMigrateDir = (/** @type {string} */ dbPath) => join(dirname(dbPath), 'pre-migrate')

/**
 * The copy's path, or null when there was nothing to protect or nothing to apply.
 * @param {any} rawDb  a raw SQLite handle on `dbPath`, opened before any client
 * @param {string} dbPath
 * @param {string} migrationsDir
 * @param {{ info(msg: string, meta?: object): void }} log
 * @returns {string | null}
 */
export function copyBeforeMigrating(rawDb, dbPath, migrationsDir, log) {
  if (!dbPath || dbPath === ':memory:') return null
  const rows    = migrationStatus(rawDb, migrationsDir)
  const pending = rows.filter(r => r.state === 'pending').map(r => r.file)
  if (!pending.length || !rows.some(r => r.state === 'applied')) return null

  const dir  = preMigrateDir(dbPath)
  mkdirSync(dir, { recursive: true })
  // Outpost's swap reads this name: the database it replaces, and an instant it
  // holds against the moment the old container stopped (`FJS-D2044`).
  const dest = join(dir, `${basename(dbPath)}--${new Date().toISOString().replace(/:/g, '-')}.db`)
  try {
    // Bound, never interpolated (Invariant 8). Refuses an existing file, and
    // the name is to the millisecond.
    rawDb.run('VACUUM INTO ?', [dest])
    // The copy holds what the live file holds, so it is no more readable than it.
    chmodSync(dest, statSync(dbPath).mode & 0o777)
    // VACUUM INTO copies a damaged page as readily as a sound one, and a copy
    // nobody has read is a restore that fails when it is wanted.
    const verdict = integrity(dest)
    if (verdict !== 'ok') throw new Error(`PRAGMA integrity_check said: ${verdict}`)
    // A boot that fails and restarts copies again; the newest pending file is
    // the same across that loop, so it names the run `prune` protects.
    writeFileSync(runMark(dest), pending[pending.length - 1])
  } catch (err) {
    // Any failure leaves a copy nobody can restore from, so it goes and the boot stops.
    rmSync(dest, { force: true })
    rmSync(runMark(dest), { force: true })
    throw new Error(`[litestone] the copy before migrating failed, so nothing was migrated: ${/** @type {Error} */ (err).message} — ${dest}`)
  }
  prune(dir, basename(dbPath), pending[pending.length - 1])
  log.info('copied the database before migrating', { path: dest, pending })
  return dest
}

const runMark = (/** @type {string} */ copy) => `${copy}.run`

/** @param {string} path */
function integrity(path) {
  // Not `readonly`: a read-only handle skips the CHECK/NOT NULL half of the
  // verdict, and the copy is a fresh non-WAL file this process just wrote.
  const copy = openDatabase(path)
  try {
    const rows = /** @type {{ integrity_check: string }[]} */ (copy.query('PRAGMA integrity_check').all())
    return rows.map(r => r.integrity_check).slice(0, 3).join('; ')
  } finally { copy.close() }
}

/**
 * Down to the bound. First to go is the oldest copy that a later one repeats,
 * holding the same applied migrations: a release that was put back and tried
 * again has copies of one state from both attempts, and keeping the older one
 * leaves nothing from this attempt that predates its first migration. With no
 * repeats left, the oldest goes, sparing the first copy of the failing run.
 * @param {string} dir
 * @param {string} dbName  the database just copied
 * @param {string} run
 */
function prune(dir, dbName, run) {
  const kept = readdirSync(dir).filter(n => n.endsWith('.db')).sort()
  if (kept.length <= PRE_MIGRATE_KEEP) return

  const states = new Map(kept.map(n => [n, copyState(dir, n)]))
  const repeated = (/** @type {string} */ name, /** @type {number} */ i) =>
    states.get(name) !== null && kept.slice(i + 1).some(later => states.get(later) === states.get(name))

  while (kept.length > PRE_MIGRATE_KEEP) {
    let victim = kept.find(repeated)
    if (!victim) {
      const first = kept.find(n => n.startsWith(`${dbName}--`) && readMark(join(dir, n)) === run)
      victim = /** @type {string} */ (kept.find(n => n !== first))
    }
    kept.splice(kept.indexOf(victim), 1)
    const path = join(dir, victim)
    rmSync(path, { force: true })
    rmSync(runMark(path), { force: true })
  }
}

/**
 * Which database a copy is of and which migrations it holds. Databases in one
 * folder share `pre-migrate/`, so the name is part of the answer.
 * @param {string} dir
 * @param {string} name
 */
function copyState(dir, name) {
  try {
    // Read-only: a copy is what a put-back restores, and a prune must not write to one.
    const copy = openDatabase(join(dir, name), { readonly: true })
    try {
      const applied = appliedMigrations(copy).map((/** @type {any} */ m) => m.name)
      return JSON.stringify([name.slice(0, name.lastIndexOf('--')), applied])
    } finally { copy.close() }
  } catch { return null }  // an unreadable copy repeats nothing; it must not stop a boot
}

/** @param {string} copy */
function readMark(copy) {
  try { return readFileSync(runMark(copy), 'utf8') } catch { return null }  // an unreadable mark only loses the copy its crash-loop protection; it must not stop a boot
}
