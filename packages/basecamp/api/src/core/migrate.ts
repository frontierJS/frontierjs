// src/core/migrate.ts
// Every database the schema declares beside main is brought to
// db/migrations/<name>/ at boot, before the client opens. Main is app.ts's own,
// because its handle stays open for the app's life.
//
// Without this a box updated past an audit migration kept the old table: the
// trail refused every insert, litestone dropped each entry with one log line,
// and /health stayed 200 (FJS-4926).

import { existsSync } from 'node:fs'
import { join }       from 'node:path'
import { parseFile }  from '@frontierjs/litestone'
import { apply, baseline, copyBeforeMigrating, declaredDatabasePaths, migrationStatus } from '@frontierjs/litestone/migrations'
import { openSqlite } from './sqlite.ts'

type Log = { info(msg: string, meta?: object): void }

/** Applies each other database's pending migrations; one that fails stops the boot. */
export async function migrateBesideMain(schemaPath: string, migrationsRoot: string, log: Log): Promise<void> {
  for (const { name, path } of declaredDatabasePaths(schemaPath, { resolveFrom: 'schema' })) {
    const dir = join(migrationsRoot, name)
    if (name === 'main' || !existsSync(dir)) continue
    const raw = openSqlite(path)
    try {
      // A file the client made (a seed, or any boot before this ran) holds
      // tables and no journal. One already at the schema's shape is recorded
      // rather than replayed: the rebuild reads a column it no longer has. One
      // at an older shape is refused by `baseline`, and `apply` moves it.
      const isRecorded = migrationStatus(raw, dir).some(r => r.state === 'applied')
      if (!isRecorded && hasTables(raw)) baseline(raw, parseFile(schemaPath), dir, { dbName: name })
      copyBeforeMigrating(raw, path, dir, log)
      const r = await apply(raw, dir)
      if (r.unmatched || r.error) throw new Error(`[basecamp] ${r.message ?? r.error} — db/migrations/${name}`)
      if (r.applied.length) log.info(`migrated ${name}`, { files: r.applied.map(a => a.file) })
    } finally { raw.close() }
  }
}

const hasTables = (raw: ReturnType<typeof openSqlite>) =>
  !!raw.query(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_%' ESCAPE '\\'`).get()
